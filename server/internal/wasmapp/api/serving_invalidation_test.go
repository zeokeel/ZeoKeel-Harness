package api

import (
	"net/http"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// AUDIT-2026-12-08 W-9：appserver 按 app_id 缓存"应用行 + 生效版本"，生效版本切换的
// 每条写路径都必须经 OnAppEvict 立即失效。修前只有回滚会逐出；发布即生效与前进部署
// 都不通知 ⇒ 加缓存后新版本会晚一个 TTL 才上线。
func TestVersionSwitchPathsNotifyServingInvalidation(t *testing.T) {
	e, rec := newEvictEnv(t)

	// ① 发布即生效（未开审核）。
	e.publishOK(e.tokens["alice"], "inv-publish", "1.0.0", testGuestModule(t), goodConfig())
	if got := rec.snapshot(); len(got) != 1 || got[0] != "inv-publish" {
		t.Fatalf("发布即生效必须通知失效一次 inv-publish，得到 %v", got)
	}

	// ② 前进部署（员工面部署端点）。
	rec.reset()
	e.seedLifecycleApp("inv-deploy", "alice")
	e.seedLifecycleRelease("inv-deploy", "1.0.0", serverstore.ReleaseStatusApproved, true)
	w := e.req(http.MethodPost, "/api/client/v2/apps/wasm/inv-deploy/deployments", e.tokens["alice"],
		map[string]any{"version": "1.0.0"})
	if w.Code != http.StatusOK {
		t.Fatalf("部署失败: %d %s", w.Code, w.Body.String())
	}
	if got := rec.snapshot(); len(got) != 1 || got[0] != "inv-deploy" {
		t.Fatalf("前进部署必须通知失效一次 inv-deploy，得到 %v", got)
	}
	// 幂等部署（指针未变）不通知。
	rec.reset()
	if w := e.req(http.MethodPost, "/api/client/v2/apps/wasm/inv-deploy/deployments", e.tokens["alice"],
		map[string]any{"version": "1.0.0"}); w.Code != http.StatusOK {
		t.Fatalf("幂等部署失败: %d %s", w.Code, w.Body.String())
	}
	if got := rec.snapshot(); len(got) != 0 {
		t.Fatalf("幂等部署没有切换版本，不应通知，得到 %v", got)
	}
}
