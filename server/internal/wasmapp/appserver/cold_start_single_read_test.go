package appserver

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// waitToastStable 轮询 TOAST 计数直到连续两次读数相同（PG 后端的统计按 ~1s 批量刷新）。
func (e *env) waitToastStable() toastStat {
	e.t.Helper()
	prev := e.toastStats()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(1200 * time.Millisecond)
		cur := e.toastStats()
		if cur == prev {
			return cur
		}
		prev = cur
	}
	return prev
}

func (s toastStat) total() int64 { return s.hit + s.read }

// AUDIT-2026-12-08 W-6：一次冷启动（资源集 + 编译模块都未命中）只能从 PG 读一次制品。
// 修前 acquireSet 的 loader 与 acquire 的 loader 各自 GetWasmRelease 一次（都 ≤32 MiB，
// 且都在容量为 1 的 compileSem 内串行）。判据：冷请求的 TOAST 访问量不超过
// "直接读一次 archive"的 1.5 倍（修前恰为 2 倍）。
func TestServeColdStartReadsArchiveOnce(t *testing.T) {
	e := newEnv(t)
	appID := e.appID("coldonce")
	e.publishApp(appSpec{appID: appID})

	before := e.waitToastStable()
	if rec := e.get(appID, "/"); rec.Code != http.StatusOK {
		t.Fatalf("冷启动请求失败: %d body=%s", rec.Code, rec.Body.String())
	}
	if got := e.srv.CachedModuleCount(); got != 1 {
		t.Fatalf("冷启动后模块缓存条目 = %d, want 1（本用例要测的是 wasm 冷路径）", got)
	}
	afterCold := e.waitToastStable()
	cold := afterCold.total() - before.total()

	var got []byte
	if err := e.db.QueryRowContext(context.Background(),
		`SELECT archive FROM app_releases WHERE kind = $1 AND app_id = $2`,
		serverstore.AppKindWasmApp, appID).Scan(&got); err != nil {
		t.Fatalf("对照读取 archive 失败: %v", err)
	}
	afterControl := e.waitToastStable()
	one := afterControl.total() - afterCold.total()
	if one <= 0 {
		t.Skipf("本环境 TOAST 统计不可用（对照读取计数增量 = %d），无法判定", one)
	}
	if cold*2 > one*3 {
		t.Fatalf("一次冷启动读了约 %.1f 份制品（TOAST 访问 %d，单次读取 %d），want 1 份",
			float64(cold)/float64(one), cold, one)
	}
}
