package llmgateway

import (
	"database/sql"
	"time"
)

// streamUsageSettleInterval 是流内回填结算的最小间隔（S-8）。
const streamUsageSettleInterval = time.Second

// streamUsageSettler 是流式泵的**回填结算节流器**（AUDIT-2026-12-08 S-8，chat 与
// Anthropic 两条泵共用）。
//
// 修复前每条 usage 行都在泵循环里同步结算一次（约 8 次往返，含 FOR UPDATE + users
// 行锁），值没变也照样结算 —— 上游每 chunk 报累计 usage 时就是每 token 一次写事务。
// 现在：
//   - 上报值在内存里按侧取最大值合并（上游分段/累积上报，更小的值或显式 0 不得抹掉
//     已上报的用量 —— 与修复前 chat 泵的语义一致；Anthropic 泵此前是"非零覆盖"，
//     累积语义下两者等价，取最大值只会更保守）；
//   - 值没变不结算；
//   - 第一次出现可结算的值**立即**结算（输入侧计量尽早落地，余额/计量失败尽早中断
//     泵送，与修复前的首条 usage 行时机一致），之后至多每 streamUsageSettleInterval 一次；
//   - 流结束（EOF / 空闲超时 / 单行过大 / 客户端断开后的 drain 结束）时由调用方
//     flush，把最后一次未落地的值结算掉 —— 结算本身按 usage_id 做差额收敛（幂等），
//     少结算的中间值不会少收钱，只会少写几次事务。
type streamUsageSettler struct {
	db      *sql.DB
	usageID int64
	// settle 是结算实现（测试可替换计数）；缺省 updateUsageTokensSettledWithSearch。
	settle func(db *sql.DB, id, pt, ct, cache, search int64, estimated bool) error

	pt, ct, cache, search     int64 // 内存里 max 合并后的上报值
	spt, sct, scache, ssearch int64 // 最近一次成功结算进库的值
	settledOnce               bool
	lastAt                    time.Time
}

func newStreamUsageSettler(db *sql.DB, usageID int64) *streamUsageSettler {
	return &streamUsageSettler{db: db, usageID: usageID, settle: updateUsageTokensSettledWithSearch}
}

// observe 合并一条 usage 行的上报值（按侧取最大值）。
func (s *streamUsageSettler) observe(pt, ct, cache int64) {
	s.pt = max(s.pt, pt)
	s.ct = max(s.ct, ct)
	s.cache = max(s.cache, cache)
}

// observeSearch 合并 web_search 成功次数（0085，单调不减）。
func (s *streamUsageSettler) observeSearch(n int64) { s.search = max(s.search, n) }

// dirty = 内存里有尚未落库的上报值。全 0 不算（与修复前"收到 usage 行才结算"一致：
// 全 0 的 pending 行由收尾兜底决定估算或删除）。
func (s *streamUsageSettler) dirty() bool {
	if s.usageID <= 0 || (s.pt == 0 && s.ct == 0 && s.cache == 0 && s.search == 0) {
		return false
	}
	return s.pt != s.spt || s.ct != s.sct || s.cache != s.scache || s.search != s.ssearch
}

// maybeSettle 在 dirty 且到了节流点时结算（首次立即）。返回的 error 调用方必须
// fail-closed（abortSettlementFailureStream + 终止泵送）。
func (s *streamUsageSettler) maybeSettle(now time.Time) error {
	if !s.dirty() || (s.settledOnce && now.Sub(s.lastAt) < streamUsageSettleInterval) {
		return nil
	}
	return s.flush(now)
}

// flush 无视节流结算一次未落地的值（流结束时调用）。
func (s *streamUsageSettler) flush(now time.Time) error {
	if !s.dirty() {
		return nil
	}
	if err := s.settle(s.db, s.usageID, s.pt, s.ct, s.cache, s.search, false); err != nil {
		return err
	}
	s.spt, s.sct, s.scache, s.ssearch = s.pt, s.ct, s.cache, s.search
	s.settledOnce = true
	s.lastAt = now
	return nil
}
