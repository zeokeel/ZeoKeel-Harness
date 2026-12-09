package llmgateway

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"sort"
	"strings"
)

// errOutboundBodyNotJSON：最后一道闸门发现出站体**不是 JSON 对象**（解析失败/是数组
// 或标量）。调用方必须 fail-closed（400），绝不"解析不了就原样放行"。
//
// 审计 2026-09-22 F 路 P0-1 的教训：整条链上任何一个 fail-open 的闸门都会变成绕过
// 全部校验的入口 —— `{"junk":1e999, …他人 file_id…}` 让 map 解析失败，而结构体解析
// 容忍未知字段，于是 file_id 归属、user_id 覆盖、`dsh_` 剔除三处同时被跳过。聊天类
// 端点在更早处（prepareOutboundBody）已经做过同样的合法性判定，这里返回该错误意味着
// **上游闸门与本地判定不一致**（编程错误或中间重编码 bug），属不可达但必须显式处理。
var errOutboundBodyNotJSON = errors.New("outbound body is not a JSON object")

// upstreamExtensionPrefix 是上游 DSH 私有请求体扩展字段的前缀。
//
// P0-4（2026-09-20 DSH 0.1.6 升级审计）：上游 0.1.6 起 `session-log-deepseek`
// 插件**默认开启**（`packages/session/session-log-deepseek/src/index.ts:39`），
// 它通过 `ctx.deepseekLlmApiExtensions.register('dsh_session_log', …)` 往每个带
// 会话的 LLM 请求体顶层塞一份**会话日志后缀**（会话正文 / 工具参数与结果 / 工作区
// 路径）。而本网关把请求体转发给客户配置的供应商（聊天类端点会先经
// prepareOutboundBody 重编码：注入 user_id + 校验 file_id 归属；其余端点仍按
// 原始字节转发）⇒ 不做剔除就是
// 「会话原文出境」，企业客户不可接受。
//
// 两道闸门（缺一不可，深度防御）：
//  1. 客户端侧：桌面 profile 里 `session-log-deepseek` 行 `disabled: true`
//     （`packages/host/desktop/cordis.patch.yml`）—— 治本，但只对**我们发的**客户端
//     生效，且下一版升级若忘了就会复发（上游默认值就是 `true`）。
//  2. 服务端侧（本文件）：出站请求体里这一族字段一律剔除 —— 不管客户端是哪一版、
//     怎么配的，会话正文都不会离开客户边界。
//
// 为什么按**前缀**而不是列一个键名：0.1.6 这个字段是**默认开启、无声新增**的
// （rc.2 完全没有），只钉 `dsh_session_log` 一个名字意味着上游下次再加一个同族
// 字段又要重新踩一遍。判据是「顶层键以 `dsh_` 开头的都不是模型输入」——依据是
// 上游自己的 README：该字段「is a sibling of the DeepSeek request's model-input
// fields and is not inserted into messages, the system prompt, or tool schemas」
// （`session-log-deepseek/README.md:55`）。OpenAI Chat Completions / Completions /
// Responses 与 Anthropic Messages 四个契约里都没有 `dsh_` 前缀的顶层字段。
//
// 认账残留（2026-09-20）：若上游改用**别的前缀**引入同类字段（例如
// `deepseek_session_log`），本函数抓不到 —— 那时要靠客户端侧闸门 + 升级审计的
// 「上游新增默认行」清单兜住（本次就是靠审计发现的）。
const upstreamExtensionPrefix = "dsh_"

// removeUpstreamExtensions 剔除体内的顶层上游私有扩展字段，返回被删键名（已排序）。
//
// 语义边界（**故意保守**，因为转发与计费是主路径、净化只是附带动作）：
//   - 只删**顶层**键；不动 `messages`/`input`/`tools`/`system` 等契约字段，
//     也不动嵌套结构里同名的字符串（那不是上游的扩展面）；
//   - 一个键都没删时返回空切片（调用方据此保持**原始字节**，零重编码）；
//   - 解析/编码由 `rewriteJSONObjectBody` 负责（同一内存闸门 + 同一编码器口径）。
func removeUpstreamExtensions(body map[string]any) []string {
	var removed []string
	for key := range body {
		if strings.HasPrefix(key, upstreamExtensionPrefix) {
			delete(body, key)
			removed = append(removed, key)
		}
	}
	if len(removed) > 1 {
		sort.Strings(removed) // 日志可复现（map 迭代顺序随机）
	}
	return removed
}

// sanitizeOutboundBody 是三个转发入口（forward / forwardEndpoint /
// forwardAnthropic）共用的净化包装。
//
// 三个入口都必须调用它 —— 覆盖 `/v1/chat/completions`、`/v1/completions`、
// `/v1/responses`、`/v1/messages` 四条出站路径（`/v1/embeddings` 的客户端体
// **从不转发**：出站体由服务端按解析后的 input 自建）。
// 防漏判据在 `sanitize_test.go` 的 `TestEveryForwardHelperSanitizesOutboundBody`
// （扫描源码：任何构造上游请求的函数都必须调用本函数，或登记在带理由的允许清单里）。
//
// ok=false 表示"无法确认这是 JSON 对象" ⇒ 调用方必须 400 收口（见
// errOutboundBodyNotJSON）。2026-09-22 审计 F 路 P0-1 之前这里是"解析失败即原样
// 转发"，那是一个 fail-open 闸门。
func sanitizeOutboundBody(db *sql.DB, raw []byte) ([]byte, error) {
	// 绝大多数请求体不含该前缀：零重编码直接透传（不占闸门、不解析）。
	// `\u` 也要看：键名可以写成 JSON 转义（`"dsh_…"`），字面上不含前缀。
	if !bytes.Contains(raw, []byte(upstreamExtensionPrefix)) && !bytes.Contains(raw, []byte(`\u`)) {
		return raw, nil
	}
	// AUDIT-2026-12-08 S-10 / O-5：前缀只出现在**值**里（正文提到 dsh_、或已被
	// prepareCandidateBody 剔除过）时不必整体往返 —— 只扫顶层键（零分配）。扫描器拿不准
	// （结构异常）时走下面的慢路径，由它 fail-closed。
	if found, ok := topLevelKeyHasPrefix(raw, upstreamExtensionPrefix); ok && !found {
		return raw, nil
	}
	var removed []string
	out, err := rewriteJSONObjectBody(db, raw, func(body map[string]any) error {
		removed = removeUpstreamExtensions(body)
		if len(removed) == 0 {
			return errBodyNoChange // 前缀只出现在值里 —— 保持原字节
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, errBodyParseBusy) {
			return nil, err // 内存闸门打满：调用方 503（可重试），不能悄悄跳过净化
		}
		log.Printf("gateway: outbound body rejected (not a JSON object): %v", err)
		return nil, errOutboundBodyNotJSON
	}
	logStrippedExtensions(removed)
	return out, nil
}

// logStrippedExtensions：剔除是**安全事件**，留一条可检索的日志（键名不是秘密，
// 值才是，值不落日志）。
func logStrippedExtensions(removed []string) {
	if len(removed) > 0 {
		log.Printf("gateway: stripped %d upstream request extension field(s) from outbound body: %v", len(removed), removed)
	}
}

// topLevelKeyHasPrefix 扫描一个 JSON 对象的**顶层键**，判断是否有键以 prefix 开头。
// 只做结构扫描（字符串/嵌套按字节跳过，不分配），ok=false 表示结构不是可扫描的 JSON
// 对象（调用方回落完整解析）。键名含转义时按 JSON 规则解码后再比较。
func topLevelKeyHasPrefix(raw []byte, prefix string) (found, ok bool) {
	i := skipJSONSpace(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return false, false
	}
	i = skipJSONSpace(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		return false, true
	}
	for {
		if i >= len(raw) || raw[i] != '"' {
			return false, false
		}
		end, sok := skipJSONString(raw, i)
		if !sok {
			return false, false
		}
		key := raw[i+1 : end-1]
		if bytes.IndexByte(key, '\\') >= 0 {
			var decoded string
			if err := json.Unmarshal(raw[i:end], &decoded); err != nil {
				return false, false
			}
			if strings.HasPrefix(decoded, prefix) {
				return true, true
			}
		} else if bytes.HasPrefix(key, []byte(prefix)) {
			return true, true
		}
		i = skipJSONSpace(raw, end)
		if i >= len(raw) || raw[i] != ':' {
			return false, false
		}
		var vok bool
		i, vok = skipJSONValue(raw, skipJSONSpace(raw, i+1))
		if !vok {
			return false, false
		}
		i = skipJSONSpace(raw, i)
		if i >= len(raw) {
			return false, false
		}
		switch raw[i] {
		case ',':
			i = skipJSONSpace(raw, i+1)
		case '}':
			return false, true
		default:
			return false, false
		}
	}
}

func isJSONSpace(b byte) bool { return b == ' ' || b == '\t' || b == '\n' || b == '\r' }

func skipJSONSpace(raw []byte, i int) int {
	for i < len(raw) && isJSONSpace(raw[i]) {
		i++
	}
	return i
}

// skipJSONString：raw[i] == '"'，返回收尾引号之后的位置。
func skipJSONString(raw []byte, i int) (int, bool) {
	for j := i + 1; j < len(raw); j++ {
		switch raw[j] {
		case '\\':
			j++
		case '"':
			return j + 1, true
		}
	}
	return 0, false
}

// skipJSONValue 跳过一个 JSON 值（字符串 / 对象 / 数组按配对跳过，字面量与数字跳到分隔符）。
func skipJSONValue(raw []byte, i int) (int, bool) {
	if i >= len(raw) {
		return 0, false
	}
	switch raw[i] {
	case '"':
		return skipJSONString(raw, i)
	case '{', '[':
		depth := 0
		for j := i; j < len(raw); j++ {
			switch raw[j] {
			case '"':
				end, ok := skipJSONString(raw, j)
				if !ok {
					return 0, false
				}
				j = end - 1
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					return j + 1, true
				}
			}
		}
		return 0, false
	}
	j := i
	for j < len(raw) && raw[j] != ',' && raw[j] != '}' && raw[j] != ']' && !isJSONSpace(raw[j]) {
		j++
	}
	if j == i {
		return 0, false
	}
	return j, true
}
