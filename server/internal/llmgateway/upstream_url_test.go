package llmgateway

import (
	"strings"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/llmgateway/channels"
	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// AUDIT-2026-12-08 M-1（P1-7）：同步模型与转发对话曾用两套 URL 拼法 —— 同步是
// `base + "/models"`，转发硬塞 `/v1`。版本段不是 `/v1` 的 OpenAI 兼容上游
// （`/api/v3`、`/api/paas/v4`、`/v1beta/openai`）能同步、能下发，但每次对话都 404。
// 本表即审计报告 §2.5 的证据表：同一个 base 在同步与五个 OpenAI 端点上必须拼出
// **同一个根**。
func TestOpenAIEndpointURLTable(t *testing.T) {
	cases := []struct {
		base     string
		wantRoot string // 端点之前的部分
	}{
		{"https://api.example.com", "https://api.example.com/v1"},
		{"https://api.example.com/", "https://api.example.com/v1"},
		{"https://api.example.com/v1", "https://api.example.com/v1"},
		{"https://api.example.com/v1/", "https://api.example.com/v1"},
		{"https://ark.example.com/api/v3", "https://ark.example.com/api/v3"},
		{"https://open.example.com/api/paas/v4", "https://open.example.com/api/paas/v4"},
		{"https://gen.example.com/v1beta/openai", "https://gen.example.com/v1beta/openai"},
		{"http://127.0.0.1:8081", "http://127.0.0.1:8081/v1"},
		{" https://api.example.com/v1 ", "https://api.example.com/v1"},
	}
	for _, c := range cases {
		for _, ep := range []string{"/chat/completions", "/embeddings", "/completions", "/responses", "/models"} {
			if got, want := openAIEndpointURL(c.base, ep), c.wantRoot+ep; got != want {
				t.Errorf("openAIEndpointURL(%q, %q) = %q, want %q", c.base, ep, got, want)
			}
		}
	}
}

// 查询串必须留在 URL 末尾：旧实现把端点拼在查询串后面（`?k=1/v1/chat/completions`）。
func TestOpenAIEndpointURLKeepsQueryAtEnd(t *testing.T) {
	got := openAIEndpointURL("https://api.example.com/api/v3?tenant=a", "/chat/completions")
	if got != "https://api.example.com/api/v3/chat/completions?tenant=a" {
		t.Fatalf("got %q", got)
	}
}

// 同步（自定义 base_url 走通用 OpenAI /models）必须与转发对话拼出同一个根。
func TestSyncAndChatShareOpenAIRoot(t *testing.T) {
	db, cleanup := serverstore.NewTestDB(t)
	defer cleanup()
	ch, ok := channels.Get("deepseek")
	if !ok {
		t.Fatal("deepseek 渠道未注册")
	}
	for _, base := range []string{
		"https://ark.example.com/api/v3",
		"https://open.example.com/api/paas/v4",
		"https://gen.example.com/v1beta/openai",
		"https://api.example.com",
	} {
		var hit string
		fetch := func(url string) ([]byte, error) {
			hit = url
			return []byte(`{"data":[]}`), nil
		}
		p := &serverstore.GatewayProvider{ID: 1, Name: "p", BaseURL: base, Channel: "deepseek", Enabled: 1}
		SyncProvider(db, ch, p, "k", fetch)
		syncRoot := strings.TrimSuffix(hit, "/models")
		chatRoot := strings.TrimSuffix(upstreamURL(base), "/chat/completions")
		if syncRoot != chatRoot {
			t.Errorf("base %q: sync root %q != chat root %q", base, syncRoot, chatRoot)
		}
	}
}

// AUDIT-2026-12-08 M-4：both + `/v1` 结尾的 base 曾拼出 `…/v1/anthropic/v1/messages`。
func TestAnthropicMessagesURLTable(t *testing.T) {
	cases := []struct{ base, proto, want string }{
		{"https://api.example.com", "both", "https://api.example.com/anthropic/v1/messages"},
		{"https://api.example.com/v1", "both", "https://api.example.com/anthropic/v1/messages"},
		{"https://api.example.com/v1/", "both", "https://api.example.com/anthropic/v1/messages"},
		{"https://api.example.com/anthropic", "both", "https://api.example.com/anthropic/v1/messages"},
		{"https://api.example.com/anthropic/v1", "both", "https://api.example.com/anthropic/v1/messages"},
		// 单 anthropic 协议：沿用 Anthropic SDK 的 base 约定（base 不含 /v1 时补 /v1）。
		{"https://api.example.com", "anthropic", "https://api.example.com/v1/messages"},
		{"https://api.example.com/anthropic", "anthropic", "https://api.example.com/anthropic/v1/messages"},
		{"https://api.example.com/anthropic/v1", "anthropic", "https://api.example.com/anthropic/v1/messages"},
	}
	for _, c := range cases {
		if got := anthropicEndpointURL(anthropicBaseURL(c.base, c.proto), "/messages"); got != c.want {
			t.Errorf("anthropic url(%q, %q) = %q, want %q", c.base, c.proto, got, c.want)
		}
	}
}

// 存量兼容告警：带路径、但最后一段不是版本段的 OpenAI 侧 base，可能依赖旧的自动补
// `/v1`；必须能识别出来（启动与保存时打日志），且不误报纯域名与版本段结尾的 base。
func TestLegacyOpenAIBaseNotice(t *testing.T) {
	warn := []string{"https://proxy.example.com/openai", "https://gen.example.com/v1beta/openai"}
	quiet := []string{"https://api.example.com", "https://api.example.com/", "https://api.example.com/v1",
		"https://ark.example.com/api/v3", "https://open.example.com/api/paas/v4", "https://x.example.com/v1beta"}
	for _, b := range warn {
		if legacyOpenAIBaseNotice(b, "openai") == "" {
			t.Errorf("%q: want notice", b)
		}
		if legacyOpenAIBaseNotice(b, "both") == "" {
			t.Errorf("%q (both): want notice", b)
		}
		if legacyOpenAIBaseNotice(b, "anthropic") != "" {
			t.Errorf("%q (anthropic): OpenAI 拼法不适用，不应告警", b)
		}
	}
	for _, b := range quiet {
		if n := legacyOpenAIBaseNotice(b, "openai"); n != "" {
			t.Errorf("%q: unexpected notice %q", b, n)
		}
	}
}

// 保存时的可见告警：命中存量兼容判据的 base 在创建响应里带 base_url_notice，
// 版本段结尾的 base 不带。
func TestProviderSaveCarriesLegacyBaseNotice(t *testing.T) {
	r, _, hdr := adminTestSetup(t)
	w, out := adminReq(t, r, "POST", "/api/server/admin/providers",
		`{"name":"legacy","base_url":"https://proxy.example.com/openai","api_key":"sk-legacy-123456","models":["m1"]}`, hdr)
	if w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if n, _ := out["base_url_notice"].(string); !strings.Contains(n, "/openai/v1/chat/completions") {
		t.Fatalf("base_url_notice = %q, want 指向 /openai/v1/chat/completions 的提示", n)
	}
	w, out = adminReq(t, r, "POST", "/api/server/admin/providers",
		`{"name":"ark","base_url":"https://ark.example.com/api/v3","api_key":"sk-ark-1234567","models":["m2"]}`, hdr)
	if w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if _, has := out["base_url_notice"]; has {
		t.Fatalf("版本段结尾的 base 不应带提示: %v", out["base_url_notice"])
	}
}
