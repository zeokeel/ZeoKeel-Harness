package llmgateway

import (
	"errors"
	"sync"
	"time"
)

// refreshCache 是网关热路径上"单值 + TTL"缓存的唯一实现（AUDIT-2026-12-08 S-7 / S-11）。
//
// 修复前两处缓存各有一个并发缺陷：
//   - gatewayLimitsFor 持全局锁做 DB 查询：缓存过期且连接池饱和时，所有网关请求在这把
//     锁上排队（S-7）；
//   - 路由缓存（LoadUpstreams）没有 singleflight：过期瞬间 N 个并发请求各跑一遍 N+1
//     查询（S-11）。
//
// 语义：
//   - 加载在锁外进行，同一时刻同一来源只有一次加载（singleflight）；
//   - 过期但未失效时，加载期间其它调用方直接拿旧值（stale-while-revalidate）——
//     只有 staleOK 的调用方这样做；
//   - invalidate 之后**不返回旧值**：所有调用方等新一轮加载（M-2：改完配置立即请求
//     必须看到新值）；失效前已开始的加载结果不写回缓存（世代号），避免把旧库状态
//     当成新鲜值再缓存一个 TTL。
//   - src 区分数据来源（测试里每个用例一个 *sql.DB），来源不同不共享。
type refreshCache[T any] struct {
	ttl time.Duration

	mu       sync.Mutex
	src      any
	val      T
	has      bool
	at       time.Time
	gen      uint64
	inflight *refreshCall[T]
}

type refreshCall[T any] struct {
	done chan struct{}
	src  any
	gen  uint64
	val  T
	err  error
}

// get 返回 src 对应的值；必要时调用 load（锁外、singleflight）。
func (c *refreshCache[T]) get(src any, staleOK bool, load func() (T, error)) (T, error) {
	c.mu.Lock()
	sameSrc := c.has && c.src == src
	if sameSrc && time.Since(c.at) < c.ttl {
		v := c.val
		c.mu.Unlock()
		return v, nil
	}
	if call := c.inflight; call != nil && call.src == src && call.gen == c.gen {
		if staleOK && sameSrc {
			v := c.val
			c.mu.Unlock()
			return v, nil
		}
		c.mu.Unlock()
		<-call.done
		return call.val, call.err
	}
	call := &refreshCall[T]{done: make(chan struct{}), src: src, gen: c.gen}
	c.inflight = call
	c.mu.Unlock()

	// load panic 时等待者不得拿到"零值 + nil"：先置哨兵错误，正常返回再覆盖；
	// 收尾（清 inflight + 唤醒等待者）放在 defer 里，panic 也会执行。
	call.err = errRefreshAborted
	defer func() {
		c.mu.Lock()
		if c.inflight == call {
			c.inflight = nil
		}
		if call.err == nil && call.gen == c.gen {
			c.src, c.val, c.has, c.at = src, call.val, true, time.Now()
		}
		c.mu.Unlock()
		close(call.done)
	}()
	call.val, call.err = load()
	return call.val, call.err
}

var errRefreshAborted = errors.New("gateway cache refresh aborted")

// invalidate 丢弃缓存值并推进世代号（进行中的加载结果不再写回）。
func (c *refreshCache[T]) invalidate() {
	c.mu.Lock()
	c.gen++
	c.has = false
	var zero T
	c.val = zero
	c.src = nil
	c.mu.Unlock()
}
