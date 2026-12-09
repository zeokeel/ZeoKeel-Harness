package serverauth

import (
	"database/sql"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-ldap/ldap/v3"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// AUDIT-2026-12-08 A-2 / A-5 / A-10：目录同步的互斥、窄写与外部身份绑定。

// hookLDAPConn 在每次 Search 前回调 onSearch（模拟"同步进行中，管理员做了某事"）。
type hookLDAPConn struct {
	*fakeLDAPConn
	onSearch func(filter string)
}

func (h *hookLDAPConn) Search(req *ldap.SearchRequest) (*ldap.SearchResult, error) {
	if h.onSearch != nil {
		h.onSearch(req.Filter)
	}
	return h.fakeLDAPConn.Search(req)
}

func (h *hookLDAPConn) SearchWithPaging(req *ldap.SearchRequest, _ uint32) (*ldap.SearchResult, error) {
	return h.Search(req)
}

func newTestDirSyncGate() *dirSyncExclusive {
	return &dirSyncExclusive{claimCluster: func(*sql.DB) (func(), bool, error) { return func() {}, true, nil }}
}

// —— A-2：进程内互斥（无 DB）——

// TestA2DirSyncGateSkipsConcurrentRoundAndReruns：一轮在跑时，第二个触发立即
// 返回且不并发执行；持锁那一轮结束后用最新配置补跑一次。
func TestA2DirSyncGateSkipsConcurrentRoundAndReruns(t *testing.T) {
	g := newTestDirSyncGate()
	var running, maxRunning, rounds atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	round := func() (*DirSyncResult, error) {
		n := running.Add(1)
		if n > maxRunning.Load() {
			maxRunning.Store(n)
		}
		rounds.Add(1)
		once.Do(func() {
			close(entered)
			<-release
		})
		running.Add(-1)
		return &DirSyncResult{Added: 1}, nil
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if _, err := g.run(nil, round); err != nil {
			t.Errorf("first run: %v", err)
		}
	}()
	<-entered
	res, err := g.run(nil, round)
	if err != nil || res == nil || res.Added != 0 {
		t.Fatalf("并发触发应被跳过：res=%+v err=%v", res, err)
	}
	close(release)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("first run did not finish")
	}
	if maxRunning.Load() != 1 {
		t.Fatalf("同时在跑的轮数 = %d, want 1", maxRunning.Load())
	}
	if rounds.Load() != 2 {
		t.Fatalf("总轮数 = %d, want 2（被跳过的触发必须补跑一次）", rounds.Load())
	}
}

func TestA2DirSyncGateClusterLockBusySkips(t *testing.T) {
	g := &dirSyncExclusive{claimCluster: func(*sql.DB) (func(), bool, error) { return nil, false, nil }}
	called := false
	res, err := g.run(nil, func() (*DirSyncResult, error) { called = true; return &DirSyncResult{}, nil })
	if err != nil || res == nil || called {
		t.Fatalf("别的实例持锁时必须跳过：called=%v res=%+v err=%v", called, res, err)
	}
	g = &dirSyncExclusive{claimCluster: func(*sql.DB) (func(), bool, error) { return nil, false, errors.New("db down") }}
	if _, err := g.run(nil, func() (*DirSyncResult, error) { t.Fatal("must not run"); return nil, nil }); err == nil {
		t.Fatal("取锁失败必须如实返回错误")
	}
}

func TestA2DirSyncGateConfigChangedReruns(t *testing.T) {
	g := newTestDirSyncGate()
	n := 0
	res, err := g.run(nil, func() (*DirSyncResult, error) {
		n++
		if n == 1 {
			return &DirSyncResult{}, errDirSyncConfigChanged
		}
		return &DirSyncResult{Added: 2}, nil
	})
	if err != nil || res.Added != 2 || n != 2 {
		t.Fatalf("配置漂移后应以新配置重跑一次：n=%d res=%+v err=%v", n, res, err)
	}
	n = 0
	if _, err := g.run(nil, func() (*DirSyncResult, error) { n++; return nil, errDirSyncConfigChanged }); !errors.Is(err, errDirSyncConfigChanged) || n != dirSyncMaxRounds {
		t.Fatalf("持续漂移必须有界：n=%d err=%v", n, err)
	}
}

// —— A-2：配置在本轮期间被改 ⇒ 不按旧范围停用（需 PG）——

func TestA2DirSyncConfigChangedMidRoundDoesNotDeactivate(t *testing.T) {
	db := mustDB(t)
	alice := dirUser("uid=alice,ou=people,dc=example", "alice", "Alice", "alice@example.com")
	bob := dirUser("uid=bob,ou=people,dc=example", "bob", "Bob", "bob@example.com")
	f := &fakeLDAPConn{
		passwords: map[string]string{"cn=svc,ou=system,dc=example": "svcpass"},
		searchResults: map[string]*ldap.SearchResult{
			"(uid=*)": {Entries: []*ldap.Entry{alice, bob}},
		},
	}
	for k, v := range map[string]string{
		"auth.enabled":       "local,ldap",
		"ldap.server_url":    "ldap://fake",
		"ldap.bind_dn":       "cn=svc,ou=system,dc=example",
		"ldap.bind_password": "svcpass",
		"ldap.base_dn":       "dc=example",
		"ldap.user_filter":   "(uid=%s)",
	} {
		if err := serverstore.SetSetting(db, k, v); err != nil {
			t.Fatal(err)
		}
	}
	runner := LDAPDirectorySync{Dial: func(string) (ldapConn, error) { return f, nil }}
	if _, err := SyncDirectoryOnce(db, runner); err != nil {
		t.Fatal(err)
	}
	// 旧范围只剩 alice；新范围（管理员在本轮进行中保存）同时包含 alice 与 bob。
	f.searchResults["(uid=*)"] = &ldap.SearchResult{Entries: []*ldap.Entry{alice}}
	f.searchResults["(&(objectClass=person)(uid=*))"] = &ldap.SearchResult{Entries: []*ldap.Entry{alice, bob}}
	var saved atomic.Bool
	hooked := &hookLDAPConn{fakeLDAPConn: f, onSearch: func(string) {
		if saved.CompareAndSwap(false, true) {
			if err := serverstore.SetSetting(db, "ldap.user_filter", "(&(objectClass=person)(uid=%s))"); err != nil {
				t.Error(err)
			}
		}
	}}
	runner = LDAPDirectorySync{Dial: func(string) (ldapConn, error) { return hooked, nil }}
	res, err := SyncDirectoryOnce(db, runner)
	if err != nil {
		t.Fatalf("sync: %v", err)
	}
	if res.Deact != 0 {
		t.Fatalf("deactivated = %d, want 0（旧配置那一轮不得停用新范围内的员工）", res.Deact)
	}
	u, err := serverstore.GetUserByUsername(db, "bob")
	if err != nil || u.Status != 1 {
		t.Fatalf("bob = %+v %v, want status 1", u, err)
	}
}

// —— A-5：只写 display_name/email（需 PG）——

// TestA5DirSyncDoesNotRewriteStatusFromStaleSnapshot：本轮读到 alice（启用）之后、
// 写回显示名之前，管理员停用了 alice；修前的整行回写会把她恢复成启用。
func TestA5DirSyncDoesNotRewriteStatusFromStaleSnapshot(t *testing.T) {
	db := mustDB(t)
	p, f := fakeDir(t)
	if _, err := SyncDirectoryRun(db, p); err != nil {
		t.Fatal(err)
	}
	// 显示名变化 ⇒ 本轮会写 alice 的资料。
	f.searchResults["(uid=*)"] = &ldap.SearchResult{Entries: []*ldap.Entry{
		dirUser("uid=alice,ou=people,dc=example", "alice", "Alice Renamed", "alice@example.com"),
		dirUser("uid=bob,ou=people,dc=example", "bob", "Bob", "bob@example.com"),
		dirUser("uid=carol,ou=people,dc=example", "carol", "Carol", "carol@example.com"),
	}}
	hooked := &hookLDAPConn{fakeLDAPConn: f, onSearch: func(filter string) {
		// alice 的组查询发生在"读用户行"与"写资料"之间。
		if filter != "(member=uid=alice,ou=people,dc=example)" {
			return
		}
		u, err := serverstore.GetUserByUsername(db, "alice")
		if err != nil {
			t.Error(err)
			return
		}
		u.Status = 0
		if err := serverstore.UpdateUserRevokingTokens(db, u); err != nil {
			t.Error(err)
		}
	}}
	p.dial = func(string) (ldapConn, error) { return hooked, nil }
	if _, err := SyncDirectoryRun(db, p); err != nil {
		t.Fatal(err)
	}
	u, err := serverstore.GetUserByUsername(db, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if u.Status != 0 {
		t.Fatalf("alice status = %d, want 0（同步窗口内的管理员停用被整行回写撤销）", u.Status)
	}
	if u.DisplayName != "Alice Renamed" {
		t.Fatalf("display_name = %q, want Alice Renamed", u.DisplayName)
	}
}

// —— A-10：建行即绑定外部身份；存量未绑定行补绑；已绑定不改写（需 PG）——

func TestA10DirSyncBindsExternalIdentity(t *testing.T) {
	db := mustDB(t)
	p, _ := fakeDir(t)
	// 存量：一条早先同步建出的未绑定行（bob），一条已被别的主体绑定的行（carol）。
	if _, err := serverstore.CreateUser(db, &serverstore.User{Username: "bob", Source: "external", Status: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := serverstore.CreateUser(db, &serverstore.User{Username: "carol", Source: "external", Status: 1,
		ExternalID: "oidc-subject-1", ExternalSource: "oidc"}); err != nil {
		t.Fatal(err)
	}
	if _, err := SyncDirectoryRun(db, p); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		"alice": "uid=alice,ou=people,dc=example", // 新建行
		"bob":   "uid=bob,ou=people,dc=example",   // 存量未绑定行补绑
		"carol": "oidc-subject-1",                 // 已绑定的绝不改写
	} {
		u, err := serverstore.GetUserByUsername(db, name)
		if err != nil {
			t.Fatal(err)
		}
		if u.ExternalID != want {
			t.Fatalf("%s external_id = %q, want %q", name, u.ExternalID, want)
		}
	}
	// 同名 OIDC 首登不能再认领 alice 这一行。
	_, err := provisionUser(db, UserInfo{Username: "alice", Source: "external",
		ExternalID: "attacker-subject", ExternalSource: "oidc"})
	if !errors.Is(err, serverstore.ErrIdentityConflict) {
		t.Fatalf("同名 OIDC 首登 err = %v, want ErrIdentityConflict", err)
	}
	// LDAP 登录（同一 DN）照常。
	if _, err := provisionUser(db, UserInfo{Username: "alice", Source: "external",
		ExternalID: "uid=alice,ou=people,dc=example", ExternalSource: "ldap"}); err != nil {
		t.Fatalf("LDAP 登录：%v", err)
	}
}

// —— A-10 回归（审计 P1-3）：目录 DN 变化时按权威源重绑，登录不再 401（需 PG）——

// TestA10RebindOnLDAPDNChange：修前「建行即绑定 + 已绑绝不改写」的组合，会让
// DN 变化（AD 转部门移 OU / 改名改 RDN）的合法员工在下次登录时被
// provisionUser→BindExternalIdentity 判冲突 ⇒ 永久 401。目录是 LDAP 身份的权威
// 源，同步必须把 external_id 重绑到新 DN；非 ldap 来源的绑定一律不动。
func TestA10RebindOnLDAPDNChange(t *testing.T) {
	db := mustDB(t)
	// bob 是一行早先被 OIDC 绑定过的外部账号：即使目录里同名 DN 变化也不得改写。
	if _, err := serverstore.CreateUser(db, &serverstore.User{Username: "bob", Source: "external", Status: 1,
		ExternalID: "oidc-subject-1", ExternalSource: "oidc"}); err != nil {
		t.Fatal(err)
	}
	p, f := fakeDir(t)
	if _, err := SyncDirectoryRun(db, p); err != nil {
		t.Fatal(err)
	}
	oldAliceDN := "uid=alice,ou=people,dc=example"
	if u, err := serverstore.GetUserByUsername(db, "alice"); err != nil || u.ExternalID != oldAliceDN {
		t.Fatalf("建行后 alice external_id = %+v %v, want %q", u, err, oldAliceDN)
	}

	// 目录管理员把 alice 移到 ou=staff（DN 变、用户名不变）；bob 的 DN 也变，但
	// bob 的本地绑定属于 OIDC，目录同步无权改写。
	newAliceDN := "uid=alice,ou=staff,dc=example"
	aliceNew := dirUser(newAliceDN, "alice", "Alice", "alice@example.com")
	f.searchResults["(uid=*)"] = &ldap.SearchResult{Entries: []*ldap.Entry{
		aliceNew,
		dirUser("uid=bob,ou=staff,dc=example", "bob", "Bob", "bob@example.com"),
		dirUser("uid=carol,ou=people,dc=example", "carol", "Carol", "carol@example.com"),
	}}
	f.searchResults["(uid=alice)"] = &ldap.SearchResult{Entries: []*ldap.Entry{aliceNew}}
	f.passwords[newAliceDN] = "pw"
	if _, err := SyncDirectoryRun(db, p); err != nil {
		t.Fatal(err)
	}

	alice, err := serverstore.GetUserByUsername(db, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if alice.ExternalID != newAliceDN || alice.ExternalSource != "ldap" {
		t.Fatalf("DN 变化后 alice 绑定 = (%q, %q), want (%q, ldap)——目录同步必须按权威源重绑",
			alice.ExternalID, alice.ExternalSource, newAliceDN)
	}
	bob, err := serverstore.GetUserByUsername(db, "bob")
	if err != nil {
		t.Fatal(err)
	}
	if bob.ExternalID != "oidc-subject-1" || bob.ExternalSource != "oidc" {
		t.Fatalf("bob 的 OIDC 绑定被目录同步改写：(%q, %q)", bob.ExternalID, bob.ExternalSource)
	}
	var rebinds int
	if err := db.QueryRow(`SELECT COUNT(*) FROM audit_logs
		WHERE action = 'dirsync_identity_rebind' AND detail LIKE '%alice%'`).Scan(&rebinds); err != nil {
		t.Fatal(err)
	}
	if rebinds != 1 {
		t.Fatalf("dirsync_identity_rebind 审计条数 = %d, want 1（绑定变更必须可追溯）", rebinds)
	}

	// 登录路径复现：用新 DN 认证后 provisionUser 必须成功（修前这里 ErrIdentityConflict）。
	ui, err := p.Authenticate("alice", "pw")
	if err != nil {
		t.Fatalf("LDAP authenticate: %v", err)
	}
	if ui.ExternalID != newAliceDN {
		t.Fatalf("认证返回 DN = %q, want %q", ui.ExternalID, newAliceDN)
	}
	if _, err := provisionUser(db, ui); err != nil {
		t.Fatalf("DN 变化后的合法登录被拒（修前的永久 401 回归）：%v", err)
	}
}
