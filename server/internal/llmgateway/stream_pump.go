package llmgateway

import (
	"bufio"
	"io"
	"time"
)

// streamLine 是常驻读 goroutine 交出的一行（或终止错误）。
type streamLine struct {
	line string
	err  error
}

// streamLineReader 是流式泵的**常驻**读行 goroutine（chat 与 Anthropic 两条泵共用）。
//
// AUDIT-2026-12-08 S-5：Anthropic 泵此前每读一行都新建 goroutine + channel + timer
// （readLineWithIdle），长流高并发下是百万级的分配；chat 泵早已改成单 goroutine 常驻
// 读行，这里把它抽成两条泵共用的唯一实现。空闲超时由泵自己的 ticker 判定。
type streamLineReader struct {
	lines chan streamLine
	gone  chan struct{}
	stop  chan struct{}
	body  io.Closer
}

// startStreamLineReader 启动读行 goroutine。body 是 br 的底层响应体：shutdown 时先关它，
// 解除阻塞中的读（S-16）。
func startStreamLineReader(br *bufio.Reader, body io.Closer) *streamLineReader {
	r := &streamLineReader{
		lines: make(chan streamLine, 64),
		gone:  make(chan struct{}),
		stop:  make(chan struct{}),
		body:  body,
	}
	go func() {
		defer close(r.gone)
		for {
			l, e := readLineBounded(br, maxStreamLineBytes)
			select {
			case r.lines <- streamLine{l, e}:
			case <-r.stop:
				return
			}
			if e != nil {
				return
			}
		}
	}()
	return r
}

// shutdown 停止读 goroutine 并等它退出。
//
// AUDIT-2026-12-08 S-16：先关响应体再等。此前 chat 泵在 drain 截止时直接 break，
// 读 goroutine 还阻塞在 Body.Read 上（Body 要到函数 defer 才关），于是每次都白等
// 满 1s 的兜底超时才进入结算。关闭 Body 会让阻塞的读立即返回错误。
// 二次关闭 resp.Body 是安全的（net/http 的 body Close 幂等），调用方的 defer 照旧保留。
func (r *streamLineReader) shutdown() {
	close(r.stop)
	if r.body != nil {
		r.body.Close()
	}
	select {
	case <-r.gone:
	case <-time.After(time.Second):
	}
}

// streamIdleTick 是泵检查空闲超时的节拍：缺省 1s；idle 窗口被调小（测试）时随之缩短，
// 让空闲判定的误差不超过窗口的一半。
func streamIdleTick() time.Duration {
	tick := time.Second
	if half := streamIdleTimeout / 2; half < tick {
		tick = half
	}
	if tick < 5*time.Millisecond {
		tick = 5 * time.Millisecond
	}
	return tick
}
