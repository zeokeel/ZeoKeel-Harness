package llmgateway

import (
	"bytes"
	"encoding/json"
)

// ---------------------------------------------------------------------------
// 流式热路径的定向解析（AUDIT-2026-12-08 S-5）
// ---------------------------------------------------------------------------
//
// 修复前每个 chunk 都 `json.Unmarshal` 到 `any`（约 12–16µs、30+ 次分配，见
// BenchmarkStreamChunk*），chat 泵对同一行还要再跑 parseUsage 与收尾判定
// （streamTerminalMarkerSeen 对每个带 `"finish_reason":null` 的 chunk 都整行解析一次），
// Anthropic 泵再加 anthropicUsage 与 searchMeter 两次解析。
//
// 这里对**最常见的两种增量形态**做一次定向 struct 解析：
//   - OpenAI chat chunk：`{"id","object","created","model","choices":[{"index","delta":{"role","content","reasoning_content"},"logprobs","finish_reason"}]}`；
//   - Anthropic content_block_delta：`{"type":"content_block_delta","index","delta":{"type":"text_delta|thinking_delta|input_json_delta","text|thinking|partial_json"}}`。
//
// 判据必须与通用路径**逐字等价**（计费闸门），所以快路径极保守：解码器开
// DisallowUnknownFields，任何未登记的键、非字符串的正文、非空 usage、非增量的 type、
// 聚合/收尾事件都返回 nil，调用方回落到原来的通用解析。登记的键只有两类：
// 元数据（streamDeltaMetadataKeys 里的键，通用路径同样不计）与白名单正文键
// （streamContentKeys）。因此快路径接受的报文上，通用路径的结果可以直接推出：
//   - 正文字节 = 各白名单字符串长度之和（通用路径跳过元数据键、delta 单独统计）；
//   - 正文为 0 时 unknownDeltaBytes 也为 0（delta 里只剩元数据或空的白名单值）；
//   - 不是聚合事件（有 delta、type 不是收尾类型）⇒ 交付即 incremental；
//   - 收尾 = 任一 choice 的 finish_reason 非空（与 streamPayloadTerminates 同判）；
//   - usage 缺失或 null ⇒ parseUsage / anthropicUsage 返回 ok=false，searchMeter 无增量。
//
// 唯一的差异是 encoding/json 的键名大小写不敏感（`"Content"` 也会命中 content）：
// 快路径把它算作正文，通用路径会经 unknownDeltaBytes 按 JSON 字节（多 2 个引号）算作
// 已交付 —— 两者都计费，方向一致。

type fastStreamDelta struct {
	Type             string          `json:"type"`
	Role             json.RawMessage `json:"role"`
	Content          *string         `json:"content"`
	ReasoningContent *string         `json:"reasoning_content"`
	Text             *string         `json:"text"`
	Thinking         *string         `json:"thinking"`
	PartialJSON      *string         `json:"partial_json"`
}

type fastStreamChoice struct {
	Index        json.RawMessage  `json:"index"`
	Delta        *fastStreamDelta `json:"delta"`
	Logprobs     json.RawMessage  `json:"logprobs"`
	FinishReason *string          `json:"finish_reason"`
}

type fastStreamEvent struct {
	ID                json.RawMessage    `json:"id"`
	Object            json.RawMessage    `json:"object"`
	Created           json.RawMessage    `json:"created"`
	Model             json.RawMessage    `json:"model"`
	SystemFingerprint json.RawMessage    `json:"system_fingerprint"`
	ServiceTier       json.RawMessage    `json:"service_tier"`
	Obfuscation       json.RawMessage    `json:"obfuscation"`
	Index             json.RawMessage    `json:"index"`
	Type              string             `json:"type"`
	Choices           []fastStreamChoice `json:"choices"`
	Delta             *fastStreamDelta   `json:"delta"`
	Usage             json.RawMessage    `json:"usage"`

	// 解析后填好的结果。
	contentBytes int64
	terminal     bool
}

func strLen(p *string) int64 {
	if p == nil {
		return 0
	}
	return int64(len(*p))
}

// fastStreamEventTypeOK：快路径只接受"无类型"（chat chunk）与 Anthropic 正文增量。
func fastStreamEventTypeOK(t string) bool { return t == "" || t == "content_block_delta" }

// decodeFastStreamEvent 尝试定向解析一个 SSE data 载荷；不是快路径形态时返回 nil。
func decodeFastStreamEvent(payload []byte) *fastStreamEvent {
	payload = bytes.TrimSpace(payload)
	if len(payload) < 2 || payload[0] != '{' {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.DisallowUnknownFields()
	var ev fastStreamEvent
	if err := dec.Decode(&ev); err != nil || dec.More() {
		return nil
	}
	if len(ev.Usage) > 0 && !bytes.Equal(ev.Usage, []byte("null")) {
		return nil
	}
	if !fastStreamEventTypeOK(ev.Type) {
		return nil
	}
	switch {
	case ev.Type == "content_block_delta":
		d := ev.Delta
		if d == nil || ev.Choices != nil || d.Content != nil || d.ReasoningContent != nil || len(d.Role) > 0 {
			return nil
		}
		switch d.Type {
		case "text_delta", "thinking_delta", "input_json_delta":
		default:
			return nil
		}
		ev.contentBytes = strLen(d.Text) + strLen(d.Thinking) + strLen(d.PartialJSON)
	default:
		if ev.Delta != nil {
			return nil
		}
		for i := range ev.Choices {
			ch := &ev.Choices[i]
			d := ch.Delta
			if d == nil || d.Type != "" || d.Text != nil || d.Thinking != nil || d.PartialJSON != nil {
				return nil
			}
			ev.contentBytes += strLen(d.Content) + strLen(d.ReasoningContent)
			if ch.FinishReason != nil && *ch.FinishReason != "" {
				ev.terminal = true
			}
		}
	}
	return &ev
}

// contentParse 把快路径结果换成 parseStreamContentEvent 的返回形态。
func (ev *fastStreamEvent) contentParse() streamContentParse {
	delivered := ev.contentBytes > 0
	return streamContentParse{bytes: ev.contentBytes, delivered: delivered, parseable: true, incremental: delivered}
}
