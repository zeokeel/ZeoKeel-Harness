package appproof

import (
	"strconv"
	"testing"
	"time"
)

// BenchmarkReplayGuardConsumeAtStock 量化 AUDIT-2026-12-08 P1-6：在册（未过期）
// 存量 N 条时单次 Consume 的成本。修前存量过 capacity/2 后每次在锁下扫全表，
// 存量 10 万时约毫秒级；修后从 head 弹出过期条目，均摊 O(1)，与存量无关。
//
// 复跑：go test ./internal/wasmapp/appproof/ -run '^$' -bench ReplayGuardConsumeAtStock -benchtime 2000x
func BenchmarkReplayGuardConsumeAtStock(b *testing.B) {
	for _, stock := range []int{40_000, 60_000, 100_000} {
		b.Run(strconv.Itoa(stock), func(b *testing.B) {
			now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
			g := NewReplayGuard(DefaultReplayCapacity, DefaultTTL, func() time.Time { return now })
			for i := 0; i < stock; i++ {
				g.Consume("warm-" + strconv.Itoa(i))
			}
			keys := make([]string, b.N)
			for i := range keys {
				keys[i] = "k-" + strconv.Itoa(i)
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				g.Consume(keys[i])
			}
		})
	}
}
