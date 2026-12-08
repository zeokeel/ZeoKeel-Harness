package capabilities

import (
	"encoding/json"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// AUDIT-2026-12-08 F-1（服务端部分）：审批队列提供计数接口与分页，旧调用不变。

func TestF1ApprovalCountsKeysAlwaysPresent(t *testing.T) {
	got := approvalCounts([]ApprovalRow{{Status: "pending"}, {Status: "pending"}, {Status: "approved"}})
	want := map[string]int{"all": 3, "pending": 2, "approved": 1, "rejected": 0}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("counts[%s] = %d, want %d（全部=%v）", k, got[k], v, got)
		}
	}
	if len(got) != 4 {
		t.Fatalf("counts 键必须固定四个：%v", got)
	}
}

// TestF1ApprovalsCountsOnlyAndPaging（需 PG）：counts_only 与按 status=all 拉全量
// 再前端计数的结果一致、且不下发行；分页切片与 total 正确；不带参数时旧形态不变。
func TestF1ApprovalsCountsOnlyAndPaging(t *testing.T) {
	r, db, adminHdr, _ := setupRouter(t)
	defer db.Close()
	for _, s := range []struct {
		name, ver string
		st        serverstore.SharedSkillStatus
	}{
		{"s1", "1.0.0", serverstore.SharedSkillPending},
		{"s2", "1.0.0", serverstore.SharedSkillApproved},
		{"s3", "1.0.0", serverstore.SharedSkillPending},
	} {
		if _, err := serverstore.CreateSharedSkill(db, &serverstore.SharedSkill{Name: s.name, Version: s.ver, Author: "alice", Status: s.st}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := serverstore.CreateAgentPreset(db, &serverstore.AgentPreset{Name: "a1", Version: "1.0.0", Author: "alice", Status: serverstore.AgentPresetPending}); err != nil {
		t.Fatal(err)
	}

	w := doGet(t, r, "/api/server/admin/capabilities/approvals?counts_only=1", adminHdr)
	var counts struct {
		Counts    map[string]int    `json:"counts"`
		Approvals []json.RawMessage `json:"approvals"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &counts); err != nil {
		t.Fatal(err)
	}
	if counts.Approvals != nil {
		t.Fatal("counts_only 不得下发行")
	}
	if counts.Counts["all"] != 4 || counts.Counts["pending"] != 3 || counts.Counts["approved"] != 1 || counts.Counts["rejected"] != 0 {
		t.Fatalf("counts = %v", counts.Counts)
	}
	w = doGet(t, r, "/api/server/admin/capabilities/approvals?counts_only=1&type=skill", adminHdr)
	_ = json.Unmarshal(w.Body.Bytes(), &counts)
	if counts.Counts["all"] != 3 || counts.Counts["pending"] != 2 {
		t.Fatalf("type=skill counts = %v", counts.Counts)
	}

	var page struct {
		Approvals []ApprovalRow `json:"approvals"`
		Total     int           `json:"total"`
		Page      int           `json:"page"`
		Size      int           `json:"size"`
	}
	w = doGet(t, r, "/api/server/admin/capabilities/approvals?status=all&page=2&size=3", adminHdr)
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if page.Total != 4 || page.Page != 2 || page.Size != 3 || len(page.Approvals) != 1 {
		t.Fatalf("page = total %d page %d size %d rows %d", page.Total, page.Page, page.Size, len(page.Approvals))
	}
	w = doGet(t, r, "/api/server/admin/capabilities/approvals?status=all&page=9&size=3", adminHdr)
	page.Approvals = nil
	_ = json.Unmarshal(w.Body.Bytes(), &page)
	if len(page.Approvals) != 0 || page.Total != 4 {
		t.Fatalf("越界页应为空：rows=%d total=%d", len(page.Approvals), page.Total)
	}

	// 旧调用：不带分页参数 ⇒ 全量行（只多一个 total）。
	w = doGet(t, r, "/api/server/admin/capabilities/approvals?status=all", adminHdr)
	page = struct {
		Approvals []ApprovalRow `json:"approvals"`
		Total     int           `json:"total"`
		Page      int           `json:"page"`
		Size      int           `json:"size"`
	}{}
	_ = json.Unmarshal(w.Body.Bytes(), &page)
	if len(page.Approvals) != 4 || page.Total != 4 || page.Page != 0 {
		t.Fatalf("旧形态 rows=%d total=%d page=%d", len(page.Approvals), page.Total, page.Page)
	}
}
