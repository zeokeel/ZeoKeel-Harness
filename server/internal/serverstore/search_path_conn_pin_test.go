package serverstore

import (
	"strings"
	"testing"
)

// O-1（AUDIT-2026-12-08 §6.2）的等价保障：search_path 在**连接建立时**钉成 public。
//
// 场景：库级 `ALTER DATABASE … SET search_path = <shadow>, public`（与角色级同属
// user/database 来源，优先级同样低于会话级 SET），shadow 里放同名 settings 表与诱饵值。
// 断言：
//  1. 夹具有效 —— 同一 DSN 的裸连接解析出的 search_path 第一段是 shadow；
//  2. 生产池（openPG）上 SHOW search_path = public；
//  3. 池上的**裸语句**（不开事务、不 SET LOCAL）读到 public 的值 —— 这一条只有连接级钉
//     能满足（修前只有经 pin 入口的语句才看 public）；
//  4. 族内读入口（GetSetting）读 public、写入口（SetSetting）落 public，shadow 一行不动。
func TestO1DatabaseLevelShadowSearchPathStillHitsPublic(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()
	const shadow = "o1_shadow"
	dbName := r10gCurDB(t, db)
	for _, stmt := range []string{
		`CREATE SCHEMA ` + shadow,
		`CREATE TABLE ` + shadow + `.settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`INSERT INTO ` + shadow + `.settings (key, value) VALUES ('o1.marker', 'shadow-decoy')`,
		`INSERT INTO public.settings (key, value) VALUES ('o1.marker', 'public-truth')`,
		`ALTER DATABASE "` + dbName + `" SET search_path = ` + shadow + `, public`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	t.Cleanup(func() { _, _ = db.Exec(`ALTER DATABASE "` + dbName + `" RESET search_path`) })

	dsn := r10f4DSNFor(dbName)
	if sp := RawDSNSearchPath(t, dsn); !strings.HasPrefix(sp, shadow) {
		t.Fatalf("夹具无效：库级设置后裸连接 search_path=%q，第一段应是 %s", sp, shadow)
	}
	pool, err := openPG(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	var sp string
	if err := pool.QueryRow("SHOW search_path").Scan(&sp); err != nil {
		t.Fatal(err)
	}
	if sp != "public" {
		t.Fatalf("生产池 search_path=%q, want public（连接级钉未生效）", sp)
	}
	var bare string
	if err := pool.QueryRow(`SELECT value FROM settings WHERE key = 'o1.marker'`).Scan(&bare); err != nil {
		t.Fatal(err)
	}
	if bare != "public-truth" {
		t.Fatalf("池上裸语句读到 %q, want public-truth（库级 shadow 生效 = 连接级钉缺失）", bare)
	}

	settingsCache.invalidateAll()
	if v, ok, err := GetSetting(pool, "o1.marker"); err != nil || !ok || v != "public-truth" {
		t.Fatalf("GetSetting = %q/%v/%v, want public-truth", v, ok, err)
	}
	if err := SetSetting(pool, "o1.written", "x"); err != nil {
		t.Fatal(err)
	}
	var inPublic, inShadow int
	if err := db.QueryRow(`SELECT COUNT(*) FROM public.settings WHERE key = 'o1.written'`).Scan(&inPublic); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM ` + shadow + `.settings WHERE key = 'o1.written'`).Scan(&inShadow); err != nil {
		t.Fatal(err)
	}
	if inPublic != 1 || inShadow != 0 {
		t.Fatalf("SetSetting 落点 public=%d shadow=%d, want 1/0", inPublic, inShadow)
	}
}
