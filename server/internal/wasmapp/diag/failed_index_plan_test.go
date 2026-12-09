package diag

// 本文件是 **W-12 判据**（AUDIT-2026-12-08 W-12 / 迁移 0092）：
// 「最近失败」查询必须真的能用上 0092 的部分索引 `idx_wasm_call_events_app_failed`
// （`(app_id, created_at DESC) WHERE outcome <> 'ok'`）。
//
// 缺陷形态（PR#45 审计 L4-P2）：索引谓词是字面量 `outcome <> 'ok'`，而查询写成绑定参数
// `outcome <> $2`。规划器要做"查询谓词蕴含索引谓词"的证明；在 **generic plan** 下 `$2`
// 不是常量，证明不成立 ⇒ 索引不命中，退回 0069 的 `(app_id, created_at DESC)`，而失败
// 稀少时要沿它扫完保留期内该应用的全部成功事件才能凑够 LIMIT（正是 W-12 要修的形态）。
//
// 两层判据：
//   - 静态（无需 PG）：SQL 常量里必须出现字面量谓词、不得出现 `outcome <> $n`，
//     且占位符个数与调用点实参一致；
//   - 计划级（需要 PG，缺库自动 skip）：在 generic plan 下 `EXPLAIN` 必须命中该索引。
//     这是唯一能证伪"字面量真的被规划器用上"的判据（源码字符串断言容易假绿）。
//
// 变异验证（实跑，见提交信息）：把 `recentFailuresQuery` 的谓词改回 `outcome <> $2`
// ⇒ 两条用例都红（静态判据直接判红；计划级判据显示规划器改走 0069 的索引）。

import (
	"context"
	"strings"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// failedPlanIndex 是 0092 建的部分索引名（迁移文件里的字面量）。
const failedPlanIndex = "idx_wasm_call_events_app_failed"

// TestRecentFailuresQueryUsesLiteralOutcomePredicate 是静态判据（不需要数据库）。
//
// 它判的不是"写法好看"，而是**可证伪的两件事**：谓词是字面量、没有绑定参数占位；
// 以及占位符个数与 RecentFailures 的实参个数一致（改名/加参数时不会悄悄错位）。
func TestRecentFailuresQueryUsesLiteralOutcomePredicate(t *testing.T) {
	wantPredicate := "outcome <> '" + outcomeOK + "'"
	if !strings.Contains(recentFailuresQuery, wantPredicate) {
		t.Fatalf("谓词必须是字面量 %q（绑定参数会让 0092 的部分索引在 generic plan 下不命中）：\n%s",
			wantPredicate, recentFailuresQuery)
	}
	for _, bad := range []string{"outcome <> $", "outcome!=$", "outcome <>  $"} {
		if strings.Contains(recentFailuresQuery, bad) {
			t.Fatalf("谓词不得使用绑定参数（命中 %q）：\n%s", bad, recentFailuresQuery)
		}
	}
	// $1 = app_id，$2 = LIMIT（clampLimit 的返回值）。
	if got, want := strings.Count(recentFailuresQuery, "$"), 2; got != want {
		t.Fatalf("占位符个数 = %d, want %d（RecentFailures 传 appID + clampLimit 两个实参）：\n%s",
			got, want, recentFailuresQuery)
	}
}

// TestRecentFailuresQueryHitsFailedPartialIndex 是**计划级**判据：在 generic plan 下
// （参数值不参与规划，恰是绑定参数版本失效的模式）`EXPLAIN` 必须命中 0092 的部分索引。
//
// 数据形状照搬迁移注释里的现场（"30 万行成功 + 20 行失败"）缩到 2 万 + 20：
// 失败行是**最旧**的那批 ⇒ 沿 (app_id, created_at DESC) 倒序扫要跨过全部成功事件
// 才凑够 10 条，部分索引只需读 20 条；规划器的选择因此有判别力，不是"表小随便选"。
//
// 会话纪律：`SET plan_cache_mode` / `PREPARE` 都是**连接级**的，全部语句走同一个
// `*sql.Conn`（从池里各拿一条连接会得到 "prepared statement does not exist"）。
func TestRecentFailuresQueryHitsFailedPartialIndex(t *testing.T) {
	db, cleanup := serverstore.NewTestDB(t) // 无 PG ⇒ t.Skipf（DB 用例的既有口径）
	defer cleanup()

	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `
		INSERT INTO wasm_call_events (app_id, outcome, created_at)
		SELECT 'plan-probe',
		       CASE WHEN g > 19980 THEN 'error' ELSE 'ok' END,
		       now() - (g || ' seconds')::interval
		FROM generate_series(1, 20000) g`); err != nil {
		t.Fatalf("造调用事件数据: %v", err)
	}
	// 没有统计信息时规划器按默认选择率猜，判据会变成"猜中没猜中"；ANALYZE 之后
	// `outcome <> 'ok'` 的选择率是真实值，命中与否才是对 SQL 形态的判定。
	if _, err := db.ExecContext(ctx, `ANALYZE wasm_call_events`); err != nil {
		t.Fatalf("ANALYZE wasm_call_events: %v", err)
	}

	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("取专用连接: %v", err)
	}
	defer conn.Close()
	for _, stmt := range []string{
		// 被修的就是 generic plan 形态：参数值不参与规划 ⇒ 字面量谓词才可证明蕴含。
		`SET plan_cache_mode = force_generic_plan`,
		`PREPARE l4_recent_failures(text, int) AS ` + recentFailuresQuery,
	} {
		if _, err := conn.ExecContext(ctx, stmt); err != nil {
			t.Fatalf("准备计划（%s）: %v", stmt, err)
		}
	}

	rows, err := conn.QueryContext(ctx, `EXPLAIN (COSTS OFF) EXECUTE l4_recent_failures('plan-probe', 10)`)
	if err != nil {
		t.Fatalf("EXPLAIN: %v", err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatalf("读 EXPLAIN 行: %v", err)
		}
		plan = append(plan, line)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("读 EXPLAIN: %v", err)
	}
	joined := strings.Join(plan, "\n")
	if !strings.Contains(joined, failedPlanIndex) {
		t.Fatalf("generic plan 未命中 %s ⇒ 0092 的收益消失（失败稀少时仍要扫完全部成功事件）。\n计划：\n%s",
			failedPlanIndex, joined)
	}
	// 反向确认：计划里不应再出现 0069 的等值索引作为唯一扫描来源
	//（规划器可以两者都出现，只在"完全没有 0092 索引"时才会只剩 0069）。
	if !strings.Contains(joined, "Scan") {
		t.Fatalf("EXPLAIN 输出形状不符（应含 Scan 行）：\n%s", joined)
	}
}
