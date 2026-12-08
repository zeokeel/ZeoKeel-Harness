package serverstore

import "testing"

// S-15（AUDIT-2026-12-08）：请求明细翻页（page > 1）复用第 1 页算出的总数，不再每页
// COUNT(*)；第 1 页总是重算。判据：第 1 页之后再写入一行 —— 第 2 页的 total 仍是第 1 页
// 的值（证明没有重数），回到第 1 页才看到新总数。修前第 2 页会立刻数到新行。
func TestS15UsageRequestTotalReusedAcrossPages(t *testing.T) {
	db, cleanup := NewTestDB(t)
	defer cleanup()
	uid, err := CreateUser(db, &User{Username: "s15", Source: "local", Status: 1})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if _, err := RecordUsageKind(db, uid, "s15-m", 10, 1, "chat"); err != nil {
			t.Fatal(err)
		}
	}
	from, to := bjDay(1), bjDay(-1)
	_, total1, err := ListUsageRequests(db, from, to, "s15", "", "", 1, 2)
	if err != nil || total1 != 3 {
		t.Fatalf("第 1 页 total = %d (err=%v), want 3", total1, err)
	}
	if _, err := RecordUsageKind(db, uid, "s15-m", 10, 1, "chat"); err != nil {
		t.Fatal(err)
	}
	rows2, total2, err := ListUsageRequests(db, from, to, "s15", "", "", 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	if total2 != 3 {
		t.Fatalf("第 2 页 total = %d, want 3（翻页应复用第 1 页的总数，而不是重新 COUNT）", total2)
	}
	if len(rows2) != 2 {
		t.Fatalf("第 2 页行数 = %d, want 2（分页本身仍读实时数据）", len(rows2))
	}
	if _, total, err := ListUsageRequests(db, from, to, "s15", "", "", 1, 2); err != nil || total != 4 {
		t.Fatalf("回到第 1 页 total = %d (err=%v), want 4", total, err)
	}
	// 不同筛选条件互不复用。
	if _, total, err := ListUsageRequests(db, from, to, "s15", "", "embedding", 2, 2); err != nil || total != 0 {
		t.Fatalf("另一筛选条件的第 2 页 total = %d (err=%v), want 0", total, err)
	}
}
