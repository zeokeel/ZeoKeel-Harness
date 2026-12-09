package clientplugins

import (
	dlist "container/list"
	"context"
	"sync"
)

// bundleCache 是插件 bundle 的进程内缓存（AUDIT-2026-12-08 A-4）。
//
//   - 键是 sha256：内容寻址，同一键的字节永远不变，因此不需要失效逻辑（覆盖上传
//     会换 sha，旧键自然被 LRU 挤出）；
//   - 总字节有上限（maxBytes），超过上限的单个 bundle 不进缓存；
//   - 未命中时同一 sha 的并发请求只触发一次加载（其余请求等同一个结果）；
//   - 不同 sha 的并发加载受 sem 约束 —— 每次加载都要把整段 bytea 读进内存，
//     这道闸才是"新版本上线后全员同时拉取"时内存峰值的上界。
//
// 加载在独立 goroutine 里执行，不绑定任何一个请求的 ctx：发起加载的那个客户端
// 断开时，等同一结果的其它请求不应跟着失败。
type bundleCache struct {
	mu       sync.Mutex
	maxBytes int64
	bytes    int64
	items    map[string]*dlist.Element
	lru      *dlist.List
	inflight map[string]*bundleLoad
	sem      chan struct{}
}

type bundleEntry struct {
	sha  string
	data []byte
}

type bundleLoad struct {
	done chan struct{}
	data []byte
	err  error
}

const (
	// bundleCacheMaxBytes：单个 bundle 上限 24 MiB，典型 UI bundle 约 2–3 MB；
	// 64 MiB 足够容纳在用的全部插件，又不会让缓存本身成为内存问题。
	bundleCacheMaxBytes = 64 << 20
	// bundleMaxConcurrentLoads：同时从库里整段读 bytea 的上限（4 × 24 MiB）。
	bundleMaxConcurrentLoads = 4
)

var bundles = newBundleCache(bundleCacheMaxBytes, bundleMaxConcurrentLoads)

func newBundleCache(maxBytes int64, maxLoads int) *bundleCache {
	return &bundleCache{
		maxBytes: maxBytes,
		items:    map[string]*dlist.Element{},
		lru:      dlist.New(),
		inflight: map[string]*bundleLoad{},
		sem:      make(chan struct{}, maxLoads),
	}
}

// get 返回 sha 对应的字节；未命中时用 load 加载（合并并发、受并发闸约束）。
// 返回的切片被多个请求共享，调用方只读。
func (b *bundleCache) get(ctx context.Context, sha string, load func() ([]byte, error)) ([]byte, error) {
	b.mu.Lock()
	if el, ok := b.items[sha]; ok {
		b.lru.MoveToFront(el)
		data := el.Value.(*bundleEntry).data
		b.mu.Unlock()
		return data, nil
	}
	f, ok := b.inflight[sha]
	if !ok {
		f = &bundleLoad{done: make(chan struct{})}
		b.inflight[sha] = f
		go b.fill(sha, f, load)
	}
	b.mu.Unlock()
	select {
	case <-f.done:
		return f.data, f.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (b *bundleCache) fill(sha string, f *bundleLoad, load func() ([]byte, error)) {
	b.sem <- struct{}{}
	data, err := load()
	<-b.sem
	b.mu.Lock()
	delete(b.inflight, sha)
	if err == nil {
		b.addLocked(sha, data)
	}
	b.mu.Unlock()
	f.data, f.err = data, err
	close(f.done)
}

func (b *bundleCache) addLocked(sha string, data []byte) {
	size := int64(len(data))
	if size > b.maxBytes {
		return
	}
	for b.bytes+size > b.maxBytes {
		back := b.lru.Back()
		if back == nil {
			break
		}
		old := b.lru.Remove(back).(*bundleEntry)
		delete(b.items, old.sha)
		b.bytes -= int64(len(old.data))
	}
	b.items[sha] = b.lru.PushFront(&bundleEntry{sha: sha, data: data})
	b.bytes += size
}
