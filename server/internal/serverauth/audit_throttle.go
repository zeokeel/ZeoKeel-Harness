package serverauth

import (
	"database/sql"
	"fmt"
	"sync"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// 限流/容量拒绝的审计节流（AUDIT-2026-12-08 A-1）。
//
// 为什么需要：被限流的请求是**攻击者可无限触发**的事件，而审计写路径是每库单
// worker + 全局 advisory lock 串行化的哈希链（队列 256、入队超时 5s，调用方一律
// `_ =`）。修前每个 429 都同步写一条 —— 攻击者持续打限流即可挤满审计队列，管理员
// 的真实操作审计被静默丢弃，审计表也无界增长。
//
// 口径：按 (库, 来源 IP, 动作, 拒绝来源) 每个窗口（1 分钟）最多写一条；窗口内其余拒绝只计数，
// 计数随该键**下一个窗口的第一条**写进 detail（`suppressed_prev_window=N`），
// 留痕不丢“发生过多少次”这一事实。键表有上限：满了先清过期键，仍满则落到
// 按动作聚合的溢出键（ip=*），不会因来源 IP 数量膨胀而无界占内存。
const (
	rateLimitedAuditWindow     = time.Minute
	rateLimitedAuditMaxEntries = 4096
)

type throttledAuditEntry struct {
	start      time.Time
	suppressed int
}

type throttledAuditor struct {
	mu         sync.Mutex
	window     time.Duration
	max        int
	entries    map[string]*throttledAuditEntry
	now        func() time.Time
	writeAudit func(db *sql.DB, username, action, detail string) error
}

func newThrottledAuditor(window time.Duration, maxEntries int) *throttledAuditor {
	return &throttledAuditor{
		window:     window,
		max:        maxEntries,
		entries:    map[string]*throttledAuditEntry{},
		now:        time.Now,
		writeAudit: serverstore.AuditLog,
	}
}

// rateLimitedAudit 是生产路径共用的节流器（登录/OIDC/QR/MFA 的限流与容量拒绝）。
var rateLimitedAudit = newThrottledAuditor(rateLimitedAuditWindow, rateLimitedAuditMaxEntries)

// recordAudit 按 (db, ip, action) 节流写一条审计；返回本次是否真的写了。
// detail 不需要包含 ip —— 这里统一追加 `ip=<ip>`，避免各调用点各拼一遍。
func (t *throttledAuditor) recordAudit(db *sql.DB, ip, username, action, detail string) bool {
	if db == nil {
		return false
	}
	now := t.now()
	// 键带上库指针：测试里多库并存时互不串扰。detail 在所有调用点都是固定串（含枚举
	// reason），并入键是为了让同一动作的不同拒绝来源（登录桶 / MFA 桶）各自留痕；
	// 攻击者可控的 username 刻意**不**进键，否则换用户名即可绕过节流。
	dbKey := fmt.Sprintf("%p", db)
	key := dbKey + "\x00" + ip + "\x00" + action + "\x00" + detail

	t.mu.Lock()
	e, ok := t.entries[key]
	if !ok && len(t.entries) >= t.max {
		for k, old := range t.entries {
			if now.Sub(old.start) >= t.window {
				delete(t.entries, k)
			}
		}
		if len(t.entries) >= t.max {
			ip = "*"
			key = dbKey + "\x00*\x00" + action + "\x00" + detail
			e, ok = t.entries[key]
		}
	}
	if ok && now.Sub(e.start) < t.window {
		e.suppressed++
		t.mu.Unlock()
		return false
	}
	prev := 0
	if ok {
		prev = e.suppressed
	}
	t.entries[key] = &throttledAuditEntry{start: now}
	t.mu.Unlock()

	detail += " ip=" + ip
	if prev > 0 {
		detail += fmt.Sprintf(" suppressed_prev_window=%d", prev)
	}
	_ = t.writeAudit(db, username, action, detail)
	return true
}
