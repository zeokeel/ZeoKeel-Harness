package serverstore

import (
	"database/sql"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// explainTouchedUsagePartitions 返回一条语句的计划里出现的 usage 月分区名集合
// （计划期裁剪之后剩下的；EXPLAIN 带实参 ⇒ 自定义计划）。
func explainTouchedUsagePartitions(t *testing.T, db *sql.DB, stmt string, args ...any) map[string]bool {
	t.Helper()
	var raw string
	if err := db.QueryRow("EXPLAIN (FORMAT JSON) "+stmt, args...).Scan(&raw); err != nil {
		t.Fatalf("EXPLAIN %s: %v", stmt, err)
	}
	var plan any
	if err := json.Unmarshal([]byte(raw), &plan); err != nil {
		t.Fatalf("解析计划: %v", err)
	}
	out := map[string]bool{}
	var walk func(v any)
	walk = func(v any) {
		switch x := v.(type) {
		case map[string]any:
			if rel, ok := x["Relation Name"].(string); ok && strings.HasPrefix(rel, "usage_") {
				out[rel] = true
			}
			for _, c := range x {
				walk(c)
			}
		case []any:
			for _, c := range x {
				walk(c)
			}
		}
	}
	walk(plan)
	return out
}

// S-2（AUDIT-2026-12-08）：本进程插入的 usage 行，后续按 id 的语句必须带上分区键，
// 计划里只剩一个月分区；修前形态（只有 `id = ?`）会触达全部月分区。
func TestS2UsageRowByIDStatementsPruneToOnePartition(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()
	uid, err := CreateUser(db, &User{Username: "s2-prune", Source: "local", Status: 1})
	if err != nil {
		t.Fatal(err)
	}
	at := BeijingDayInstant(bjDate(t, "2097-05-10"))
	for _, m := range []string{"2097-03-10", "2097-04-10", "2097-05-10", "2097-06-10"} {
		if err := ensureUsagePartition(db, BeijingDayInstant(bjDate(t, m))); err != nil {
			t.Fatalf("建分区 %s: %v", m, err)
		}
	}
	id, err := recordUsageKindAt(db, uid, "s2-model", 0, 0, "chat", at)
	if err != nil {
		t.Fatal(err)
	}

	where, args, keyed := usageRowWhere(db, id)
	if !keyed {
		t.Fatalf("刚插入的行没有登记分区键（usageRowWhere 回落成了 %q）", where)
	}
	got := explainTouchedUsagePartitions(t, db, "UPDATE usage SET provider_id = 1"+where, args...)
	if len(got) != 1 || !got["usage_209705"] {
		t.Fatalf("带分区键的按 id 更新触达分区 %v，want 只有 usage_209705", got)
	}
	// 对照：修前形态触达不止一个分区（这正是 S-2 要消掉的锁放大）。
	old := explainTouchedUsagePartitions(t, db, "UPDATE usage SET provider_id = 1 WHERE id = ?", id)
	if len(old) < 4 {
		t.Fatalf("对照组（只有 id = ?）只触达 %v —— 夹具没有造出多分区", old)
	}

	// 三个按 id 的入口在带键形态下照常生效。
	if err := SetUsageProvider(db, id, 7); err != nil {
		t.Fatal(err)
	}
	if err := updateUsageTokensAt(db, id, 11, 22, at); err != nil {
		t.Fatal(err)
	}
	var pid, pt, ct int64
	if err := db.QueryRow("SELECT provider_id, prompt_tokens, completion_tokens FROM usage WHERE id = ?", id).Scan(&pid, &pt, &ct); err != nil {
		t.Fatal(err)
	}
	if pid != 7 || pt != 11 || ct != 22 {
		t.Fatalf("回填结果 provider=%d prompt=%d completion=%d, want 7/11/22", pid, pt, ct)
	}
	if err := DeleteUsage(db, id); err != nil {
		t.Fatal(err)
	}
	if _, _, keyed := usageRowWhere(db, id); keyed {
		t.Fatal("删除后分区键记忆应当被移除")
	}
}

// S-2：记忆与库不一致（库外改写了 created_at）时不得静默落空 —— 回落按 id 重做。
func TestS2StaleRowKeyFallsBackToIDOnly(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()
	uid, err := CreateUser(db, &User{Username: "s2-stale", Source: "local", Status: 1})
	if err != nil {
		t.Fatal(err)
	}
	at := BeijingDayInstant(bjDate(t, "2097-05-10"))
	moved := BeijingDayInstant(bjDate(t, "2097-05-20"))
	id, err := recordUsageKindAt(db, uid, "s2-model", 1, 1, "chat", at)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE usage SET created_at = ? WHERE id = ?", moved, id); err != nil {
		t.Fatal(err)
	}
	if err := updateUsageTokensAt(db, id, 5, 6, at); err != nil {
		t.Fatalf("陈旧分区键下回填: %v", err)
	}
	var pt int64
	if err := db.QueryRow("SELECT prompt_tokens FROM usage WHERE id = ?", id).Scan(&pt); err != nil || pt != 5 {
		t.Fatalf("陈旧分区键下回填落空：prompt=%d err=%v", pt, err)
	}
	// 再造一次陈旧，验证写语句（DELETE）的回落。
	usageRowKeys.remember(db, id, at)
	if err := DeleteUsage(db, id); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM usage WHERE id = ?", id).Scan(&n); err != nil || n != 0 {
		t.Fatalf("陈旧分区键下删除落空：剩 %d 行 err=%v", n, err)
	}
}

// S-4（AUDIT-2026-12-08）：同月第二次写入不再做分区目录探测（进程内记住"已就绪"）；
// 分区在库外被摘掉后，插入撞 23514 ⇒ 失效并自愈；保留期清理后整库失效。
func TestS4UsagePartitionReadyMemoAndSelfHeal(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()
	uid, err := CreateUser(db, &User{Username: "s4-memo", Source: "local", Status: 1})
	if err != nil {
		t.Fatal(err)
	}
	at := BeijingDayInstant(bjDate(t, "2097-08-10"))
	if usagePartitionsReady.has(db, at) {
		t.Fatal("新库不应有就绪记忆")
	}
	if _, err := recordUsageKindAt(db, uid, "s4", 1, 1, "chat", at); err != nil {
		t.Fatal(err)
	}
	if !usagePartitionsReady.has(db, at) {
		t.Fatal("首次写入成功后应记住该月分区已就绪（否则每次写入都要完整探测）")
	}

	// 库外摘掉该月分区：记忆仍在，但插入会撞 23514 ⇒ 失效 + 重建 + 重试，写入成功。
	dropUsageMonthPartition(t, db, at)
	if _, err := recordUsageKindAt(db, uid, "s4", 2, 2, "chat", at.Add(time.Hour)); err != nil {
		t.Fatalf("分区被库外删除后写入应自愈: %v", err)
	}
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM usage_209708").Scan(&n); err != nil || n != 1 {
		t.Fatalf("自愈后 usage_209708 行数 = %d (err=%v), want 1", n, err)
	}

	// 保留期清理（可能 DETACH/DROP）之后整库记忆作废。
	if err := CleanupUsageRetention(db); err != nil {
		t.Fatalf("保留期清理: %v", err)
	}
	if usagePartitionsReady.has(db, at) {
		t.Fatal("保留期清理之后就绪记忆必须失效")
	}
}
