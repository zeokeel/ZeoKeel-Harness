package llmgateway

// AUDIT-2026-12-08 P1-2 回归（2026-12-09 修复）：两条流式泵在客户端断开后的 drain
// 期间不得空转，且 drain 截止必须由 timer 精确唤醒。
//
// 判据的判别力（对应修复前 / 半修复实现）：
//   - TestClientDoneChannelDisabledAfterGone / TestClientDrainMarksOnceAndDeadlineFires：
//     修复前不存在 clientDoneChannel / clientDrain（编译即不成立）；若把 done channel
//     改回恒为 ctx.Done()，第一条红。
//   - TestAnthropicClientGoneDrainDoesNotSpin / TestChatClientGoneDrainDoesNotSpin：
//     用 streamPumpIterationProbe 数 drain 窗口里的循环轮次。修复前把已关闭的
//     ctx.Done() 留在 select 里 —— 120ms 内会转上百万轮，这里直接红（阈值 5）。
//     两条用例同时断言「drain 仍拿到了 message_delta / usage 的真实值」，防止用
//     "断开就停读" 来假装不空转（那会把 P1-1 的计费修复退回去）。
//   - TestClientGoneDrainDeadlineWakesWithoutIdleTick：drain 截止缩到 80ms、idleTick
//     保持 1s，断言 handler 在远小于 1s 内结束。"只去掉自旋、仍靠循环顶部 time.Now()
//     轮询" 的半修复会挂到下一个 idleTick（≈1s）才返回，这里红。

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// installDrainIterationProbe 安装泵循环观察点，返回「当前计数」与复原函数。
func installDrainIterationProbe(t *testing.T) (func() int64, func()) {
	t.Helper()
	var n atomic.Int64
	prev := streamPumpIterationProbe
	streamPumpIterationProbe = func() { n.Add(1) }
	return n.Load, func() { streamPumpIterationProbe = prev }
}

// streamRequest 是一个已经跑起来的流式请求（可取消客户端 context）。
type streamRequest struct {
	cancel context.CancelFunc
	done   chan struct{}
}

func startStreamRequest(t *testing.T, r http.Handler, path, body, token string) *streamRequest {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		r.ServeHTTP(w, req)
		close(done)
	}()
	return &streamRequest{cancel: cancel, done: done}
}

func (s *streamRequest) wait(t *testing.T, d time.Duration) {
	t.Helper()
	select {
	case <-s.done:
	case <-time.After(d):
		t.Fatal("handler did not finish（drain 没有按预期结束）")
	}
}

// assertNoSpinDuringDrainWindow 在客户端断开后的两个采样点之间断言泵循环轮次不再
// 增长。忙等实现每 100ms 是百万级轮次；阻塞实现为 0。阈值 5 只容纳"窗口内恰好撞上
// 一次 idleTick / 收尾动作"的极端调度，不影响判别力。
//
// 先断言 before>0：观察点必须真的被泵循环调用（否则"没人调用探针"会让本判据假绿）。
func assertNoSpinDuringDrainWindow(t *testing.T, iterations func() int64) {
	t.Helper()
	time.Sleep(120 * time.Millisecond) // 让"断开 → 首次 mark → select 阻塞"先稳定
	before := iterations()
	if before <= 0 {
		t.Fatal("泵循环观察点未接线：断开前的正常泵送也应至少跑过一轮（streamPumpIterationProbe 没被调用）")
	}
	time.Sleep(120 * time.Millisecond)
	after := iterations()
	if delta := after - before; delta > 5 {
		t.Fatalf("客户端断开后 drain 等待期仍在空转：120ms 内跑了 %d 轮泵循环（阻塞实现应为 0）", delta)
	}
}

// ---------------------------------------------------------------------------
// 1. 状态机的纯单元判据
// ---------------------------------------------------------------------------

func TestClientDoneChannelDisabledAfterGone(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if got := clientDoneChannel(ctx, false); got == nil {
		t.Fatal("未断开时必须监听 ctx.Done()")
	}
	cancel()
	if got := clientDoneChannel(ctx, true); got != nil {
		t.Fatal("已断开后必须返回 nil —— 已关闭的 channel 每轮立即就绪，继续 select 就是忙等")
	}
	if got := clientDoneChannel(nil, false); got != nil {
		t.Fatal("ctx 为 nil 时必须返回 nil（select 该分支永久阻塞）")
	}
}

func TestClientDrainMarksOnceAndDeadlineFires(t *testing.T) {
	prev := streamDrainTimeout
	streamDrainTimeout = 40 * time.Millisecond
	defer func() { streamDrainTimeout = prev }()

	d := newClientDrain(context.Background())
	defer d.stop()
	if ch := d.Deadline(); ch != nil {
		t.Fatal("未断开时 Deadline 必须为 nil（否则 select 立即就绪）")
	}
	if !d.mark() {
		t.Fatal("首次 mark 必须返回 true")
	}
	if d.mark() {
		t.Fatal("重复 mark 必须返回 false（首个断开原因不被覆盖）")
	}
	if ch := d.Done(); ch != nil {
		t.Fatal("断开后 Done 必须为 nil")
	}
	select {
	case <-d.Deadline():
	case <-time.After(time.Second):
		t.Fatal("drain 截止必须由 timer 精确唤醒")
	}
}

// ---------------------------------------------------------------------------
// 2. 两条泵的"断开后 drain 不空转"端到端判据（真 PG + 真路由 + httptest 上游）
// ---------------------------------------------------------------------------

func TestAnthropicClientGoneDrainDoesNotSpin(t *testing.T) {
	// 上游：先发 message_start + 正文，然后**停住**（客户端在这段停顿里断开），
	// 测试放行后才发 message_delta(output_tokens:900)+message_stop。
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl := w.(http.Flusher)
		fmt.Fprint(w, officialMessageStart+anthropicTextDelta(strings.Repeat("D", 4000)))
		fl.Flush()
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		fmt.Fprint(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":900}}\n\n")
		fmt.Fprint(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		fl.Flush()
	}))
	t.Cleanup(upstream.Close)
	r, db, uid, token := newAuditR3GatewayAt(t, upstream.URL, 100, 2, 8, 0.2)

	iterations, restore := installDrainIterationProbe(t)
	defer restore()

	sr := startStreamRequest(t, r, "/v1/messages", `{"model":"r3-model","messages":[],"stream":true}`, token)
	time.Sleep(150 * time.Millisecond) // 客户端已收到正文，上游进入停顿
	sr.cancel()                        // 客户端断开
	assertNoSpinDuringDrainWindow(t, iterations)

	close(release) // 上游继续发 message_delta：drain 必须拿到真实 output_tokens
	sr.wait(t, 5*time.Second)

	rows := r4Rows(t, db, uid)
	if len(rows) != 1 {
		t.Fatalf("usage 行数 = %d, want 1", len(rows))
	}
	if rows[0].Prompt != 10 || rows[0].Completion != 900 {
		t.Fatalf("prompt=%d completion=%d, want 10/900（断开后 drain 仍必须拿到 message_delta 的真实值）",
			rows[0].Prompt, rows[0].Completion)
	}
}

func TestChatClientGoneDrainDoesNotSpin(t *testing.T) {
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl := w.(http.Flusher)
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"}}]}\n\n")
		fl.Flush()
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":50,\"completion_tokens\":900}}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
		fl.Flush()
	}))
	t.Cleanup(upstream.Close)
	r, db, uid, token := newAuditR3GatewayAt(t, upstream.URL, 100, 2, 8, 0.2)

	iterations, restore := installDrainIterationProbe(t)
	defer restore()

	sr := startStreamRequest(t, r, "/v1/chat/completions", `{"model":"r3-model","messages":[],"stream":true}`, token)
	time.Sleep(150 * time.Millisecond)
	sr.cancel()
	assertNoSpinDuringDrainWindow(t, iterations)

	close(release)
	sr.wait(t, 5*time.Second)

	rows := r4Rows(t, db, uid)
	if len(rows) != 1 {
		t.Fatalf("usage 行数 = %d, want 1", len(rows))
	}
	if rows[0].Prompt != 50 || rows[0].Completion != 900 {
		t.Fatalf("prompt=%d completion=%d, want 50/900（断开后 drain 仍必须拿到 usage chunk 的真实值）",
			rows[0].Prompt, rows[0].Completion)
	}
}

// ---------------------------------------------------------------------------
// 3. drain 截止由 timer 精确唤醒（不依赖 idleTick）
// ---------------------------------------------------------------------------

func TestClientGoneDrainDeadlineWakesWithoutIdleTick(t *testing.T) {
	prevDrain, prevIdle := streamDrainTimeout, streamIdleTimeout
	streamDrainTimeout = 80 * time.Millisecond
	streamIdleTimeout = 90 * time.Second // idleTick = 1s：截止不能是被 idleTick 撞出来的
	t.Cleanup(func() { streamDrainTimeout, streamIdleTimeout = prevDrain, prevIdle })

	// 上游：发 message_start + 正文后**永不**发 message_delta —— drain 只能靠截止结束。
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl := w.(http.Flusher)
		fmt.Fprint(w, officialMessageStart+anthropicTextDelta(strings.Repeat("C", 4000)))
		fl.Flush()
		<-r.Context().Done()
	}))
	t.Cleanup(upstream.Close)
	r, db, uid, token := newAuditR3GatewayAt(t, upstream.URL, 100, 2, 8, 0.2)

	sr := startStreamRequest(t, r, "/v1/messages", `{"model":"r3-model","messages":[],"stream":true}`, token)
	time.Sleep(60 * time.Millisecond)
	start := time.Now()
	sr.cancel()
	// 依赖 idleTick 的实现要到下一个 tick（1s）才返回；timer 实现 ≈80ms。
	sr.wait(t, 700*time.Millisecond)
	if elapsed := time.Since(start); elapsed > 600*time.Millisecond {
		t.Fatalf("客户端断开后 %v 才结束，远大于 drain 截止 80ms（说明截止不是 timer 唤醒）", elapsed)
	}

	rows := r4Rows(t, db, uid)
	if len(rows) != 1 {
		t.Fatalf("usage 行数 = %d, want 1", len(rows))
	}
	if rows[0].Prompt != 10 {
		t.Fatalf("prompt = %d, want 10（已上报的输入侧不得被覆盖）", rows[0].Prompt)
	}
	// 没有 message_delta：completion 仍按已交付正文估算（4000/4），账单语义不变。
	if want := r4Estimate(4000); rows[0].Completion != want {
		t.Fatalf("completion = %d, want %d（drain 截止后的估算口径不得改变）", rows[0].Completion, want)
	}
}
