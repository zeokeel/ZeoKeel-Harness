package serverstore

import (
	"database/sql"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// 计量写入热路径的两份进程内记忆（AUDIT-2026-12-08 S-2 / S-4）。
//
// 两者都只是**省往返的提示**，不是事实源：缺失/被淘汰/被失效时一律回落到
// 修前的完整路径（按 id 全分区定位 / 完整分区目录探测），所以多实例部署、进程重启、
// 缓存满淘汰都只影响性能，不影响正确性。键都带 *sql.DB（与 ttlCache 同口径：
// 测试每个用例独立临时库，usage id 与分区形态在库之间互不相干）。
// ---------------------------------------------------------------------------

// usageRowKeyCap 是"行 id → created_at"记忆的容量上限。一条流式请求从插入 pending
// 行到最后一次回填通常在分钟级以内；按 2000 并发、每请求一行估算，65536 足以覆盖
// 在飞窗口，超出时按插入顺序淘汰最旧的（被淘汰的行回落 `WHERE id = ?`）。
const usageRowKeyCap = 1 << 16

type usageRowKey struct {
	db *sql.DB
	id int64
}

// usageRowKeyCache 记住本进程插入的 usage 行的分区键（S-2）。
//
// 为什么需要：usage 是 `PARTITION BY RANGE(created_at)`，主键是 (id, created_at)；
// 后续按 id 的 UPDATE/DELETE 只写 `WHERE id = ?` 时规划器无法裁剪，每条语句都要
// 打开并锁住全部月分区（保留期 N 月 × 每分区若干索引，审计实测约 56 个关系），
// 超过每个后端 16 个 fast-path 锁槽后落到共享 LockManager，高并发下成为争用点。
// 带上 `AND created_at = ?` 后只触达一个分区。
//
// 不改导出签名：网关拿到的仍是 int64 行 id（调用方在别的泳道），分区键在这里
// 由插入点（RETURNING id, created_at）登记、由按 id 的语句查回。
type usageRowKeyCache struct {
	mu    sync.Mutex
	m     map[usageRowKey]time.Time
	ring  []usageRowKey
	next  int
	limit int
}

var usageRowKeys = &usageRowKeyCache{m: map[usageRowKey]time.Time{}, limit: usageRowKeyCap}

func (c *usageRowKeyCache) remember(db *sql.DB, id int64, createdAt time.Time) {
	if id <= 0 || createdAt.IsZero() {
		return
	}
	k := usageRowKey{db: db, id: id}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.m[k]; ok {
		c.m[k] = createdAt
		return
	}
	if len(c.ring) < c.limit {
		c.ring = append(c.ring, k)
	} else {
		delete(c.m, c.ring[c.next])
		c.ring[c.next] = k
		c.next = (c.next + 1) % c.limit
	}
	c.m[k] = createdAt
}

func (c *usageRowKeyCache) lookup(db *sql.DB, id int64) (time.Time, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	t, ok := c.m[usageRowKey{db: db, id: id}]
	return t, ok
}

// forget 只删映射；环里的槽位留到被覆盖时再复用（删一个已不在 map 里的键是 no-op）。
func (c *usageRowKeyCache) forget(db *sql.DB, id int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.m, usageRowKey{db: db, id: id})
}

// usageRowWhere 返回"按 id 定位一行 usage"的 WHERE 子句与参数：分区键已知时带上
// `created_at = ?`（单分区），未知时回落修前的 `id = ?`（语义相同，只是不裁剪）。
// created_at 是插入时 PG 回传的值（微秒精度、原样），等值比较不会因精度漂移落空。
// keyed 报告是否带了分区键（调用方据此决定落空时要不要回落重试）。
func usageRowWhere(db *sql.DB, id int64) (where string, args []any, keyed bool) {
	if t, ok := usageRowKeys.lookup(db, id); ok {
		return " WHERE id = ? AND created_at = ?", []any{id, t}, true
	}
	return " WHERE id = ?", []any{id}, false
}

// usageRowByIDOnly 是 usageRowWhere 的回落形态（不带分区键）。
func usageRowByIDOnly(id int64) (string, []any) { return " WHERE id = ?", []any{id} }

// execUsageRowByID 执行一条"按 id 定位一行 usage"的写语句（prefix + WHERE）：
// 先带分区键；带了键却一行没命中时（记忆与库里的 created_at 不一致——只可能是
// 库外改写了 created_at），丢掉这条记忆并按 id 重做一次。于是记忆只影响性能，
// 永远不会让一次回填/删除静默落空。
func execUsageRowByID(tx *sql.Tx, scope *sql.DB, id int64, prefix string, args ...any) error {
	where, wargs, keyed := usageRowWhere(scope, id)
	res, err := tx.Exec(prefix+where, append(append([]any{}, args...), wargs...)...)
	if err != nil || !keyed {
		return err
	}
	if n, rerr := res.RowsAffected(); rerr == nil && n > 0 {
		return nil
	}
	usageRowKeys.forget(scope, id)
	where, wargs = usageRowByIDOnly(id)
	_, err = tx.Exec(prefix+where, append(append([]any{}, args...), wargs...)...)
	return err
}

// usagePartitionReady 记住"本进程已确认某月 usage 分区就绪"（S-4）。
//
// 修前每一次计量写入都跑一遍完整的分区目录探测（probe + 祖先边界 + 覆盖扫描，
// 约 6 次往返）。分区一旦就绪，同月后续写入的探测结果恒为"就绪"；会让它失效的
// 只有两类事件，两处都显式失效：
//   - 插入报 23514（`no partition of relation … found for row`）/ 42P01（关系不存在）
//     ⇒ 失效该月并重走完整 ensure 后重试一次（recordUsageKindAtCached）；
//   - 保留期清理（CleanupUsageRetention）会 DETACH/DROP 分区 ⇒ 每轮结束整库失效。
//
// 管理员在库外手工 DETACH/DROP 当月分区属于第一类：下一次插入撞 23514 后自愈。
type usagePartitionReadyCache struct {
	mu sync.Mutex
	m  map[usagePartitionMonthKey]struct{}
}

type usagePartitionMonthKey struct {
	db    *sql.DB
	month string
}

var usagePartitionsReady = &usagePartitionReadyCache{m: map[usagePartitionMonthKey]struct{}{}}

func (c *usagePartitionReadyCache) has(db *sql.DB, month time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.m[usagePartitionMonthKey{db: db, month: monthKey(BeijingMonth(month))}]
	return ok
}

func (c *usagePartitionReadyCache) mark(db *sql.DB, month time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m[usagePartitionMonthKey{db: db, month: monthKey(BeijingMonth(month))}] = struct{}{}
}

func (c *usagePartitionReadyCache) forgetMonth(db *sql.DB, month time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.m, usagePartitionMonthKey{db: db, month: monthKey(BeijingMonth(month))})
}

func (c *usagePartitionReadyCache) forgetDB(db *sql.DB) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k := range c.m {
		if k.db == db {
			delete(c.m, k)
		}
	}
}

// ensureUsagePartitionCached 是计量写入热路径的分区就绪入口：已确认就绪的月份
// 零往返，否则走完整的 ensureUsagePartition 并在成功后登记。
func ensureUsagePartitionCached(db *sql.DB, now time.Time) error {
	if usagePartitionsReady.has(db, now) {
		return nil
	}
	if err := ensureUsagePartition(db, now); err != nil {
		return err
	}
	usagePartitionsReady.mark(db, now)
	return nil
}

// isUsagePartitionGoneErr 报告插入失败是否意味着"分区就绪"这条记忆已过期。
func isUsagePartitionGoneErr(err error) bool {
	return pgErrorCodeIs(err, pgSQLStateDefaultPartitionViolated) || pgErrorCodeIs(err, pgSQLStateUndefinedTable)
}
