package appserver

import (
	"sync"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// ===== 应用路由缓存：app_id → (应用行, 当前生效版本元数据)（AUDIT-2026-12-08 W-9）=====
//
// 修前每个应用请求（包括静态资源与 304）都要查 PG：应用反查 + 生效版本 + 身份部门，
// 一个 30 个资源的页面就是 90+ 次往返。前两次查询的结果只在"发布/切换版本/上下架/
// 冻结/删除/恢复"时改变，这里按 app_id 缓存它们，并且：
//
//   - **写路径立即失效**：上述写操作都在 api 包里，成功后经 OnAppEvict 钩子调用
//     Server.EvictApp ⇒ invalidate（单实例部署，R20）。冻结/下架/删除这类"收紧可用性"
//     的动作因此在下一请求立刻生效，不等 TTL；
//   - **短 TTL 兜底**：任何没有经过钩子的写（运维直接改库、未来新增的写路径）最多陈旧
//     routeCacheTTL；
//   - **失效与回填不竞态**：查库前记下世代号，回填时世代号变了就不写 —— 否则
//     "请求 A 读到旧行 → 冻结并失效 → A 把旧行写回缓存"会让冻结晚一个 TTL 才生效；
//   - **只缓存可服务状态**：应用不存在 / 冻结 / 下架 / 删除 / 没有生效版本 / 查库失败
//     都不缓存。于是"恢复可用性"的动作（上架、解冻、恢复、首次发布）不需要任何失效就
//     立刻可见；需要失效的只剩"收紧可用性"（下架/冻结/删除）与"切换版本"（发布生效/
//     部署/回滚/审核通过）两类，它们在 api 包里都调用 OnAppEvict；
//   - **有界**：条目数到上限先清过期项，仍满则整表清空（键是有限的应用集合，清空只是
//     多几次回源，不影响正确性）。
//
// 缓存值是指针，读者**只读不改**（serveApp 只读这两个结构体的字段）。

// routeCacheTTL 是没有经过写路径失效时的最大陈旧时间。
const routeCacheTTL = 2 * time.Second

// routeCacheMaxEntries 是路由缓存的条目上限（每个应用一条，元数据级，单条 < 2 KiB）。
const routeCacheMaxEntries = 4096

type routeEntry struct {
	app     *serverstore.WasmApp
	rel     *serverstore.WasmRelease
	expires time.Time
}

type routeCache struct {
	mu      sync.Mutex
	ttl     time.Duration
	now     func() time.Time
	gen     uint64
	entries map[string]routeEntry
}

func newRouteCache(ttl time.Duration, now func() time.Time) *routeCache {
	return &routeCache{ttl: ttl, now: now, entries: map[string]routeEntry{}}
}

// get 返回未过期的缓存项与当前世代号（未命中时调用方查库，回填时带回这个世代号）。
func (c *routeCache) get(appID string) (routeEntry, uint64, bool) {
	if c == nil || c.ttl <= 0 {
		return routeEntry{}, 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[appID]
	if ok && c.now().Before(e.expires) {
		return e, c.gen, true
	}
	return routeEntry{}, c.gen, false
}

// put 回填一项；gen 与当前世代号不一致（期间发生过失效）则放弃。
func (c *routeCache) put(appID string, gen uint64, app *serverstore.WasmApp, rel *serverstore.WasmRelease) {
	if c == nil || c.ttl <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if gen != c.gen {
		return
	}
	now := c.now()
	if len(c.entries) >= routeCacheMaxEntries {
		for k, e := range c.entries {
			if !now.Before(e.expires) {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= routeCacheMaxEntries {
			c.entries = map[string]routeEntry{}
		}
	}
	c.entries[appID] = routeEntry{app: app, rel: rel, expires: now.Add(c.ttl)}
}

// invalidate 丢掉某应用的缓存项，并推进世代号让在途回填作废。
func (c *routeCache) invalidate(appID string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gen++
	delete(c.entries, appID)
}
