package llmgateway

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// AUDIT-2026-12-08 F-6（服务端部分）：渠道余额 60s 内复用上次成功结果，
// `?refresh=1` 绕过；上游失败不缓存。
func TestProviderBalanceShortTTLCache(t *testing.T) {
	db, cleanup := serverstore.NewTestDB(t)
	defer cleanup()
	orig := DecryptSecret
	DecryptSecret = func(s string) (string, error) { return s, nil }
	t.Cleanup(func() { DecryptSecret = orig })

	var calls atomic.Int64
	var fail atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if fail.Load() {
			http.Error(w, "x", http.StatusInternalServerError)
			return
		}
		fmt.Fprint(w, `{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"1.00"}]}`)
	}))
	defer srv.Close()
	old := balanceHTTPClient
	balanceHTTPClient = srv.Client()
	t.Cleanup(func() { balanceHTTPClient = old })

	if _, err := db.Exec(`INSERT INTO gateway_providers (name, base_url, api_key_enc, models, protocol) VALUES ('deepseek-bal', ?, 'k', '[]', 'openai')`, srv.URL); err != nil {
		t.Fatal(err)
	}
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/providers/:id/balance", func(c *gin.Context) { providerBalance(c, db) })
	get := func(q string) int {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/providers/1/balance"+q, nil))
		return w.Code
	}

	fail.Store(true)
	get("")
	get("")
	if n := calls.Load(); n != 2 {
		t.Fatalf("失败结果不得缓存: upstream calls=%d, want 2", n)
	}
	fail.Store(false)
	for i := 0; i < 5; i++ {
		if code := get(""); code != http.StatusOK {
			t.Fatalf("status %d", code)
		}
	}
	if n := calls.Load(); n != 3 {
		t.Fatalf("upstream calls=%d, want 3（60s 内复用成功结果）", n)
	}
	get("?refresh=1")
	if n := calls.Load(); n != 4 {
		t.Fatalf("refresh=1 必须绕过缓存: calls=%d, want 4", n)
	}
}
