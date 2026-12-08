package llmgateway

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverauth"
	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
	"github.com/zeokeel/zeokeel-harness/server/internal/util"
)

// ---------------------------------------------------------------------------
// Provider 余额查询(2026-09 用量中心 ① 总览-渠道余额卡, 设计
// docs/decisions/2026-09-02-usage-center-redesign.md):
// 用 provider 自身的 key 调上游余额 API。MVP 支持 DeepSeek 官方
// (GET /user/balance, 见 https://api-docs.deepseek.com/zh-cn/api/get-user-balance/);
// 其余协议返回 supported:false(前端置灰说明), 不做推断。
// 余额是上游账户状态:不落库;进程内只做短 TTL 缓存(F-6,见 balanceCache)。
// ---------------------------------------------------------------------------

// balanceHTTPClient 余额查询客户端(测试可替换:httptest 本地地址)。
var balanceHTTPClient = &http.Client{
	Timeout:   10 * time.Second,
	Transport: util.SafeOutboundTransport(),
	// P3-3(审计 2026-09-13):与报表 webhook 同口径 —— 拒绝重定向。
	// 此前跟随 302/307:管理员配置的"deepseek 系"上游(或其被劫持的响应)
	// 可让服务端带副作用地对内网地址发盲请求。ErrUseLastResponse 把 3xx
	// 原样交回调用方(不跟随),由调用方按非 200 处理。
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// balanceCacheTTL 是余额查询结果的进程内缓存时长(AUDIT-2026-12-08 F-6)。
// 用量总览每次改日期区间都会对每个上游查一次余额(外呼 N 次),而余额是分钟级变化的
// 账户状态;60s 内复用上一次成功结果,`?refresh=1` 绕过缓存(手动刷新)。
const balanceCacheTTL = 60 * time.Second

type balanceCacheEntry struct {
	available bool
	infos     []balanceInfo
	at        time.Time
}

// balanceCache 按 (provider id, base_url, 密钥密文) 分键:改了地址或换了 key 自然不命中。
// 只缓存成功结果(失败要能立刻重试)。条目数受 provider 数约束,过期条目在写入时顺手清掉。
var balanceCache = struct {
	mu sync.Mutex
	m  map[string]balanceCacheEntry
}{m: map[string]balanceCacheEntry{}}

func balanceCacheKey(p *serverstore.GatewayProvider) string {
	return strconv.FormatInt(p.ID, 10) + "\x00" + p.BaseURL + "\x00" + p.APIKeyEnc
}

func balanceCacheGet(key string, now time.Time) (balanceCacheEntry, bool) {
	balanceCache.mu.Lock()
	defer balanceCache.mu.Unlock()
	e, ok := balanceCache.m[key]
	if !ok || now.Sub(e.at) >= balanceCacheTTL {
		return balanceCacheEntry{}, false
	}
	return e, true
}

func balanceCachePut(key string, e balanceCacheEntry) {
	balanceCache.mu.Lock()
	defer balanceCache.mu.Unlock()
	for k, v := range balanceCache.m {
		if e.at.Sub(v.at) >= balanceCacheTTL {
			delete(balanceCache.m, k)
		}
	}
	balanceCache.m[key] = e
}

// maxBalanceBody 上限余额响应体(P3:上游异常/被投毒时不得无限读进内存)。
const maxBalanceBody = 1 << 20

// balanceSupports 是否支持余额查询(DeepSeek 官方协议)。
func balanceSupports(baseURL, name string) bool {
	u := strings.ToLower(baseURL)
	n := strings.ToLower(name)
	return strings.Contains(u, "deepseek") || strings.Contains(n, "deepseek")
}

// balanceInfo 余额快照(与 DeepSeek /user/balance 的 balance_infos 对齐)。
type balanceInfo struct {
	Currency        string `json:"currency"` // CNY | USD
	TotalBalance    string `json:"total_balance"`
	GrantedBalance  string `json:"granted_balance"`
	ToppedUpBalance string `json:"topped_up_balance"`
}

// fetchDeepSeekBalance 调 DeepSeek /user/balance(空安全:is_available 不强制)。
func fetchDeepSeekBalance(baseURL, apiKey string) (bool, []balanceInfo, error) {
	base := strings.TrimRight(baseURL, "/")
	req, err := http.NewRequest(http.MethodGet, base+"/user/balance", nil)
	if err != nil {
		return false, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	resp, err := balanceHTTPClient.Do(req)
	if err != nil {
		return false, nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false, nil, fmt.Errorf("upstream status %d", resp.StatusCode)
	}
	var body struct {
		IsAvailable  bool          `json:"is_available"`
		BalanceInfos []balanceInfo `json:"balance_infos"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxBalanceBody)).Decode(&body); err != nil {
		return false, nil, err
	}
	return body.IsAvailable, body.BalanceInfos, nil
}

// providerBalance GET /api/server/admin/providers/:id/balance
// 返回 {supported, is_available, infos:[{currency,total_balance,granted_balance,
// topped_up_balance}], fetched_at, error?}; provider 不存在 → 404。
func providerBalance(c *gin.Context, db *sql.DB) {
	id64, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		serverauth.WriteError(c, http.StatusBadRequest, "VALIDATION", "provider id 必须是数字")
		return
	}
	p, err := serverstore.GetGatewayProvider(db, id64)
	if err != nil {
		if err == serverstore.ErrNotFound {
			serverauth.WriteError(c, http.StatusNotFound, "NOT_FOUND", "provider 不存在")
			return
		}
		serverauth.WriteError(c, http.StatusInternalServerError, "INTERNAL", "查询失败")
		return
	}
	key, err := DecryptSecret(p.APIKeyEnc)
	if err != nil {
		serverauth.WriteError(c, http.StatusInternalServerError, "INTERNAL", "上游密钥解密失败")
		return
	}
	if !balanceSupports(p.BaseURL, p.Name) {
		c.JSON(http.StatusOK, gin.H{
			"supported":  false,
			"fetched_at": time.Now().Format(time.RFC3339),
		})
		return
	}
	cacheKey := balanceCacheKey(p)
	now := time.Now()
	if c.Query("refresh") != "1" {
		if e, ok := balanceCacheGet(cacheKey, now); ok {
			c.JSON(http.StatusOK, gin.H{
				"supported":    true,
				"is_available": e.available,
				"infos":        e.infos,
				"fetched_at":   e.at.Format(time.RFC3339),
				"cached":       true,
			})
			return
		}
	}
	available, infos, err := fetchDeepSeekBalance(p.BaseURL, key)
	if err != nil {
		// 上游失败:supported=true 但给出错误(前端展示"查询失败, 可重试")
		c.JSON(http.StatusOK, gin.H{
			"supported":    true,
			"is_available": false,
			"infos":        []balanceInfo{},
			"error":        err.Error(),
			"fetched_at":   time.Now().Format(time.RFC3339),
		})
		return
	}
	balanceCachePut(cacheKey, balanceCacheEntry{available: available, infos: infos, at: now})
	c.JSON(http.StatusOK, gin.H{
		"supported":    true,
		"is_available": available,
		"infos":        infos,
		"fetched_at":   now.Format(time.RFC3339),
	})
}
