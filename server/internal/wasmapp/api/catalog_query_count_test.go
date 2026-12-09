package api

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/appcfg"
)

// releaseScans 读 app_releases 表被扫描（顺序 + 索引）的累计次数。
//
// 只看这张表：同一时段里后台任务（事件落库、调度器）也在写别的表，库级计数会有噪声。
// 统计由各 PG 后端批量刷新：调用前把连接池的空闲连接全部关掉（后端退出时同步刷新），
// 再轮询到读数稳定，避免"刷新延迟"造成的假差异。
func (e *testEnv) releaseScans() int64 {
	e.t.Helper()
	read := func() int64 {
		e.db.SetMaxIdleConns(0)
		defer e.db.SetMaxIdleConns(2)
		var n int64
		if err := e.db.QueryRowContext(context.Background(),
			`SELECT COALESCE(seq_scan, 0) + COALESCE(idx_scan, 0) FROM pg_stat_user_tables
			 WHERE schemaname = 'public' AND relname = 'app_releases'`).Scan(&n); err != nil {
			e.t.Fatalf("读 pg_stat_user_tables 失败: %v", err)
		}
		return n
	}
	prev := read()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(1200 * time.Millisecond)
		cur := read()
		if cur == prev {
			return cur
		}
		prev = cur
	}
	return prev
}

// catalogReleaseScans 返回一次 GET /catalog 对 app_releases 的扫描次数。
func (e *testEnv) catalogReleaseScans(token string) int64 {
	e.t.Helper()
	before := e.releaseScans()
	if w := e.req(http.MethodGet, "/api/client/v2/apps/wasm/catalog", token, nil); w.Code != http.StatusOK {
		e.t.Fatalf("catalog = %d %s", w.Code, w.Body.String())
	}
	return e.releaseScans() - before
}

// AUDIT-2026-12-08 W-7：目录的首版行信息必须批量取。修前每个"归属人自己、尚无生效
// 版本"的行各调一次 ListWasmReleases（N+1）。判据：首版待审行从 1 个增加到 4 个，
// 一次目录请求对 app_releases 的扫描次数不变（修前 1→4）。
func TestCatalogFirstReleaseIsBatched(t *testing.T) {
	e := reviewEnv(t)
	guest := testGuestModule(t)
	alice := e.tokens["alice"]
	e.publishTitled(alice, "w7-first-0", "1.0.0", "首版 0", "批量取首版", string(appcfg.AccessLogin), guest)
	one := e.catalogReleaseScans(alice)
	for i := 1; i < 4; i++ {
		id := fmt.Sprintf("w7-first-%d", i)
		e.publishTitled(alice, id, "1.0.0", "首版", "批量取首版", string(appcfg.AccessLogin), guest)
	}
	four := e.catalogReleaseScans(alice)
	for i := 0; i < 4; i++ {
		if row := e.catalogRow(alice, fmt.Sprintf("w7-first-%d", i)); row == nil || row["first_release"] != true {
			t.Fatalf("w7-first-%d 应作为首版行列给归属人: %+v", i, row)
		}
	}
	if four != one {
		t.Fatalf("首版行 1→4 个，目录对 app_releases 的扫描 %d→%d 次：每行一次查询（N+1）", one, four)
	}
}
