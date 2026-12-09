package appproof

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// installKey 是一个已注册的安装公钥。
type installKey struct {
	InstallID string `json:"install_id"`
	PublicKey string `json:"public_key"` // base64(std) of the 32-byte Ed25519 key
	CreatedAt string `json:"created_at"`
}

// registryFile 是注册表的磁盘结构（按用户分组）。
type registryFile struct {
	Version int                     `json:"version"`
	Users   map[string][]installKey `json:"users"`
}

// InstallRegistry 是**安装公钥注册表**（绑 user_id + install_id，契约 §23.1）。
//
// 语义（TOFU：首次注册即绑定，见包注释的认账条目）：
//
//	(user_id, install_id) 未注册 ⇒ 登记提交的公钥；
//	已注册且公钥相同         ⇒ 通过（同一台机器的正常续签）；
//	已注册且公钥不同         ⇒ 拒绝（换机/重装必须换 install_id，不允许悄悄换钥匙）。
//
// 为什么"公钥不同就拒"而不是"重新绑定"：静默重绑等于把注册表降级成"最后一次
// 写入者获胜"——任何持 bearer 的调用方都能顶掉别人的安装，那这个绑定就不存在了。
//
// 有界：单用户最多 maxInstallKeysPerUser 条，超限**拒绝新 install_id**（不淘汰旧条目，
// 见常量注释）。落盘是原子写（临时文件 + rename），权限 0600。
type InstallRegistry struct {
	path string
	now  func() time.Time

	mu   sync.Mutex
	data registryFile
}

// LoadInstallRegistry 读取（或初始化）注册表。
func LoadInstallRegistry(dataDir string, now func() time.Time) (*InstallRegistry, error) {
	if now == nil {
		now = time.Now
	}
	r := &InstallRegistry{
		path: filepath.Join(dataDir, InstallRegistryFileName),
		now:  now,
		data: registryFile{Version: 1, Users: map[string][]installKey{}},
	}
	raw, err := os.ReadFile(r.path)
	if err != nil {
		if os.IsNotExist(err) {
			return r, nil // 首次启动：空表，落盘推迟到第一次注册
		}
		return nil, fmt.Errorf("appproof: 读取安装注册表 %s: %w", r.path, err)
	}
	var rf registryFile
	if err := json.Unmarshal(raw, &rf); err != nil {
		// 与密钥环同理：静默重建等于丢掉所有绑定（每个人都变成"未注册"，
		// 于是任何持 bearer 的调用方都能重新注册）⇒ 让启动失败。
		return nil, fmt.Errorf("appproof: 解析安装注册表 %s: %w", r.path, err)
	}
	if rf.Users == nil {
		rf.Users = map[string][]installKey{}
	}
	r.data = rf
	return r, nil
}

// Lookup 返回该 (user, install) 已注册的公钥（未注册返回 ok=false）。
func (r *InstallRegistry) Lookup(userID int64, installID string) (string, bool) {
	if r == nil {
		return "", false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, k := range r.data.Users[keyOf(userID)] {
		if k.InstallID == installID {
			return k.PublicKey, true
		}
	}
	return "", false
}

// Register 登记一把安装公钥；已存在且同值时幂等通过。
//
// 返回 ErrMismatch 表示"已注册但公钥不同"；用户条目已满时返回 ErrMismatch
// （对外都是"这份证明与注册信息不符"，不给攻击者区分"满了"与"换了钥匙"）。
func (r *InstallRegistry) Register(userID int64, installID, pubKeyB64 string) error {
	if r == nil {
		return fmt.Errorf("appproof: 安装注册表未装配")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	key := keyOf(userID)
	list := r.data.Users[key]
	for _, k := range list {
		if k.InstallID == installID {
			if k.PublicKey == pubKeyB64 {
				return nil // 幂等
			}
			return ErrMismatch
		}
	}
	if len(list) >= maxInstallKeysPerUser {
		return ErrMismatch
	}
	list = append(list, installKey{
		InstallID: installID,
		PublicKey: pubKeyB64,
		CreatedAt: r.now().UTC().Format(time.RFC3339),
	})
	r.data.Users[key] = list
	return r.persistLocked()
}

// Count 返回某用户已注册的安装数（诊断/用例用）。
func (r *InstallRegistry) Count(userID int64) int {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.data.Users[keyOf(userID)])
}

func (r *InstallRegistry) persistLocked() error {
	body, err := json.MarshalIndent(r.data, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(r.path), 0o700); err != nil {
		return err
	}
	return writeFileAtomic(r.path, body, keyFileMode)
}

func keyOf(userID int64) string {
	return fmt.Sprintf("%d", userID)
}

// ---------------------------------------------------------------------------
// 一次性 nonce / jti 去重（有界 LRU）
// ---------------------------------------------------------------------------

// ReplayGuard 是**有界**的一次性键表（nonce 与 jti 共用同一实现）。
//
// 契约（§23.1）：容量 10 万条、条目在 TTL 内一律视为"已用过"，超容量丢最旧的。
//
// 有界性的两个量**都必须有界**（审计 2026-09-23 R5-A-28：修前只有 seen 有界，
// order 在低于 capacity/TTL 的速率下无界）：
//
//	len(seen)  <= capacity         —— 表满时按 order 的 FIFO 丢最旧；
//	len(order) <= 2 * capacity     —— 过期前缀从 head 弹出，已弹出过半即压缩（见 compactLocked）。
//
// 为什么是"丢最旧"而不是"满了拒绝"：这是**防重放**而不是配额。丢最旧意味着
// 一个被驱逐的旧键理论上可再次使用（LRU 的固有代价），而它的窗口只有 TTL 之内；
// "满了拒绝"则会让正常流量在峰值时整批 401 —— 用一个可用性事故换一个极窄的
// 安全增益，不划算。TTL = proof TTL，超过 TTL 的 proof 本来就过不了 Exp 判定。
type ReplayGuard struct {
	ttl      time.Duration
	capacity int
	now      func() time.Time

	mu    sync.Mutex
	seen  map[string]int64 // key -> 过期 unix 秒
	order []replayEntry    // FIFO（插入序；过期时间随插入序单调不减）
	head  int              // order 的有效起点
}

// replayEntry 是 order 里的一条记录。带上过期时间有两个用途（AUDIT-2026-12-08 P1-6）：
//   - 从 head 弹出过期前缀时不必回查 seen；
//   - 同一键过期后被重新消费会留下旧条目，弹出/挤出时用 `seen[key] == exp` 判定
//     "这条是不是该键的当前世代"，旧条目只丢弃、不删 seen（否则会误删新世代 ⇒ TTL 内可重放）。
type replayEntry struct {
	key string
	exp int64
}

// NewReplayGuard 构造一个有界一次性键表。
func NewReplayGuard(capacity int, ttl time.Duration, now func() time.Time) *ReplayGuard {
	if capacity <= 0 {
		capacity = DefaultReplayCapacity
	}
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	if now == nil {
		now = time.Now
	}
	return &ReplayGuard{ttl: ttl, capacity: capacity, now: now, seen: map[string]int64{}}
}

// Consume 尝试消费一个一次性键：返回 true = 首次（放行），false = 已用过（重放）。
func (g *ReplayGuard) Consume(key string) bool {
	if g == nil || key == "" {
		// 未装配 / 空键：按"未被用过"处理。空键只可能来自本包内部（jti 恒非空），
		// 因此这不是一条安全分支。
		return true
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now().UTC().Unix()
	g.popExpiredLocked(now)
	if exp, ok := g.seen[key]; ok && exp > now {
		return false
	}
	exp := now + int64(g.ttl/time.Second)
	g.seen[key] = exp
	g.order = append(g.order, replayEntry{key: key, exp: exp})
	g.evictLocked(now)
	return true
}

// popHeadLocked 丢弃 head 处的一条记录；只有它仍是该键的当前世代时才删 seen。
// 返回值 = 是否真的删掉了一个在册键。
func (g *ReplayGuard) popHeadLocked() bool {
	e := g.order[g.head]
	g.order[g.head] = replayEntry{}
	g.head++
	if exp, ok := g.seen[e.key]; ok && exp == e.exp {
		delete(g.seen, e.key)
		return true
	}
	return false
}

// popExpiredLocked 从 head 弹出已过期的前缀（AUDIT-2026-12-08 P1-6）。
//
// 修前是"存量过 capacity/2 就在锁下 range 整个 seen"：TTL 内的条目一条也删不掉，
// 存量 5–10 万时每次 Consume 0.8–1.5ms，全服非幂等写请求被这把锁串行化。
// order 按插入序排列，而 exp = 插入时刻 + 固定 TTL，所以 exp 沿 order 单调不减：
// 过期条目必然集中在 head 一侧，遇到第一条未过期的就可以停。每条记录只被弹出一次
// ⇒ 均摊 O(1)。墙钟回拨会让单调性暂时失效，代价只是回拨窗口内的过期键晚一点
// 被弹出（仍受容量 FIFO 约束），不影响正确性。
func (g *ReplayGuard) popExpiredLocked(now int64) {
	for g.head < len(g.order) && g.order[g.head].exp <= now {
		g.popHeadLocked()
	}
	g.compactLocked()
}

// evictLocked 维护容量与内存上界。
//
// ⚠️ 不变量（审计 2026-09-23 R5-A-28，改这里之前先读）：
//
//	len(seen)  <= capacity            —— 表满时按 order 的 FIFO 丢最旧的在册键；
//	len(order) <= 2*capacity          —— 在**每次 Consume 返回前**恒成立（见 compactLocked）。
//
// R5-A-28 的原始缺陷是 order 在低速率档位下无界增长（head 永不前移、死键永不出列）。
// 现在过期条目每次 Consume 都从 head 弹出，死键不会再在前缀里堆积；
// compactLocked 负责把已弹出的前缀从切片里真正释放掉。
func (g *ReplayGuard) evictLocked(now int64) {
	for len(g.seen) > g.capacity && g.head < len(g.order) {
		g.popHeadLocked()
	}
	// 墙钟回拨时 exp 不单调，order 中段可能夹着已过期/旧世代的条目；
	// 总长度超过上界时按 seen 的世代筛一遍兜底（正常时钟下不会触发：
	// 弹出后每条剩余记录都是一个在册键的当前世代 ⇒ len(order)-head <= len(seen)）。
	if len(g.order)-g.head > 2*g.capacity {
		live := make([]replayEntry, 0, len(g.seen))
		for _, e := range g.order[g.head:] {
			if exp, ok := g.seen[e.key]; ok && exp == e.exp && exp > now {
				live = append(live, e)
			} else if ok && exp == e.exp {
				delete(g.seen, e.key)
			}
		}
		g.order = live
		g.head = 0
	}
	g.compactLocked()
}

// compactLocked 在已弹出前缀超过一半时把剩余记录搬到新切片：
// 每条记录至多被搬一次（搬完后要再弹出同样多的条数才会再触发）⇒ 均摊 O(1)，
// 同时保证 len(order) <= 2*(len(order)-head) <= 2*capacity（R5-A-28）。
func (g *ReplayGuard) compactLocked() {
	if g.head == 0 || g.head*2 < len(g.order) {
		return
	}
	rest := make([]replayEntry, len(g.order)-g.head)
	copy(rest, g.order[g.head:])
	g.order = rest
	g.head = 0
}

// Len 返回当前在册键数（用例与诊断用）。
func (g *ReplayGuard) Len() int {
	if g == nil {
		return 0
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.seen)
}

// OrderLen 返回 FIFO 切片 order 的**总长度**（用例与诊断用，与 Len 同形）。
//
// 为什么要单独看它（审计 2026-09-23 R5-A-28 的判据要求）：内存占用由 order 决定，
// 而不变量 `len(order) <= 2*capacity` 在**低速率**档位才可能被打破 —— 只看 Len()
// 会得到"一切正常"的假绿（seen 被清扫压在容量之下，order 却在天长地久地涨）。
// 诊断面必须两个量一起看：order_len 单调增长且 seen_len <= capacity = 本条缺陷。
func (g *ReplayGuard) OrderLen() int {
	if g == nil {
		return 0
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.order)
}
