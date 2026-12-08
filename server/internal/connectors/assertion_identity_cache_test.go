package connectors

import (
	"context"
	"database/sql"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverauth"
	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// resetIdentityCacheForTest 清空身份解析缓存（键含库指针，测试库的指针会被复用）。
func resetIdentityCacheForTest() {
	identityCache.mu.Lock()
	identityCache.entries = map[string]identityCacheEntry{}
	identityCache.now = time.Now
	identityCache.mu.Unlock()
}

func stubLookup(t *testing.T, fn func() (serverauth.ExternalIdentity, error)) *atomic.Int32 {
	t.Helper()
	resetIdentityCacheForTest()
	t.Cleanup(resetIdentityCacheForTest)
	old := lookupExternalIdentity
	t.Cleanup(func() { lookupExternalIdentity = old })
	var calls atomic.Int32
	lookupExternalIdentity = func(context.Context, *sql.DB, string, string) (serverauth.ExternalIdentity, error) {
		calls.Add(1)
		return fn()
	}
	return &calls
}

var wecomUser = &serverstore.User{ExternalSource: "wecom", ExternalID: "wecom:corp:u1"}

// TestA6IdentityResolveIsCached：A-6（AUDIT-2026-12-08）修前每次签发都同步外呼身份
// 端点。判据：TTL 内重复签发只外呼一次；过期后重新外呼。
func TestA6IdentityResolveIsCached(t *testing.T) {
	calls := stubLookup(t, func() (serverauth.ExternalIdentity, error) {
		return serverauth.ExternalIdentity{UID: "rbac-uid", Status: 1}, nil
	})
	now := time.Now()
	identityCache.now = func() time.Time { return now }
	db := &sql.DB{}
	for i := 0; i < 20; i++ {
		uid, err := rbacUIDForAssertion(context.Background(), db, wecomUser)
		if err != nil || uid != "rbac-uid" {
			t.Fatalf("uid=%q err=%v", uid, err)
		}
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("TTL 内 20 次签发外呼 %d 次，want 1", n)
	}
	now = now.Add(identityCacheTTL)
	if _, err := rbacUIDForAssertion(context.Background(), db, wecomUser); err != nil || calls.Load() != 2 {
		t.Fatalf("过期后应重新外呼：calls=%d err=%v", calls.Load(), err)
	}
}

// TestA6IdentityResolveFailureClassification：端点故障 ≠ 身份不符。
func TestA6IdentityResolveFailureClassification(t *testing.T) {
	db := &sql.DB{}
	for _, tc := range []struct {
		name string
		res  serverauth.ExternalIdentity
		err  error
		want error
	}{
		{"服务故障", serverauth.ExternalIdentity{}, serverauth.ErrExternalIdentityUnavailable, errIdentityResolveUnavailable},
		{"未知错误按故障处理", serverauth.ExternalIdentity{}, errors.New("timeout"), errIdentityResolveUnavailable},
		{"明确没有绑定", serverauth.ExternalIdentity{}, serverauth.ErrExternalIdentityNotBound, errNotRBACIdentity},
		{"已停用", serverauth.ExternalIdentity{UID: "x", Status: 0}, nil, errNotRBACIdentity},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stubLookup(t, func() (serverauth.ExternalIdentity, error) { return tc.res, tc.err })
			if _, err := rbacUIDForAssertion(context.Background(), db, wecomUser); !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
		})
	}
}

// TestA6IdentityResolveFailureCachedBriefly：故障结果只短暂缓存 —— 既不让每个请求
// 都去打已宕机的端点，也不让一次抖动把员工挡太久。
func TestA6IdentityResolveFailureCachedBriefly(t *testing.T) {
	fail := true
	calls := stubLookup(t, func() (serverauth.ExternalIdentity, error) {
		if fail {
			return serverauth.ExternalIdentity{}, serverauth.ErrExternalIdentityUnavailable
		}
		return serverauth.ExternalIdentity{UID: "rbac-uid", Status: 1}, nil
	})
	now := time.Now()
	identityCache.now = func() time.Time { return now }
	db := &sql.DB{}
	for i := 0; i < 5; i++ {
		_, _ = rbacUIDForAssertion(context.Background(), db, wecomUser)
	}
	if calls.Load() != 1 {
		t.Fatalf("故障窗口内外呼 %d 次，want 1", calls.Load())
	}
	fail = false
	now = now.Add(identityFailureTTL)
	if uid, err := rbacUIDForAssertion(context.Background(), db, wecomUser); err != nil || uid != "rbac-uid" {
		t.Fatalf("故障 TTL 过后应恢复：uid=%q err=%v", uid, err)
	}
}
