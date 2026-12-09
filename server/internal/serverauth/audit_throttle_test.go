package serverauth

import (
	"database/sql"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// A-1（AUDIT-2026-12-08）：限流状态下每个 429 都同步写一条哈希链审计，攻击者可挤满
// 审计队列。判据：同一 (ip, 动作, 来源) 一分钟内最多一条，其余计数并在下一窗口
// 首条带出；键表有上限。

type capturedAudit struct{ username, action, detail string }

func newTestThrottle(max int) (*throttledAuditor, *[]capturedAudit, *time.Time) {
	var mu sync.Mutex
	got := []capturedAudit{}
	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	t := newThrottledAuditor(time.Minute, max)
	t.now = func() time.Time { return now }
	t.writeAudit = func(_ *sql.DB, username, action, detail string) error {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, capturedAudit{username, action, detail})
		return nil
	}
	return t, &got, &now
}

func TestA1RateLimitedAuditAtMostOncePerMinute(t *testing.T) {
	th, got, now := newTestThrottle(64)
	db := &sql.DB{}
	for i := 0; i < 500; i++ {
		th.recordAudit(db, "192.0.2.10", fmt.Sprintf("user%d", i), "login_fail", "rate_limited")
	}
	if len(*got) != 1 {
		t.Fatalf("一分钟内 500 次限流写了 %d 条审计，want 1", len(*got))
	}
	if d := (*got)[0].detail; d != "rate_limited ip=192.0.2.10" {
		t.Fatalf("首条 detail = %q", d)
	}
	// 同一 IP 的不同拒绝来源各自留痕。
	th.recordAudit(db, "192.0.2.10", "u", "login_fail", "rate_limited mfa user")
	// 不同 IP 各自留痕。
	th.recordAudit(db, "192.0.2.11", "u", "login_fail", "rate_limited")
	if len(*got) != 3 {
		t.Fatalf("不同来源/IP 应各写一条，got %d", len(*got))
	}
	*now = now.Add(time.Minute)
	th.recordAudit(db, "192.0.2.10", "x", "login_fail", "rate_limited")
	last := (*got)[len(*got)-1]
	if !strings.Contains(last.detail, "suppressed_prev_window=499") {
		t.Fatalf("下一窗口首条必须带上被抑制计数，got %q", last.detail)
	}
}

func TestA1RateLimitedAuditBoundedKeys(t *testing.T) {
	th, got, _ := newTestThrottle(8)
	db := &sql.DB{}
	for i := 0; i < 1000; i++ {
		th.recordAudit(db, fmt.Sprintf("198.51.100.%d", i%250)+fmt.Sprint(i), "u", "qr_flow_capacity", "capacity_rejected reason=per_ip_quota")
	}
	th.mu.Lock()
	n := len(th.entries)
	th.mu.Unlock()
	if n > 9 {
		t.Fatalf("键表 = %d 项，超过上限 8 + 溢出键", n)
	}
	// 8 个真实键 + 1 条溢出键（ip=*）的首条；其余全部被抑制。
	if len(*got) != 9 {
		t.Fatalf("写入 %d 条审计，want 9", len(*got))
	}
	if !strings.HasSuffix((*got)[8].detail, "ip=*") {
		t.Fatalf("溢出键 detail = %q，want 以 ip=* 结尾", (*got)[8].detail)
	}
}

// TestA1QRCapacityRejectionAuditThrottled：端到端判据（需 PG）。单 IP 在途配额打满后
// 连续 50 次容量拒绝，审计表里只出现一条 qr_flow_capacity；修前是 50 条。
func TestA1QRCapacityRejectionAuditThrottled(t *testing.T) {
	fake := &fakeQRProvider{name: "wecom"}
	r, api := newQRTestServer(t, fake)
	for i := 0; i < qrMaxFlowsPerIP; i++ {
		qrStart(t, r, "wecom")
	}
	for i := 0; i < 50; i++ {
		w, _ := doJSON(t, r, "POST", "/api/client/v2/auth/wecom/qr/start", `{}`, nil)
		if w.Code != http.StatusTooManyRequests {
			t.Fatalf("第 %d 次容量拒绝 = %d, want 429", i+1, w.Code)
		}
	}
	if got := QRFlowCapacityRejections(); got != 50 {
		t.Fatalf("容量拒绝计数 = %d, want 50（计数不受审计节流影响）", got)
	}
	var n int
	if err := api.DB.QueryRow(
		`SELECT COUNT(*) FROM audit_logs WHERE action='qr_flow_capacity'`,
	).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("qr_flow_capacity 审计条数 = %d, want 1", n)
	}
}

func TestA1RateLimitedAuditNilDB(t *testing.T) {
	th, got, _ := newTestThrottle(8)
	if th.recordAudit(nil, "192.0.2.1", "u", "login_fail", "rate_limited") || len(*got) != 0 {
		t.Fatal("nil DB 不得写审计")
	}
}
