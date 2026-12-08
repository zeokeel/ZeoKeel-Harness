package serverstore

import (
	"testing"
	"time"
)

// S-9（AUDIT-2026-12-08）：保留期回收掉过期月的明细分区之后，员工面的"累计"必须仍然
// 包含该月（读永久月账本）；明细与账本都在的月份只算一次（明细为准）。
// 修前"累计"只读明细 ⇒ DROP 分区后累计变小。
func TestUserUsageSummaryTotalSurvivesRetentionDrop(t *testing.T) {
	db, cleanup := newUsageDB(t)
	defer cleanup()
	uid := mustUserID(t, db)
	place := func(cost float64, at time.Time) {
		t.Helper()
		if err := ensureUsagePartition(db, at); err != nil {
			t.Fatal(err)
		}
		id, err := RecordUsageKind(db, uid, "s9-model", 100, 10, "chat")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`UPDATE usage SET cost = ?, created_at = ? WHERE id = ?`, cost, at, id); err != nil {
			t.Fatal(err)
		}
	}
	jan := BeijingDayInstant(bjDate(t, "2090-01-15"))
	feb := BeijingDayInstant(bjDate(t, "2090-02-15"))
	place(3, jan)
	place(4, feb)
	if err := RebuildUsageLedger(db, bjDate(t, "2090-01-01"), bjDate(t, "2090-02-28")); err != nil {
		t.Fatal(err)
	}
	dropUsageMonthPartition(t, db, jan) // 1 月：只剩账本；2 月：明细 + 账本

	s, err := UserUsageSummary(db, uid)
	if err != nil {
		t.Fatal(err)
	}
	if s.TotalCost != 7 || s.TotalUsage != 220 {
		t.Fatalf("累计 = %d tokens / %.4f 元, want 220 / 7.0000（1 月读账本、2 月读明细且不重复）", s.TotalUsage, s.TotalCost)
	}
	u, c, err := UserTotalUsageCost(db, uid)
	if err != nil || u != 220 || c != 7 {
		t.Fatalf("UserTotalUsageCost = %d / %.4f (err=%v), want 220 / 7", u, c, err)
	}
}
