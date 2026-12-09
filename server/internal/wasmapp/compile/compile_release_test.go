package compile

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/compile/testdata/wasmtest"
)

// AUDIT-2026-12-08 W-13：调用方放弃等待后编译仍在后台跑，"每用户同时 1 次编译"的
// 占位必须跟随任务、在任务真正结束时才释放，而不是在调用方返回时释放。
func TestCompileReleasingHoldsSlotUntilJobEnds(t *testing.T) {
	helper := compileHelperChild(t)
	c := newTestCompiler(t, helper, func(o *Options) {
		o.Timeout = 800 * time.Millisecond
		o.ChildArgs = []string{"-sleep", "30s"}
	})
	mod := writeModule(t, t.TempDir(), "app.wasm", wasmtest.Base())

	var released atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // 调用方（HTTP 请求）已经断开
	if _, err := c.CompileReleasing(ctx, mod, func() { released.Add(1) }); err == nil {
		t.Fatal("调用方已取消时应立即返回错误")
	}
	if n := released.Load(); n != 0 {
		t.Fatalf("调用方返回时编译仍在跑：占位不得提前释放（released=%d）", n)
	}
	deadline := time.Now().Add(20 * time.Second)
	for released.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if n := released.Load(); n != 1 {
		t.Fatalf("任务结束后占位必须恰好释放一次，得到 %d", n)
	}
}

// 入队失败（队列满）时立即释放，不让占位悬空。
func TestCompileReleasingReleasesWhenNotEnqueued(t *testing.T) {
	c := newTestCompiler(t, compileHelperChild(t), nil)
	var released atomic.Int32
	if _, err := c.CompileReleasing(context.Background(), "relative/path.wasm", func() { released.Add(1) }); err == nil {
		t.Fatal("非绝对路径应被拒")
	}
	if n := released.Load(); n != 1 {
		t.Fatalf("未入队的任务必须立即释放占位一次，得到 %d", n)
	}
}
