package llmgateway

import (
	"database/sql"
	"fmt"
	"log"
	"net/url"
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// ---------------------------------------------------------------------------
// 上游 URL 拼接的唯一实现（AUDIT-2026-12-08 M-1 / M-4）
// ---------------------------------------------------------------------------
//
// base_url 的口径：**OpenAI 侧 base 是 `/chat/completions` 之前的 OpenAI 根地址**。
//   - 只有域名、没有路径（`https://api.example.com`、`…/`）⇒ 补 `/v1`（OpenAI 官方布局）；
//   - 带路径 ⇒ **原样**拼接端点（`/v1`、`/api/v3`、`/api/paas/v4`、`/v1beta/openai` 都按填的来）。
//
// 同步模型（/models）、chat、embeddings、completions、responses 全部经 openAIEndpointURL；
// files 经 filesURL（同一份 base 解析，只是官方 Files 路径不带 /v1，见其注释）。
//
// 修复前同步是 `base + "/models"`（原样），转发是"不以 /v1 结尾就硬塞 /v1"：版本段不是
// `/v1` 的上游能同步、能下发，但每次对话都打到 `…/api/v3/v1/chat/completions` ⇒ 404。
//
// 存量兼容（有意的行为变化，必须写清）：**带路径、但依赖旧的自动补 `/v1`** 的 base
// （例如反代挂在 `https://proxy.example.com/openai`、真实地址是 `/openai/v1/chat/completions`）
// 现在会打到 `/openai/chat/completions`。这类配置无法从字面上与 `/v1beta/openai` 这种
// 合法根地址区分，所以不静默改库：启动时扫描一遍、保存时再判一次，命中就打一条可检索的
// 日志（legacyOpenAIBaseNotice），保存接口同时把提示放进响应体，由管理员把 `/v1` 写进 base_url。

// splitBaseURL 解析 base_url，返回去掉结尾斜杠的**已转义**路径。解析不出 scheme/host 时 ok=false。
func splitBaseURL(base string) (u *url.URL, path string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(base))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, "", false
	}
	return u, strings.TrimRight(u.EscapedPath(), "/"), true
}

// withPath 用已转义的 path 重组地址；keepQuery 时 base 的查询串留在末尾。
// 手工拼接而不是改 u.Path：调用方的后缀可能已经转义过（files 的 file_id）或自带查询串。
func withPath(u *url.URL, path string, keepQuery bool) string {
	s := u.Scheme + "://"
	if u.User != nil {
		s += u.User.String() + "@"
	}
	s += u.Host + path
	if keepQuery && u.RawQuery != "" {
		s += "?" + u.RawQuery
	}
	return s
}

// openAIEndpointURL 把 OpenAI 侧 base_url 与端点（/chat/completions 等）拼成上游地址。
func openAIEndpointURL(base, endpoint string) string {
	u, path, ok := splitBaseURL(base)
	if !ok {
		// 保存时 validateUpstreamBaseURL 已拒绝这类值；这里只做不 panic 的兜底。
		return strings.TrimRight(strings.TrimSpace(base), "/") + endpoint
	}
	if path == "" {
		path = "/v1"
	}
	return withPath(u, path+endpoint, true)
}

// anthropicEndpointURL 把 Anthropic 侧基址与端点（/messages）拼成上游地址。
//
// Anthropic 侧沿用 Anthropic SDK 的 base 约定（base 不含版本段，SDK 自己拼 `/v1/messages`），
// 所以不走 OpenAI 的"带路径原样拼"：基址不以 `/v1` 结尾就补 `/v1`
// （`…/anthropic` 与 `…/anthropic/v1` 都落到 `…/anthropic/v1/messages`）。
func anthropicEndpointURL(base, endpoint string) string {
	u, path, ok := splitBaseURL(base)
	if !ok {
		return strings.TrimRight(strings.TrimSpace(base), "/") + endpoint
	}
	if !strings.HasSuffix(path, "/v1") {
		path += "/v1"
	}
	return withPath(u, path+endpoint, true)
}

// anthropicBaseURL 推导 Anthropic 兼容端点基址:
//   - both(0044):provider 的 BaseURL 是 OpenAI 端点(如 https://api.example.com),
//     Anthropic 端点 = {OpenAI 根去掉结尾 /v1}/anthropic/v1(DeepSeek 官方布局);
//     M-4(AUDIT-2026-12-08):以 /v1 结尾的 OpenAI base 曾拼出 …/v1/anthropic/v1 ⇒ 404,
//     先去掉 /v1 再拼。若 BaseURL 已含 /anthropic(显式填了 Anthropic 端点),尊重原样。
//   - anthropic(0043):BaseURL 即管理员填写的 Anthropic 端点,原样返回
//     (不推导——单 anthropic 协议的上游 base_url 就应是实际端点)。
func anthropicBaseURL(base, protocol string) string {
	base = strings.TrimSuffix(strings.TrimSpace(base), "/")
	if protocol != "both" {
		return base
	}
	if strings.Contains(base, "/anthropic") {
		return base
	}
	return strings.TrimSuffix(base, "/v1") + "/anthropic/v1"
}

// filesURL 拼接官方 Files 路径。
//
// **不插 `/v1`**：官方文档四个 Files 端点（api/create-file、list-files、
// retrieve-file、delete-file）给的路径都是 `<base>/files`（base 为官方域名），
// 官方客户端（llm-deepseek/common/files-api.ts 的 `this.path = '/files'`）同样如此。
// 而 base 里显式带 `/v1` 的配置（历史上为迁就 OpenAI SDK 的 chat 习惯而写）也要归一到
// 同一个真实路径 —— 否则一旦上游只认 `/files`，上传会 404 并静默回落 base64。
// 与 openAIEndpointURL 共用 base 解析（M-1）：除"不补/去掉结尾 /v1"外，带路径的 base
// 同样原样拼接。
func filesURL(base, suffix string) string {
	u, path, ok := splitBaseURL(base)
	if !ok {
		b := strings.TrimSuffix(strings.TrimSpace(base), "/")
		return strings.TrimSuffix(b, "/v1") + "/files" + suffix
	}
	// 后缀自带查询串（列表透传），base 的查询串不再拼接（两段查询串无法合法合并）。
	return withPath(u, strings.TrimSuffix(path, "/v1")+"/files"+suffix, false)
}

// versionSegment 匹配"像版本段"的路径末段（v1、v3、v1beta、v2alpha1…）。
var versionSegment = regexp.MustCompile(`^v[0-9]+[a-z0-9]*$`)

// legacyOpenAIBaseNotice 判定一个 OpenAI 侧 base 是否**可能依赖旧的自动补 /v1**：
// 带路径、且最后一段不是版本段。命中返回给管理员看的提示（非空），否则返回 ""。
// 只是提示：`/v1beta/openai` 这种合法根地址也会命中，宁可多提示一次也不静默改库。
func legacyOpenAIBaseNotice(base, protocol string) string {
	if protocol != "openai" && protocol != "both" {
		return ""
	}
	u, path, ok := splitBaseURL(base)
	if !ok || path == "" {
		return ""
	}
	last := path[strings.LastIndex(path, "/")+1:]
	if versionSegment.MatchString(last) {
		return ""
	}
	// 提示会进日志与响应体：去掉 userinfo/查询串/片段（凭据型查询串不得外泄），路径保留
	// （管理员要靠它判断该不该补 /v1）。
	shown := *u
	shown.User = nil
	return fmt.Sprintf("base_url 带路径且不以版本段结尾：对话将转发到 %s（2026-12-08 起带路径的 base 原样拼接，不再自动补 /v1）；"+
		"若该上游的实际地址是 %s，请把 /v1 写进 base_url",
		withPath(&shown, path+"/chat/completions", false), withPath(&shown, path+"/v1/chat/completions", false))
}

// logLegacyOpenAIBases 在启动时把**可能依赖旧自动补 /v1** 的存量 provider 逐条打进日志
// (M-1 的存量兼容出口;只读,不改库)。读失败只记一行,不影响启动。
func logLegacyOpenAIBases(db *sql.DB) {
	if db == nil {
		return
	}
	providers, err := serverstore.ListGatewayProviders(db)
	if err != nil {
		log.Printf("gateway: base_url 兼容性扫描失败(不影响启动): %v", err)
		return
	}
	for i := range providers {
		p := &providers[i]
		if p.Enabled != 1 {
			continue
		}
		if notice := legacyOpenAIBaseNotice(p.BaseURL, p.Protocol); notice != "" {
			log.Printf("gateway: WARNING provider %q (id=%d): %s", p.Name, p.ID, notice)
		}
	}
}

// providerSaveResponse 组装 provider 创建/更新的响应体;base_url 命中存量兼容判据时
// 额外带 base_url_notice(并打一条日志),让保存当下就能看到转发地址的变化。
func providerSaveResponse(p *serverstore.GatewayProvider, syncRes *SyncResult) gin.H {
	out := gin.H{"provider": providerJSON(*p), "sync": syncRes}
	if notice := legacyOpenAIBaseNotice(p.BaseURL, p.Protocol); notice != "" {
		log.Printf("gateway: WARNING provider %q (id=%d) saved: %s", p.Name, p.ID, notice)
		out["base_url_notice"] = notice
	}
	return out
}
