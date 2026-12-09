package upload

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/limits"
	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/apperr"
)

// AUDIT-2026-12-08 W-3：PutFrom 在读体期间不持会话锁。会话在此期间被放弃（或
// complete/过期回收）时，落位前的二次判定必须拒绝，且不留下临时文件或片。
func TestPutFromSessionGoneWhileStreaming(t *testing.T) {
	ts := newTestStore(t)
	sess := ts.create("alice", 128<<10, 64<<10)
	part := blob(64<<10, 7)

	_, err := ts.s.PutFrom("alice", sess.UploadID, 0, int64(len(part)), func(dst io.Writer) *apperr.Error {
		// 读体期间会话锁是空闲的：同会话的 Discard 能立即完成。
		if derr := ts.s.Discard("alice", sess.UploadID); derr != nil {
			t.Fatalf("读体期间 Discard 应能拿到会话锁: %v", derr)
		}
		_, _ = dst.Write(part)
		return nil
	})
	if err == nil || err.Status() != 404 {
		t.Fatalf("会话已放弃，PutFrom 应 404，得到 %v", err)
	}
	if _, serr := os.Stat(filepath.Join(ts.root, sess.UploadID)); !os.IsNotExist(serr) {
		t.Fatalf("会话目录不应被 PutFrom 重新带回来: %v", serr)
	}
}

// 实际字节与声明不符（客户端中断/多发）⇒ 400，不落片、不留临时文件。
func TestPutFromSizeMismatchLeavesNoTrace(t *testing.T) {
	ts := newTestStore(t)
	sess := ts.create("alice", 128<<10, 64<<10)
	part := blob(64<<10, 9)

	_, err := ts.s.PutFrom("alice", sess.UploadID, 0, int64(len(part)), func(dst io.Writer) *apperr.Error {
		_, _ = dst.Write(part[:len(part)/2])
		return nil
	})
	if err == nil || err.Status() != 400 {
		t.Fatalf("短于声明应 400，得到 %v", err)
	}
	entries, rerr := os.ReadDir(filepath.Join(ts.root, sess.UploadID))
	if rerr != nil {
		t.Fatal(rerr)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), chunkPrefix) {
			t.Fatalf("失败的 PutFrom 留下了文件: %s", e.Name())
		}
	}
	if view, oerr := ts.s.Open("alice", sess.UploadID); oerr != nil || len(view.Received) != 0 {
		t.Fatalf("会话状态被失败请求污染: %+v %v", view, oerr)
	}
}

// AUDIT-2026-12-08 W-4：同一用户并发开会话时，"统计已有会话 → 建目录"必须在同一个
// 临界区里，否则并发 Create 各自读到旧计数、全部通过，会话数与磁盘配额闸门被绕过。
func TestConcurrentCreateRespectsPerUserCaps(t *testing.T) {
	for round := 0; round < 5; round++ {
		ts := newTestStore(t)
		const n = 32
		start := make(chan struct{})
		var wg sync.WaitGroup
		var mu sync.Mutex
		ok := 0
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, err := ts.s.Create("alice", CreateInput{AppID: "demo-app", Version: "1.0.0", TotalBytes: 64 << 10, ChunkBytes: 64 << 10})
				if err == nil {
					mu.Lock()
					ok++
					mu.Unlock()
				}
			}()
		}
		close(start)
		wg.Wait()
		if ok != limits.UploadSessionsPerUser {
			t.Fatalf("第 %d 轮：并发 Create 成功 %d 个，want 恰好 %d（会话数闸门被竞态绕过）",
				round, ok, limits.UploadSessionsPerUser)
		}
	}
}
