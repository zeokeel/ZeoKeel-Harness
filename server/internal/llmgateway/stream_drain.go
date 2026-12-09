package llmgateway

import (
	"context"
	"time"
)

// ---------------------------------------------------------------------------
// 流式泵「客户端断开后继续 drain 上游」的共用状态（AUDIT-2026-12-08 P1-2 修复）
// ---------------------------------------------------------------------------
//
// 修复前 chat 与 Anthropic 两条泵各自维护 `clientGone bool` + `drainDeadline time.Time`，
// 有两个缺陷：
//
//  1. 断开后仍把 `c.Request.Context().Done()` 留在 select 里 —— 该 channel 已**永久
//     关闭**，每一轮 select 都立即就绪 ⇒ drain 期间变成忙等/自旋。实测被断开的一条
//     /v1/messages 流在剩余生成时间里烧掉约 0.9 个核（断开的流可持续到
//     streamDrainTimeout 才结束）；客户端断开是客户端单方面行为，任何登录用户都能
//     用并发流把它放大成整机 CPU 耗尽。
//  2. drain 截止只在循环顶部用 time.Now() 比较 —— 上游停顿（没有新行）时循环不转，
//     截止只能等下一个 idleTick 才被发现，触发时间不精确。
//
// 这里把两件事收到一处（两条泵共用同一实现）：
//   - gone 之后给 select 的 done channel 变成 **nil**（select 永久阻塞该分支）；
//   - 截止改由一次性 time.Timer 提供，作为 select 的一个 case 到点即醒。
//
// 行为不变：断开后仍继续 drain 到 message_delta / 真实 usage 或截止；账单与
// 已交付内容的语义完全不变（见 serveStream / serveAnthropicStream 的收尾结算）。

// streamDrainTimeout 是客户端断开后继续 drain 上游的最长时间(F4):
// 在拿到真实 usage chunk 与不过度占用上游资源之间折中。
// 与 streamIdleTimeout 同口径：测试可替换（缩短以验证 drain 截止的精确唤醒）。
var streamDrainTimeout = 2 * time.Minute

// clientDoneChannel 返回 drain 循环里「监听客户端断开」的 channel：客户端已断开
// （gone=true）后返回 nil，让 select 的这个分支永久阻塞。
//
// 为什么必须置 nil：ctx.Done() 关闭后是永久就绪的，继续留在 select 里等于每轮循环
// 都不阻塞 —— 上游继续发数据时两次行到达之间、上游停顿时整个窗口都在空转。
// 断开原因在首次标记时已经记录，drain 期间不需要再监听它。
func clientDoneChannel(ctx context.Context, gone bool) <-chan struct{} {
	if gone || ctx == nil {
		return nil
	}
	return ctx.Done()
}

// clientDrain 是一条流式泵的断开状态机（chat / Anthropic 两条泵共用）。
type clientDrain struct {
	ctx  context.Context
	gone bool
	// timer 只在**首次** mark 后非 nil：drain 截止的一次性计时器。
	timer *time.Timer
}

func newClientDrain(ctx context.Context) *clientDrain {
	return &clientDrain{ctx: ctx}
}

// mark 记录**首次**客户端断开并启动 drain 截止计时；重复调用是 no-op（原因不被
// 后到的信号覆盖）。返回是否首次断开 —— 调用方据此设置自己的 stopReason，保证
// "客户端断开"与"写响应失败"两个先到者之一留在日志里。
func (d *clientDrain) mark() bool {
	if d.gone {
		return false
	}
	d.gone = true
	d.timer = time.NewTimer(streamDrainTimeout)
	return true
}

// Done 给 select 用：断开后为 nil（见 clientDoneChannel）。
func (d *clientDrain) Done() <-chan struct{} { return clientDoneChannel(d.ctx, d.gone) }

// Deadline 给 select 用：未断开时为 nil（select 永久阻塞）；断开后为一次性计时器
// 的 fire channel，到点精确唤醒。
func (d *clientDrain) Deadline() <-chan time.Time {
	if d.timer == nil {
		return nil
	}
	return d.timer.C
}

// stop 释放计时器（泵退出时 defer 调用；已触发/未触发都安全）。
func (d *clientDrain) stop() {
	if d.timer != nil {
		d.timer.Stop()
	}
}

// streamPumpIterationProbe 是两条流式泵循环的**测试观察点**（生产恒为 nil，每次循环
// 的开销只是一次 nil 比较）。存在的意义：让「客户端断开后 drain 等待期间不再空转」
// 这条判据可以**确定性**地断言 —— 测试在 drain 窗口里数循环轮次：忙等实现每 100ms
// 会转上百万轮，阻塞实现增长为 0。不要用它承载任何生产逻辑。
var streamPumpIterationProbe func()
