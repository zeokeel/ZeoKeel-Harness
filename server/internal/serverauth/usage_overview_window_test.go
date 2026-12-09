package serverauth

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// A-7（AUDIT-2026-12-08）：用量总览与明细同一窗口上限（90 天）。校验发生在任何
// 聚合查询之前，所以 DB 为 nil 也能判定：超宽窗口必须 400 VALIDATION，而不是去跑
// 全保留期聚合（修前会走到 nil DB 的聚合调用）。
func TestA7UsageOverviewRejectsWideWindow(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &AdminAPI{}
	r := gin.New()
	r.GET("/overview", a.usageOverview)

	for _, q := range []string{
		"from=2026-01-01&to=2026-06-01",
		"from=2026-01-01&to=2026-04-01", // 91 天（闭区间）
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/overview?"+q, nil))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d %s, want 400", q, w.Code, w.Body.String())
		}
		if code := errorCode(t, w.Body.String()); code != "VALIDATION" {
			t.Fatalf("%s: code = %q, want VALIDATION", q, code)
		}
	}
}

func TestA7UsageWindowBoundary(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for q, want := range map[string]bool{
		"from=2026-01-01&to=2026-03-31": true,  // 恰好 90 天
		"from=2026-01-01&to=2026-04-01": false, // 91 天
		"":                              true,  // 缺省窗口 = 近 90 天
	} {
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Request = httptest.NewRequest(http.MethodGet, "/x?"+q, nil)
		from, to, ok := usageDateRange(c)
		if !ok {
			t.Fatalf("%q: usageDateRange 失败", q)
		}
		if got := usageWindowWithinMax(c, from, to); got != want {
			t.Fatalf("%q: usageWindowWithinMax = %v, want %v", q, got, want)
		}
	}
}

// A-7 回归（审计 P2-2）：主聚合端点 GET /api/server/admin/usage（只读 auditor 角色
// 可达，用量中心的 models/members/departments 页直接打它）原来没有窗口上限 ——
// 大窗口会直接进入聚合（修前 nil DB 下 panic，真库下做全保留期聚合）。修后必须与
// overview/requests 同口径，在任何聚合之前回 400 VALIDATION。
func TestA7UsageEndpointRejectsWideWindow(t *testing.T) {
	gin.SetMode(gin.TestMode)
	a := &AdminAPI{} // 校验在 DB 之前：nil DB 也安全，证明没有进入聚合
	r := gin.New()
	r.GET("/usage", a.usage)

	for _, q := range []string{
		"from=2000-01-01&to=2026-12-09&group=day",
		"from=2026-01-01&to=2026-04-01&group=model", // 91 天（闭区间）
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/usage?"+q, nil))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d %s, want 400", q, w.Code, w.Body.String())
		}
		if code := errorCode(t, w.Body.String()); code != "VALIDATION" {
			t.Fatalf("%s: code = %q, want VALIDATION", q, code)
		}
	}
}

// TestA7UsageEndpointAcceptsNormalWindow：90 天以内照常聚合（真实 DB；空库也必须
// 200 而不是被窗口闸误伤）。
func TestA7UsageEndpointAcceptsNormalWindow(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := mustDB(t)
	a := &AdminAPI{DB: db}
	r := gin.New()
	r.GET("/usage", a.usage)

	for _, q := range []string{
		"from=2026-12-01&to=2026-12-08&group=day",
		"from=2026-12-01&to=2026-12-08&group=model",
		"from=2026-12-01&to=2026-12-08&group=user",
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/usage?"+q, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: status = %d %s, want 200", q, w.Code, w.Body.String())
		}
	}
}
