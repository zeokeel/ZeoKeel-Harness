package llmgateway

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// AUDIT-2026-12-08 P1-1 / S-1：官方形态的 Anthropic `message_start` 自带
// `usage.output_tokens:1`（占位值）。旧泵把它当成"已上报的输出侧用量"，于是
// 兜底条件 `pt<=0 || ct<=0` 不成立 —— 上游在 message_delta 之前截断、或客户端收到
// 正文后主动断开时，只按"输入 + 1 个输出 token"计费，已交付的正文免单。
// 既有用例（audit_r4_billing_test.go）的 message_start 都写 output_tokens:0 或不带。

const officialMessageStart = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"model\":\"r3-model\",\"usage\":{\"input_tokens\":10,\"cache_read_input_tokens\":0,\"output_tokens\":1}}}\n\n"

func anthropicTextDelta(text string) string {
	return "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"" + text + "\"}}\n\n"
}

// 截断：message_start(output_tokens:1) + 8000 字节正文 + EOF（没有 message_delta）。
// completion 必须按已交付正文估算（8000/4），而不是停在占位的 1。
func TestP11AnthropicTruncatedAfterPlaceholderOutputIsEstimated(t *testing.T) {
	content := strings.Repeat("C", 8000)
	u := newAuditR3Upstream(t)
	u.setStream(officialMessageStart + anthropicTextDelta(content))
	r, db, uid, token := newAuditR3Gateway(t, u, 100, 2, 8, 0.2)

	w := doPost(t, r, "/v1/messages", `{"model":"r3-model","messages":[],"stream":true}`, token, nil)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), content) {
		t.Fatalf("流内容未交付: status=%d body=%s", w.Code, bodyHead(w))
	}
	rows := r4Rows(t, db, uid)
	s := auditR3Snapshot(t, db, uid)
	if len(rows) != 1 {
		t.Fatalf("usage 行数 = %d, want 1", len(rows))
	}
	got := rows[0]
	if got.Prompt != 10 {
		t.Fatalf("已上报的 input_tokens 被改写: %d, want 10", got.Prompt)
	}
	if want := r4Estimate(len(content)); got.Completion != want {
		t.Fatalf("completion = %d, want %d（message_start 的 output_tokens 是占位值，截断后必须按已交付正文估算）", got.Completion, want)
	}
	checkLedgerInvariant(t, s, "P1-1 truncated")
}

// 客户端断开：收到正文后断开，上游随后才发 message_delta(output_tokens:900)。
// 泵必须与 chat 路径一样继续 drain 上游，按上游真实的 900 结算。
func TestP11AnthropicClientDisconnectDrainsToMessageDelta(t *testing.T) {
	content := strings.Repeat("D", 4000)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl := w.(http.Flusher)
		fmt.Fprint(w, officialMessageStart+anthropicTextDelta(content))
		fl.Flush()
		time.Sleep(400 * time.Millisecond) // 客户端在这段时间里断开
		fmt.Fprint(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":900}}\n\n")
		fmt.Fprint(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		fl.Flush()
	}))
	t.Cleanup(upstream.Close)
	r, db, uid, token := newAuditR3GatewayAt(t, upstream.URL, 100, 2, 8, 0.2)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest(http.MethodPost, "/v1/messages",
		strings.NewReader(`{"model":"r3-model","messages":[],"stream":true}`)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { r.ServeHTTP(w, req); close(done) }()
	time.Sleep(150 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("handler did not finish")
	}

	rows := r4Rows(t, db, uid)
	s := auditR3Snapshot(t, db, uid)
	if len(rows) != 1 {
		t.Fatalf("usage 行数 = %d, want 1", len(rows))
	}
	got := rows[0]
	if got.Prompt != 10 || got.Completion != 900 {
		t.Fatalf("prompt=%d completion=%d, want 10/900（客户端断开后必须 drain 到 message_delta）", got.Prompt, got.Completion)
	}
	checkLedgerInvariant(t, s, "P1-1 client gone")
}
