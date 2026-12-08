package llmgateway

import (
	"bufio"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type settleCall struct{ pt, ct, cache, search int64 }

func countingSettler(usageID int64, fail error) (*streamUsageSettler, *[]settleCall) {
	var calls []settleCall
	s := newStreamUsageSettler(nil, usageID)
	s.settle = func(_ *sql.DB, _ int64, pt, ct, cache, search int64, _ bool) error {
		calls = append(calls, settleCall{pt, ct, cache, search})
		return fail
	}
	return s, &calls
}

// AUDIT-2026-12-08 S-8：上游每 chunk 报累计 usage 时，修复前每个 chunk 一次写事务
// （FOR UPDATE + users 行锁）。计数断言：1000 个累计 usage 行在 1s 内到达 ⇒ 结算
// 2 次（首条立即 + 收尾 flush），最终落库值 = 最大值。
func TestStreamUsageSettlerThrottlesCumulativeUsage(t *testing.T) {
	s, calls := countingSettler(7, nil)
	now := time.Unix(1000, 0)
	for i := int64(1); i <= 1000; i++ {
		s.observe(100, i, 0)
		if err := s.maybeSettle(now.Add(time.Duration(i) * time.Microsecond)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.flush(now.Add(time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if len(*calls) != 2 {
		t.Fatalf("settle calls = %d, want 2 (first + final flush)", len(*calls))
	}
	if last := (*calls)[1]; last != (settleCall{100, 1000, 0, 0}) {
		t.Fatalf("final settle = %+v, want pt=100 ct=1000", last)
	}
	// 值没变：flush 不再结算。
	if err := s.flush(now.Add(time.Hour)); err != nil || len(*calls) != 2 {
		t.Fatalf("unchanged flush settled again: calls=%d err=%v", len(*calls), err)
	}
}

// 节流间隔到了就结算（不必等流结束）；更小的值/0 不得抹掉已上报的用量。
func TestStreamUsageSettlerIntervalAndMaxMerge(t *testing.T) {
	s, calls := countingSettler(7, nil)
	t0 := time.Unix(1000, 0)
	s.observe(10, 5, 2)
	_ = s.maybeSettle(t0)
	s.observe(0, 3, 0) // 更小 / 0
	_ = s.maybeSettle(t0.Add(2 * time.Second))
	if len(*calls) != 1 {
		t.Fatalf("calls = %d, want 1 (更小的值不构成变化)", len(*calls))
	}
	s.observe(10, 9, 2)
	_ = s.maybeSettle(t0.Add(1500 * time.Millisecond)) // 距上次 ≥1s ⇒ 结算
	s.observeSearch(2)
	_ = s.maybeSettle(t0.Add(1700 * time.Millisecond)) // 节流中 ⇒ 不结算
	if len(*calls) != 2 || (*calls)[1] != (settleCall{10, 9, 2, 0}) {
		t.Fatalf("calls = %+v, want 2 settles, second {10 9 2 0}", *calls)
	}
	_ = s.maybeSettle(t0.Add(2600 * time.Millisecond))
	if len(*calls) != 3 || (*calls)[2] != (settleCall{10, 9, 2, 2}) {
		t.Fatalf("calls = %+v, want third settle {10 9 2 2}", *calls)
	}
}

// 全 0 / usageID=0 不结算；结算失败原样返回，且不标记为已落库（flush 会再试）。
func TestStreamUsageSettlerZeroAndFailure(t *testing.T) {
	s, calls := countingSettler(0, nil)
	s.observe(10, 10, 0)
	if err := s.flush(time.Now()); err != nil || len(*calls) != 0 {
		t.Fatalf("usageID=0 settled: %d", len(*calls))
	}
	boom := errors.New("boom")
	s2, calls2 := countingSettler(9, boom)
	s2.observe(0, 0, 0)
	if err := s2.maybeSettle(time.Now()); err != nil || len(*calls2) != 0 {
		t.Fatalf("all-zero usage settled")
	}
	s2.observe(1, 0, 0)
	if err := s2.maybeSettle(time.Now()); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want boom", err)
	}
	if !s2.dirty() {
		t.Fatal("failed settle must keep the value dirty")
	}
}

// AUDIT-2026-12-08 S-16：读 goroutine 阻塞在 Body.Read 上时，shutdown 必须先关 Body
// 让读立即返回，而不是等满 1s 的兜底超时。
func TestStreamLineReaderShutdownDoesNotWaitForBlockedRead(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	rd := startStreamLineReader(bufio.NewReader(pr), pr)
	start := time.Now()
	rd.shutdown()
	if d := time.Since(start); d > 300*time.Millisecond {
		t.Fatalf("shutdown took %v, want immediate (body closed before waiting)", d)
	}
}

// 端到端：上游每个 chunk 都带累计 usage，最终结算值 = 最后一条（S-8 不得少收）。
func TestChatStreamCumulativeUsageSettlesFinalValue(t *testing.T) {
	f := newFakeUpstream(t)
	var b strings.Builder
	for i := 1; i <= 200; i++ {
		fmt.Fprintf(&b, "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}],\"usage\":{\"prompt_tokens\":50,\"completion_tokens\":%d}}\n\n", i)
	}
	b.WriteString("data: [DONE]\n\n")
	f.streamResp = b.String()
	r, db, token := newGateway(t, f)
	w := doPost(t, r, "/v1/chat/completions", `{"model":"deepseek-chat","messages":[],"stream":true}`, token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	var pt, ct int64
	if err := db.QueryRow("SELECT prompt_tokens, completion_tokens FROM usage").Scan(&pt, &ct); err != nil {
		t.Fatal(err)
	}
	if pt != 50 || ct != 200 {
		t.Fatalf("usage pt=%d ct=%d, want 50/200", pt, ct)
	}
}
