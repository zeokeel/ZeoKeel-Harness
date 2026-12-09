package llmgateway

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/llmgateway/channels"
	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// AUDIT-2026-12-08 M-2：路由缓存（30s TTL）此前在生产里没有可靠的失效点 —— 目录
// （ListModels）直接查库、路由（LoadUpstreams）走缓存，于是新增模型/上游后客户端已经
// 看得到模型，网关却 NOT_FOUND，过一会儿又自己恢复（"时好时坏"）。
// 三条用例都先**预热缓存**（发一次请求），再改配置，然后立即请求。

func chatStatus(t *testing.T, r http.Handler, token, model string) int {
	t.Helper()
	w := doPost(t, r, "/v1/chat/completions", fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, model), token, nil)
	return w.Code
}

func TestNewModelRoutableImmediatelyAfterAdminCreate(t *testing.T) {
	f := newFakeUpstream(t)
	r, db, token := newGateway(t, f)
	ar, _, hdr := adminTestSetupOnDB(t, db)
	if got := chatStatus(t, r, token, "m-admin-new"); got != http.StatusNotFound {
		t.Fatalf("warm-up: status=%d, want 404 (model not created yet)", got)
	}
	if w, _ := adminReq(t, ar, "POST", "/api/server/admin/models", `{"name":"m-admin-new","provider_id":1}`, hdr); w.Code != http.StatusOK {
		t.Fatalf("create model: %d %s", w.Code, w.Body.String())
	}
	if got := chatStatus(t, r, token, "m-admin-new"); got == http.StatusNotFound {
		t.Fatalf("新增模型后立即请求仍 404：路由缓存没有在提交后失效")
	}
}

func TestRouteCacheInvalidatedAfterProviderDelete(t *testing.T) {
	f := newFakeUpstream(t)
	r, db, token := newGateway(t, f)
	ar, _, hdr := adminTestSetupOnDB(t, db)
	if got := chatStatus(t, r, token, "deepseek-chat"); got != http.StatusOK {
		t.Fatalf("warm-up: status=%d, want 200", got)
	}
	if w, _ := adminReq(t, ar, "DELETE", "/api/server/admin/providers/1", "", hdr); w.Code != http.StatusOK {
		t.Fatalf("delete provider: %d %s", w.Code, w.Body.String())
	}
	if got := chatStatus(t, r, token, "deepseek-chat"); got != http.StatusNotFound {
		t.Fatalf("删除上游后仍可路由: status=%d, want 404", got)
	}
}

func TestRouteCacheInvalidatedAfterChannelSync(t *testing.T) {
	f := newFakeUpstream(t)
	r, db, token := newGateway(t, f)
	if _, err := db.Exec(`INSERT INTO gateway_providers (name, base_url, api_key_enc, models, channel, protocol)
		VALUES ('synced', ?, 'k', '[]', 'deepseek', 'openai')`, f.baseURL); err != nil {
		t.Fatal(err)
	}
	if got := chatStatus(t, r, token, "m-synced-new"); got != http.StatusNotFound {
		t.Fatalf("warm-up: status=%d, want 404", got)
	}
	p, err := serverstore.GetGatewayProvider(db, 2)
	if err != nil {
		t.Fatal(err)
	}
	ch, _ := channels.Get("deepseek")
	res := SyncProvider(db, ch, p, "k", func(string) ([]byte, error) {
		return []byte(`{"data":[{"id":"m-synced-new"}]}`), nil
	})
	if res.Error != "" || res.Added != 1 {
		t.Fatalf("sync: %+v", res)
	}
	if got := chatStatus(t, r, token, "m-synced-new"); got != http.StatusOK {
		t.Fatalf("渠道同步新增模型后立即请求: status=%d, want 200", got)
	}
}
