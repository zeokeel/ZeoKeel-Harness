package appserver

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/limits"
)

// AUDIT-2026-12-08 W-5：调度器按 len(body) 记排队内存账；客户端信封解码出的请求体
// 交进管线后，管线必须直接用那份字节，而不是 io.ReadAll 再复制一份。
func TestReadRequestBodyReusesPreloadedBytes(t *testing.T) {
	b := []byte(strings.Repeat("x", 4096))
	r := &http.Request{Body: NewPreloadedBody(b), ContentLength: int64(len(b))}
	got, aerr := readRequestBody(r)
	if aerr != nil {
		t.Fatalf("readRequestBody: %v", aerr)
	}
	if len(got) != len(b) || &got[0] != &b[0] {
		t.Fatal("预载请求体被复制了一份：排队期间内存为记账的两倍")
	}
	// 仍然是合法的 io.ReadCloser（别的读者照常能读）。
	r2 := &http.Request{Body: NewPreloadedBody(b)}
	all, err := io.ReadAll(r2.Body)
	if err != nil || len(all) != len(b) {
		t.Fatalf("预载体作为 Reader 读取失败: n=%d err=%v", len(all), err)
	}
}

// 预载体同样受 AppRequestBodyMaxBytes 约束（它不再包 MaxBytesReader）。
func TestReadRequestBodyPreloadedStillBounded(t *testing.T) {
	b := make([]byte, limits.AppRequestBodyMaxBytes+1)
	r := &http.Request{Body: NewPreloadedBody(b)}
	if _, aerr := readRequestBody(r); aerr == nil || aerr.Status() != http.StatusRequestEntityTooLarge {
		t.Fatalf("超限的预载体必须 413，得到 %v", aerr)
	}
}
