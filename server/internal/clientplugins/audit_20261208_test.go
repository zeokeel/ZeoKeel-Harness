package clientplugins

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// —— A-3：管理面操作人取自管理会话（无 DB）——

func TestA3AdminUsernameReadsAdminSession(t *testing.T) {
	gin.SetMode(gin.TestMode)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	// 管理面路由上只有 admin_user（serverauth.AdminAuth 写入），没有员工面的用户键。
	c.Set("admin_user", &serverstore.User{Username: "ops-admin"})
	if got := adminUsername(c); got != "ops-admin" {
		t.Fatalf("adminUsername = %q, want ops-admin（修前读员工面上下文键，恒为空）", got)
	}
}

// —— A-4：缓存 / 合并加载 / 并发闸 / ETag（无 DB）——

func TestA4BundleCacheCoalescesConcurrentLoads(t *testing.T) {
	bc := newBundleCache(1<<20, 2)
	var loads atomic.Int32
	gate := make(chan struct{})
	load := func() ([]byte, error) {
		loads.Add(1)
		<-gate
		return []byte("bundle-bytes"), nil
	}
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			data, err := bc.get(context.Background(), "sha-a", load)
			if err != nil || string(data) != "bundle-bytes" {
				t.Errorf("get = %q %v", data, err)
			}
		}()
	}
	time.Sleep(50 * time.Millisecond)
	close(gate)
	wg.Wait()
	if n := loads.Load(); n != 1 {
		t.Fatalf("50 个并发下载触发了 %d 次整段读库，want 1", n)
	}
	// 之后命中缓存，不再加载。
	if _, err := bc.get(context.Background(), "sha-a", load); err != nil || loads.Load() != 1 {
		t.Fatalf("缓存命中仍加载：loads=%d err=%v", loads.Load(), err)
	}
}

func TestA4BundleCacheBoundsConcurrentLoads(t *testing.T) {
	bc := newBundleCache(1<<20, 2)
	var cur, peak atomic.Int32
	load := func() ([]byte, error) {
		n := cur.Add(1)
		for {
			p := peak.Load()
			if n <= p || peak.CompareAndSwap(p, n) {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
		cur.Add(-1)
		return []byte("x"), nil
	}
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _ = bc.get(context.Background(), fmt.Sprintf("sha-%d", i), load)
		}(i)
	}
	wg.Wait()
	if p := peak.Load(); p > 2 {
		t.Fatalf("同时加载 %d 个 bundle，超过并发闸 2", p)
	}
}

func TestA4BundleCacheBytesBoundAndErrors(t *testing.T) {
	bc := newBundleCache(10, 1)
	ctx := context.Background()
	mk := func(s string) func() ([]byte, error) { return func() ([]byte, error) { return []byte(s), nil } }
	_, _ = bc.get(ctx, "a", mk("aaaaaa")) // 6
	_, _ = bc.get(ctx, "b", mk("bbbbbb")) // 6 ⇒ 挤掉 a
	if bc.bytes > 10 {
		t.Fatalf("缓存字节 = %d，超过上限 10", bc.bytes)
	}
	if _, ok := bc.items["a"]; ok {
		t.Fatal("LRU 应挤掉最久未用的 a")
	}
	_, _ = bc.get(ctx, "big", mk("0123456789ABCDEF")) // 超过上限的单个 bundle 不进缓存
	if _, ok := bc.items["big"]; ok {
		t.Fatal("超过上限的 bundle 不得进缓存")
	}
	boom := errors.New("db down")
	if _, err := bc.get(ctx, "e", func() ([]byte, error) { return nil, boom }); !errors.Is(err, boom) {
		t.Fatalf("加载错误必须透传：%v", err)
	}
	if _, ok := bc.items["e"]; ok {
		t.Fatal("加载失败不得缓存")
	}
}

func TestA4ETagMatches(t *testing.T) {
	etag := `"abc"`
	for h, want := range map[string]bool{
		`"abc"`:          true,
		`W/"abc"`:        true,
		`"x", "abc"`:     true,
		`*`:              true,
		`"abcd"`:         false,
		``:               false,
		`"x" , W/"nope"`: false,
	} {
		if got := etagMatches(h, etag); got != want {
			t.Errorf("etagMatches(%q) = %v, want %v", h, got, want)
		}
	}
}

// —— A-3 / A-4 端到端（需 PG）——

func TestA4BundleETagAndAuditActor(t *testing.T) {
	db, cleanup := serverstore.NewTestDB(t)
	t.Cleanup(cleanup)
	h := NewHandlers(db)
	r := gin.New()
	asAdmin := func(c *gin.Context) { c.Set("admin_user", &serverstore.User{Username: "ops-admin"}) }
	r.POST("/api/server/admin/plugins", asAdmin, h.Upload)
	r.PUT("/api/server/admin/plugins/:id/enabled", asAdmin, h.SetEnabled)
	r.GET("/api/client/v2/plugins/:id/:version/bundle", h.Bundle)

	bundle := makeTarGz(t, validPackageFiles())
	w := doJSON(t, r, http.MethodPost, "/api/server/admin/plugins", map[string]string{
		"bundle_base64": base64.StdEncoding.EncodeToString(bundle),
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("upload = %d %s", w.Code, w.Body.String())
	}
	url := "/api/client/v2/plugins/example-dsh-demo-plugin/1.0.0/bundle"
	w = doJSON(t, r, http.MethodGet, url, nil)
	etag := w.Header().Get("ETag")
	if w.Code != http.StatusOK || etag == "" || w.Body.Len() != len(bundle) {
		t.Fatalf("download = %d etag=%q len=%d", w.Code, etag, w.Body.Len())
	}
	req := httptest.NewRequest(http.MethodGet, url, nil)
	req.Header.Set("If-None-Match", etag)
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
		t.Fatalf("If-None-Match = %d len=%d, want 304", w.Code, w.Body.Len())
	}
	req = httptest.NewRequest(http.MethodGet, url, nil)
	req.Header.Set("Range", "bytes=0-9")
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusPartialContent || w.Body.Len() != 10 {
		t.Fatalf("Range = %d len=%d, want 206/10", w.Code, w.Body.Len())
	}

	w = doJSON(t, r, http.MethodPut, "/api/server/admin/plugins/example-dsh-demo-plugin/enabled", map[string]bool{"enabled": false})
	if w.Code != http.StatusOK {
		t.Fatalf("disable = %d", w.Code)
	}
	var actor, detail, updatedBy string
	if err := db.QueryRow(`SELECT username, detail FROM audit_logs WHERE action='client_plugin_enabled' ORDER BY id DESC LIMIT 1`).Scan(&actor, &detail); err != nil {
		t.Fatal(err)
	}
	if actor != "ops-admin" || detail != "example-dsh-demo-plugin enabled=false" {
		t.Fatalf("审计 = (%q, %q)", actor, detail)
	}
	if err := db.QueryRow(`SELECT updated_by FROM client_plugins WHERE id='example-dsh-demo-plugin'`).Scan(&updatedBy); err != nil {
		t.Fatal(err)
	}
	if updatedBy != "ops-admin" {
		t.Fatalf("updated_by = %q, want ops-admin", updatedBy)
	}
}
