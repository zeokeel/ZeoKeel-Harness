package llmgateway

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// AUDIT-2026-12-08 S-11：过期瞬间 N 个并发调用方只触发一次加载。
func TestRefreshCacheSingleflightColdLoad(t *testing.T) {
	c := refreshCache[int]{ttl: time.Minute}
	var loads atomic.Int64
	release := make(chan struct{})
	load := func() (int, error) {
		loads.Add(1)
		<-release
		return 42, nil
	}
	var wg sync.WaitGroup
	results := make([]int, 50)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			v, _ := c.get("db", true, load)
			results[i] = v
		}(i)
	}
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	if n := loads.Load(); n != 1 {
		t.Fatalf("loads = %d, want 1", n)
	}
	for _, v := range results {
		if v != 42 {
			t.Fatalf("result %d, want 42", v)
		}
	}
}

// AUDIT-2026-12-08 S-7：过期后一个调用方在锁外重载，其余调用方立即拿旧值（不排队）。
func TestRefreshCacheServesStaleWhileReloading(t *testing.T) {
	c := refreshCache[int]{ttl: 10 * time.Millisecond}
	if v, _ := c.get("db", true, func() (int, error) { return 1, nil }); v != 1 {
		t.Fatal("seed")
	}
	time.Sleep(20 * time.Millisecond)
	release := make(chan struct{})
	started := make(chan struct{})
	reloaded := make(chan struct{})
	go func() {
		defer close(reloaded)
		_, _ = c.get("db", true, func() (int, error) { close(started); <-release; return 2, nil })
	}()
	<-started
	done := make(chan int, 1)
	go func() {
		v, _ := c.get("db", true, func() (int, error) { t.Error("second loader must not run"); return 0, nil })
		done <- v
	}()
	select {
	case v := <-done:
		if v != 1 {
			t.Fatalf("stale value = %d, want 1", v)
		}
	case <-time.After(time.Second):
		t.Fatal("caller blocked behind the in-flight reload (S-7)")
	}
	c.ttl = time.Minute // 重载完成后不应再过期
	close(release)
	<-reloaded
	if v, _ := c.get("db", true, func() (int, error) { return 3, nil }); v != 2 {
		t.Fatalf("after reload = %d, want 2", v)
	}
}

// M-2 配合：invalidate 之后不返回旧值；失效前开始的加载结果不写回缓存。
func TestRefreshCacheInvalidateDuringLoad(t *testing.T) {
	c := refreshCache[int]{ttl: time.Minute}
	release := make(chan struct{})
	started := make(chan struct{})
	go func() {
		_, _ = c.get("db", true, func() (int, error) { close(started); <-release; return 1, nil })
	}()
	<-started
	c.invalidate()
	close(release)
	time.Sleep(10 * time.Millisecond)
	var loads int
	v, _ := c.get("db", true, func() (int, error) { loads++; return 2, nil })
	if v != 2 || loads != 1 {
		t.Fatalf("v=%d loads=%d, want fresh load after invalidate", v, loads)
	}
}

// 不同来源（测试里每个用例一个库）不共享；load panic 不留下"零值 + nil"的等待结果。
func TestRefreshCacheSourceIsolationAndPanic(t *testing.T) {
	c := refreshCache[int]{ttl: time.Minute}
	_, _ = c.get("a", true, func() (int, error) { return 1, nil })
	if v, _ := c.get("b", true, func() (int, error) { return 2, nil }); v != 2 {
		t.Fatalf("src b got %d", v)
	}
	c2 := refreshCache[int]{ttl: time.Minute}
	func() {
		defer func() { _ = recover() }()
		_, _ = c2.get("x", true, func() (int, error) { panic("boom") })
	}()
	if v, err := c2.get("x", true, func() (int, error) { return 7, nil }); v != 7 || err != nil {
		t.Fatalf("after panic: v=%d err=%v", v, err)
	}
}
