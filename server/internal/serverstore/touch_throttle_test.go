package serverstore

import (
	"testing"
	"time"
)

// S-13（AUDIT-2026-12-08）：管理会话滑动窗口刷新按 1 分钟节流 —— 窗口内的重复刷新
// 不写行，窗口外的刷新照常前移 last_used_at。
func TestS13TouchAdminSessionLastUsedThrottle(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()
	uid, err := CreateUser(db, &User{Username: "s13-admin", Source: "local", Status: 1})
	if err != nil {
		t.Fatal(err)
	}
	recent := time.Now().Add(-10 * time.Second)
	if _, err := db.Exec(`INSERT INTO admin_sessions (id, user_id, csrf_key, expires_at, last_used_at, secret_hash)
		VALUES ('s13', ?, 'k', ?, ?, 's13-hash')`, uid, time.Now().Add(time.Hour), recent); err != nil {
		t.Fatal(err)
	}
	read := func() time.Time {
		t.Helper()
		var at time.Time
		if err := db.QueryRow(`SELECT last_used_at FROM admin_sessions WHERE secret_hash = 's13-hash'`).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	if err := TouchAdminSessionLastUsed(db, "s13-hash"); err != nil {
		t.Fatal(err)
	}
	if got := read(); !got.Equal(recent.Truncate(time.Microsecond)) {
		t.Fatalf("节流窗口内被改写：last_used_at %v → %v", recent, got)
	}
	stale := time.Now().Add(-5 * time.Minute)
	if _, err := db.Exec(`UPDATE admin_sessions SET last_used_at = ? WHERE secret_hash = 's13-hash'`, stale); err != nil {
		t.Fatal(err)
	}
	if err := TouchAdminSessionLastUsed(db, "s13-hash"); err != nil {
		t.Fatal(err)
	}
	if got := read(); time.Since(got) > time.Minute {
		t.Fatalf("窗口外的刷新没有前移 last_used_at：%v", got)
	}
}

// S-13：令牌 touch 是一条条件 UPDATE —— 不存在的令牌也不报错（尽力而为的簿记，
// 唯一调用方忽略错误），且首次 touch 能写入 NULL 的 last_used_at。
func TestS13TouchTokenLastUsedSingleStatement(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()
	if err := TouchTokenLastUsed(db, 987654321); err != nil {
		t.Fatalf("不存在的令牌：%v", err)
	}
	uid, err := CreateUser(db, &User{Username: "s13-tok", Source: "local", Status: 1})
	if err != nil {
		t.Fatal(err)
	}
	id, err := CreateToken(db, uid, "s13-tok", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := TouchTokenLastUsed(db, id); err != nil {
		t.Fatal(err)
	}
	got, err := GetTokenByHash(db, TokenHash("s13-tok"))
	if err != nil || got.LastUsedAt.IsZero() {
		t.Fatalf("首次 touch 未写入 last_used_at（err=%v）", err)
	}
}
