package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/apperr"
)

// countingBody 记录被读走的字节数；gate 非 nil 时第一次 Read 先阻塞到 gate 关闭。
type countingBody struct {
	remaining int64
	read      atomic.Int64
	started   chan struct{}
	startOnce sync.Once
	gate      chan struct{}
}

func (b *countingBody) Read(p []byte) (int, error) {
	if b.started != nil {
		b.startOnce.Do(func() { close(b.started) })
	}
	if b.gate != nil {
		<-b.gate
	}
	if b.remaining <= 0 {
		return 0, io.EOF
	}
	n := int64(len(p))
	if n > b.remaining {
		n = b.remaining
	}
	for i := range p[:n] {
		p[i] = 0
	}
	b.remaining -= n
	b.read.Add(n)
	return int(n), nil
}

func (e *testEnv) chunkReq(path, token string, body *countingBody, size int64) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPut, path, body)
	req.ContentLength = size
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	e.r.ServeHTTP(w, req)
	return w
}

// AUDIT-2026-12-08 W-3：对不存在 / 别人的 upload_id 发分片，必须在读第一个字节之前
// 就按 404 拒绝。修前 api 层先把请求体读满（最多 8 MiB）再交给存储层校验归属。
func TestUploadChunkUnknownSessionDoesNotReadBody(t *testing.T) {
	env := newUploadEnv(t)
	alice, bob := env.tokens["alice"], env.tokens["bob"]
	wasm := testGuestModule(t)
	chunk, _ := planThree(t, wasm)
	sess := env.createUpload(alice, "stream-app", "1.0.0", int64(len(wasm)), chunk)

	const size = 4 << 20
	unknown := strings.Repeat("0123456789abcdef", 4)
	if unknown == sess.UploadID {
		unknown = strings.Repeat("fedcba9876543210", 4)
	}
	for name, path := range map[string]string{
		"不存在的会话": uploadChunkPath(unknown, 0),
		"别人的会话":  uploadChunkPath(sess.UploadID, 0),
	} {
		body := &countingBody{remaining: size}
		w := env.chunkReq(path, bob, body, size)
		env.decodeErr(w, http.StatusNotFound)
		if got := body.read.Load(); got != 0 {
			t.Fatalf("%s：校验归属之前读了 %d 字节请求体（应为 0）", name, got)
		}
	}
}

// AUDIT-2026-12-08 W-3：每用户同时在途的分片 PUT 有上限；超出 ⇒ 429，且不读体。
func TestUploadChunkPerUserConcurrencyCap(t *testing.T) {
	env := newUploadEnv(t)
	alice := env.tokens["alice"]
	wasm := testGuestModule(t)
	chunk, parts := planThree(t, wasm)
	sess := env.createUpload(alice, "cap-app", "1.0.0", int64(len(wasm)), chunk)

	gate := make(chan struct{})
	var wg sync.WaitGroup
	codes := make([]int, uploadChunkPutsPerUser)
	for i := 0; i < uploadChunkPutsPerUser; i++ {
		body := &countingBody{remaining: int64(len(parts[0])), started: make(chan struct{}), gate: gate}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i] = env.chunkReq(uploadChunkPath(sess.UploadID, 0), alice, body, int64(len(parts[0]))).Code
		}(i)
		select {
		case <-body.started:
		case <-time.After(10 * time.Second):
			t.Fatalf("第 %d 个在途 PUT 没有开始读体", i)
		}
	}

	extra := &countingBody{remaining: int64(len(parts[0]))}
	w := env.chunkReq(uploadChunkPath(sess.UploadID, 0), alice, extra, int64(len(parts[0])))
	eb := env.decodeErr(w, http.StatusTooManyRequests)
	if eb.Error.Code != string(apperr.CodeRateLimited) {
		t.Fatalf("超出并发上限的 code = %s, want RATE_LIMITED", eb.Error.Code)
	}
	if extra.read.Load() != 0 {
		t.Fatal("被并发闸拒绝的请求不得读体")
	}

	close(gate)
	wg.Wait()
	for i, code := range codes {
		if code != http.StatusOK {
			t.Fatalf("在途 PUT %d = %d, want 200", i, code)
		}
	}
	// 名额已全部归还：后续正常上传不受影响，且最终拼装正确。
	for i, part := range parts {
		env.putChunk(alice, sess.UploadID, i, part)
	}
	if w := env.req(http.MethodPost, completePath(sess.UploadID), alice, completeBody("并发闸应用", goodConfig())); w.Code != http.StatusCreated {
		t.Fatalf("complete 失败: %d %s", w.Code, w.Body.String())
	}
}
