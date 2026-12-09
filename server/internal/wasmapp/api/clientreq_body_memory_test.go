package api

import (
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// AUDIT-2026-12-08 W-5：信封解码后，base64 串必须被丢弃，解码结果以预载体交给管线
// （管线据此不再复制）。修前合成请求的 Body 是 NopCloser(bytes.Reader)，管线
// io.ReadAll 再复制一份，信封里的 base64 串也一直挂在 env 上。
func TestBuildClientRequestHandsOffDecodedBodyWithoutCopies(t *testing.T) {
	gin.SetMode(gin.TestMode)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
	h := &Handlers{}
	payload := []byte(`{"hello":"world"}`)
	env := &clientRequestEnvelope{
		Method: "POST",
		Path:   "/api/items",
		Host:   "demo-app",
		Body:   base64.StdEncoding.EncodeToString(payload),
	}
	req, aerr := h.buildClientRequest(c, "demo-app", env)
	if aerr != nil {
		t.Fatalf("buildClientRequest: %v", aerr)
	}
	if env.Body != "" {
		t.Fatal("解码后信封里的 base64 串必须清空（否则排队期间多一份 1.33 倍体积的常驻内存）")
	}
	if got := fmt.Sprintf("%T", req.Body); got != "*appserver.preloadedBody" {
		t.Fatalf("合成请求的 Body 必须是 appserver 预载体（管线才能免复制），得到 %s", got)
	}
	all, err := io.ReadAll(req.Body)
	if err != nil || string(all) != string(payload) {
		t.Fatalf("预载体内容不符: %q %v", all, err)
	}
}
