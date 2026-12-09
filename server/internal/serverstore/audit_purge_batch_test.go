package serverstore

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"
	"time"
)

// A-8（AUDIT-2026-12-08）：审计保留清理分批删除 —— 每批（每个事务）至多
// auditPurgeBatchSize 行；结果与旧的单条 DELETE 等价（保留最新一条过期行作锚，
// 链完整）。修前只有一条语句、没有批次。
func TestA8PurgeOldAuditLogsDeletesInBatches(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()
	insert := func(prev, detail string, createdAt time.Time) string {
		created := createdAt.UTC().Format(time.RFC3339)
		sum := sha256.Sum256([]byte(auditHashPayload(prev, "admin", "housekeeping", detail, created)))
		h := hex.EncodeToString(sum[:])
		if _, err := db.Exec(`INSERT INTO audit_logs (username, action, detail, prev_hash, hash, created_at)
			VALUES (?, ?, ?, ?, ?, ?)`, "admin", "housekeeping", detail, prev, h, created); err != nil {
			t.Fatal(err)
		}
		return h
	}
	now := time.Now()
	prev := ""
	for i := 0; i < 7; i++ {
		prev = insert(prev, fmt.Sprintf("old-%d", i), now.AddDate(0, 0, -300+i))
	}
	insert(prev, "new", now)

	oldSize := auditPurgeBatchSize
	auditPurgeBatchSize = 2
	var batches []int64
	auditPurgeBatchHook = func(n int64) { batches = append(batches, n) }
	defer func() { auditPurgeBatchSize = oldSize; auditPurgeBatchHook = nil }()

	n, err := PurgeOldAuditLogs(db, now.AddDate(0, 0, -180))
	if err != nil {
		t.Fatal(err)
	}
	if n != 6 {
		t.Fatalf("删除 %d 行, want 6（7 条过期行保留最新一条作锚）", n)
	}
	if fmt.Sprint(batches) != "[2 2 2 0]" {
		t.Fatalf("批次 = %v, want [2 2 2 0]（每批至多 2 行、逐批提交）", batches)
	}
	var kept []string
	rows, err := db.Query("SELECT detail FROM audit_logs ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var d string
		if err := rows.Scan(&d); err != nil {
			t.Fatal(err)
		}
		kept = append(kept, d)
	}
	if fmt.Sprint(kept) != "[old-6 new]" {
		t.Fatalf("保留 %v, want [old-6 new]", kept)
	}
	if id, err := VerifyAuditChain(db); err != nil || id != 0 {
		t.Fatalf("清理后链校验 id=%d err=%v, want 完整", id, err)
	}
}
