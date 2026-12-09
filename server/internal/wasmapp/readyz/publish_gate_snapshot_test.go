package readyz

// 本文件是 **W-10 回归**（AUDIT-2026-12-08 W-10 / 修复 c18ac07a08）的包内判据。
//
// 缺陷形态（PR#45 审计 L4-P1，现场由 cmd/server TestSelfLockPeriodicReclaimHeals 打红）：
// W-10 让 `AllowPublish` 读带 TTL（limits.ReadyzSnapshotTTL = 5 s）的缓存快照以省掉
// "编译缓存目录全量 walk + statfs + db.Ping"。但快照里同时缓存了**判定**（阻塞理由），
// 而闸门之外的自愈（周期回收 startWasmCompileReclaimLoop、运维清盘）不会失效它
// ⇒ 自锁被治愈后闸门仍按旧读数 503，最多一个 TTL。
//
// 修复语义（唯一允许的取舍）：**缓存只省"放行"路径**——
//   - 快照里没有阻塞项 ⇒ 命中缓存（不重采），发布闸门的开销确实被省掉；
//   - 快照里有阻塞项 ⇒ 作废并按**此刻**重采（阻塞判定不进缓存）；
//   - 因此"外部治愈 ⇒ 下一次判定立即放行"不依赖 TTL，也不依赖同步回收钩子。
//
// 反向的残留（已知取舍，不在本判据范围内）：缓存里是**放行**快照时，一个**新出现**的
// 阻塞项最多晚一个 TTL 才被看见（W-10 注释已如实登记）。本文件的测试用**冻结时钟**
// 来把两个方向分开：冻结后唯一能改变结论的路径就是"按此刻重采"，TTL 永不生效。
//
// 变异验证（实跑，见提交信息）：把 publishSnapshot 里"带阻塞项就作废重采"的 6 行删掉
// （即 c18ac07a08^ 的形态）⇒ 本文件三条用例全红；cmd/server TestSelfLock* 也红。
// 反过来把缓存整个去掉（AllowPublish 改回 c.Snapshot()）⇒ 第三条用例红
// （放行路径不再省开销）。

import (
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/limits"
)

// gateCompilerProbe 是可变的编译子系统水位来源，并记录**真实采集次数**。
//
// 为什么不用 fakeCache：本文件判的是"快照命不命中"，需要区分 snapshotCached 的
// 缓存命中与真活；fakeCache 只记回收钩子调用次数（见 publish_selfheal_test.go）。
type gateCompilerProbe struct {
	mu    sync.Mutex
	depth int
	bytes int64
	max   int64
	calls int
}

func (p *gateCompilerProbe) snapshot() CompilerStatsSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls++
	return CompilerStatsSnapshot{QueueDepth: p.depth, CacheBytes: p.bytes, CacheMaxBytes: p.max}
}

func (p *gateCompilerProbe) setDepth(n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.depth = n
}

func (p *gateCompilerProbe) setCacheBytes(n int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.bytes = n
}

func (p *gateCompilerProbe) callCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.calls
}

// setBytes 从**闸门之外**改变缓存水位（模拟周期回收/运维清盘：闸门没有参与这次回收）。
func (f *fakeCache) setBytes(n int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bytes = n
}

// TestAllowPublishSnapshotRefreshesAfterBlockingReasonClears 是 W-10 回归的核心判据：
// 缓存里是"编译队列已满"（阻塞项），队列排空后**下一次** AllowPublish 必须放行。
//
// 为什么用队列满：它没有任何同步自愈路径（登记表 Heal=HealSelfDraining，唯一解除者是
// worker 消费），所以"放行"只可能来自按此刻重采 —— 正是被测的那 6 行。
// 为什么冻结时钟：TTL 到期也会重采；不冻结就无法区分"修复生效"与"等了 5 秒"。
func TestAllowPublishSnapshotRefreshesAfterBlockingReasonClears(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	probe := &gateCompilerProbe{depth: limits.CompileQueueDepth}
	o := fixedOpts(MinDiskFreeBytes*4, nil)
	o.Now = func() time.Time { return now } // 冻结：TTL 永不生效
	o.Compiler = probe.snapshot
	c := New(o)

	err := c.AllowPublish()
	if err == nil {
		t.Fatal("前置：编译队列满必须拒绝发布")
	}
	if reasons := strings.Join(reasonsOf(t, err), " "); !strings.Contains(reasons, reasonQueueFull) {
		t.Fatalf("前置：拒绝理由必须点名 %q，得到 %v", reasonQueueFull, reasonsOf(t, err))
	}

	probe.setDepth(0) // worker 消费完：外部条件恢复（不做任何闸门侧动作）

	if err := c.AllowPublish(); err != nil {
		t.Fatalf("阻塞理由已被外部解除，下一次判定必须按此刻重采并放行（不得等 TTL）：%v", err)
	}
	// 连续判定同样放行（不是一次性侥幸）：此时快照无阻塞项 ⇒ 重新进入缓存路径。
	if err := c.AllowPublish(); err != nil {
		t.Fatalf("恢复后连续判定必须持续放行：%v", err)
	}
	if got := probe.callCount(); got < 2 {
		t.Fatalf("放行前必须发生过重采：采集次数 = %d", got)
	}
}

// TestAllowPublishSnapshotRefreshesAfterExternalCacheHeal 是同一缺陷在**最贴近现场**的
// 形态：编译缓存超上限被周期性回收（P0-a）治愈，而闸门自己**没有**接同步回收钩子。
//
// 与 TestAllowPublishSelfLocksWithoutReclaim（旧形态复现）的区别：那条判的是"没人回收
// 就永远 503"，本条的"外部有人回收了"——旧快照必须让位，否则就是 PR#45 审计抓到的形态。
func TestAllowPublishSnapshotRefreshesAfterExternalCacheHeal(t *testing.T) {
	f := newFakeCache(int64(limits.CompileCacheMaxBytes)+1, int64(limits.CompileCacheMaxBytes))
	o := overLimitOpts(t, f) // ReclaimCompileCache 保持 nil：闸门无法自愈，只能靠外部
	now := time.Unix(1_700_000_000, 0)
	o.Now = func() time.Time { return now } // 冻结：不能靠 TTL 过期
	c := New(o)

	err := c.AllowPublish()
	if err == nil {
		t.Fatal("前置：缓存超限必须拒绝发布")
	}
	if reasons := strings.Join(reasonsOf(t, err), " "); !strings.Contains(reasons, reasonCompileCacheOver) {
		t.Fatalf("前置：拒绝理由必须点名 %q，得到 %v", reasonCompileCacheOver, reasonsOf(t, err))
	}

	f.setBytes(500) // 周期回收 / 运维清盘把水位收进阈值（闸门未参与）

	if err := c.AllowPublish(); err != nil {
		t.Fatalf("外部把缓存收进阈值后，下一次判定必须放行（旧快照不得继续否决）：%v", err)
	}
}

// TestAllowPublishSnapshotOnlyServesPassingSnapshot 钉住修复的**边界**，防止两种过修：
//   - 把缓存整个去掉（否决 W-10 本身）⇒ 第一段红；
//   - 把"阻塞判定"也缓存进快照（就是被修的缺陷）⇒ 第三段的"恢复后立即放行"红。
//
// 判据：放行路径在 TTL 窗口内多次判定只采集一次；进入阻塞态后每次判定都重采
// （阻塞来自**此刻**而不是缓存），且阻塞被外部解除后下一次立即放行。
func TestAllowPublishSnapshotOnlyServesPassingSnapshot(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	probe := &gateCompilerProbe{} // 健康水位
	o := fixedOpts(MinDiskFreeBytes*4, nil)
	o.Now = func() time.Time { return now }
	o.Compiler = probe.snapshot
	c := New(o)

	// ① 放行路径：TTL 窗口内 5 次判定只做一次真活（缓存仍在省开销）。
	for i := 0; i < 5; i++ {
		if err := c.AllowPublish(); err != nil {
			t.Fatalf("第 %d 次判定应放行: %v", i+1, err)
		}
	}
	if got := probe.callCount(); got != 1 {
		t.Fatalf("放行路径必须走缓存：TTL 内 5 次判定做了 %d 次真活，want 1", got)
	}

	// ② 越过 TTL 进入阻塞态：第一次重采看到队列满（新出现的阻塞项最多晚一个 TTL，
	//    这是 W-10 已登记的取舍），此后不得把它缓存成"结论"。
	probe.setDepth(limits.CompileQueueDepth)
	now = now.Add(limits.ReadyzSnapshotTTL + time.Second)
	if err := c.AllowPublish(); err == nil {
		t.Fatal("队列满时必须拒绝发布")
	}
	atBlocked := probe.callCount()
	if err := c.AllowPublish(); err == nil {
		t.Fatal("阻塞态第二次判定仍必须拒绝")
	}
	if got := probe.callCount(); got <= atBlocked {
		t.Fatalf("阻塞判定不得来自缓存快照：第二次阻塞判定的采集次数没有增长（%d）", got)
	}

	// ③ 外部解除 ⇒ 下一次立即放行（不依赖 TTL：时钟已再次冻结）。
	probe.setDepth(0)
	before := probe.callCount()
	if err := c.AllowPublish(); err != nil {
		t.Fatalf("阻塞解除后下一次判定必须立即放行：%v", err)
	}
	if got := probe.callCount(); got <= before {
		t.Fatalf("放行必须来自此刻重采：采集次数没有增长（%d）", got)
	}
}
