package appserver

import (
	"net/http"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/edge"
)

// AUDIT-2026-12-08 W-9：应用请求（含静态资源）命中路由缓存时不再查库；写路径经
// EvictApp 立即失效；没经过钩子的直接改库最多陈旧一个 TTL。
//
// 判据用"绕过钩子直接改库"来观测是否查库：缓存命中 ⇒ 改库对下一请求不可见；
// EvictApp 之后 ⇒ 立即可见。修前每请求都查库，第二步就会看到 410（必红）。
func TestRouteCacheServesFromCacheAndInvalidatesOnEvict(t *testing.T) {
	e := newEnv(t)
	appID := e.appID("routecache")
	e.publishApp(appSpec{appID: appID, config: loginConfig(), assets: map[string]string{
		"app.js": "console.log('v1')",
	}})
	if rec := e.get(appID, "/app.js"); rec.Code != http.StatusOK {
		t.Fatalf("首个请求失败: %d %s", rec.Code, rec.Body.String())
	}

	// 绕过 api 钩子直接下架：缓存命中期间下一请求仍按缓存服务（证明没有查库）。
	if err := serverstore.SetWasmAppEnabled(t.Context(), e.db, appID, false); err != nil {
		t.Fatal(err)
	}
	if rec := e.get(appID, "/app.js"); rec.Code != http.StatusOK {
		t.Fatalf("路由缓存命中时不应查库：直接改库后的下一请求应仍为 200，得到 %d", rec.Code)
	}

	// 生产路径的下架会经 OnAppEvict → EvictApp：之后立即不可服务。
	e.srv.EvictApp(appID)
	if rec := e.get(appID, "/app.js"); rec.Code != http.StatusGone {
		t.Fatalf("EvictApp 之后路由缓存必须失效：下架应用应 410，得到 %d", rec.Code)
	}
	// 不可服务状态不进缓存：重新上架（生产路径不调用钩子）立即可见。
	if err := serverstore.SetWasmAppEnabled(t.Context(), e.db, appID, true); err != nil {
		t.Fatal(err)
	}
	if rec := e.get(appID, "/app.js"); rec.Code != http.StatusOK {
		t.Fatalf("上架后应立即可服务（不可服务状态不缓存），得到 %d", rec.Code)
	}
}

// 切换生效版本后经 EvictApp 立即交付新版本；没经过钩子时 TTL 到期也会自愈。
func TestRouteCacheVersionSwitch(t *testing.T) {
	e := newEnv(t)
	appID := e.appID("routever")
	v1 := e.publishApp(appSpec{appID: appID, version: "1.0.0", config: loginConfig(), assets: map[string]string{
		"app.js": "console.log('v1')",
	}})
	v2 := e.publishApp(appSpec{appID: appID, version: "2.0.0", config: loginConfig(), assets: map[string]string{
		"app.js": "console.log('v2')",
	}})
	if got := e.get(appID, "/app.js").Header().Get(edge.AppVersionHeader); got != "2.0.0" {
		t.Fatalf("前置：应交付 v2，得到 %q", got)
	}

	// 回滚到 v1 并经钩子失效 ⇒ 下一请求立即是 v1。
	if _, _, err := serverstore.DeployWasmRelease(t.Context(), e.db, serverstore.DeployWasmReleaseInput{
		AppID: appID, ReleaseID: v1.ID, Actor: "alice", ActorRole: serverstore.ActorRoleOwner,
	}); err != nil {
		t.Fatal(err)
	}
	e.srv.EvictApp(appID)
	if got := e.get(appID, "/app.js").Header().Get(edge.AppVersionHeader); got != "1.0.0" {
		t.Fatalf("切换版本并失效后应立即交付 v1，得到 %q", got)
	}

	// 不经钩子再切回 v2：TTL 内仍是 v1，TTL 过后自愈为 v2。
	if _, _, err := serverstore.DeployWasmRelease(t.Context(), e.db, serverstore.DeployWasmReleaseInput{
		AppID: appID, ReleaseID: v2.ID, Actor: "alice", ActorRole: serverstore.ActorRoleOwner,
	}); err != nil {
		t.Fatal(err)
	}
	base := time.Now()
	e.srv.routes.now = func() time.Time { return base }
	e.srv.routes.invalidate(appID) // 让下一请求按注入时钟回填
	if got := e.get(appID, "/app.js").Header().Get(edge.AppVersionHeader); got != "2.0.0" {
		t.Fatalf("回填应读到 v2，得到 %q", got)
	}
	if _, _, err := serverstore.DeployWasmRelease(t.Context(), e.db, serverstore.DeployWasmReleaseInput{
		AppID: appID, ReleaseID: v1.ID, Actor: "alice", ActorRole: serverstore.ActorRoleOwner,
	}); err != nil {
		t.Fatal(err)
	}
	if got := e.get(appID, "/app.js").Header().Get(edge.AppVersionHeader); got != "2.0.0" {
		t.Fatalf("TTL 内（未经钩子）应仍按缓存交付 v2，得到 %q", got)
	}
	e.srv.routes.now = func() time.Time { return base.Add(routeCacheTTL + time.Millisecond) }
	if got := e.get(appID, "/app.js").Header().Get(edge.AppVersionHeader); got != "1.0.0" {
		t.Fatalf("TTL 过后必须自愈到当前指针 v1，得到 %q", got)
	}
}

// 失效与回填不竞态：查库期间发生的失效必须让这次回填作废。
func TestRouteCachePutAfterInvalidateIsDropped(t *testing.T) {
	c := newRouteCache(time.Minute, time.Now)
	_, gen, hit := c.get("demo")
	if hit {
		t.Fatal("空缓存不应命中")
	}
	c.invalidate("demo") // 模拟"查库期间被冻结并失效"
	c.put("demo", gen, &serverstore.WasmApp{AppID: "demo"}, &serverstore.WasmRelease{Version: "1.0.0"})
	if _, _, hit := c.get("demo"); hit {
		t.Fatal("失效之后的旧回填被写进了缓存：冻结会晚一个 TTL 才生效")
	}
}
