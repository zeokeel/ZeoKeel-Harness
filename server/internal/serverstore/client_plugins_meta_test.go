package serverstore

import "testing"

// A-4（AUDIT-2026-12-08）：元数据读不带 content；内容读带 sha256 谓词（换版后旧 sha
// 读不到，调用方可安全地按 sha256 缓存）。
func TestClientPluginMetaAndContentBySha(t *testing.T) {
	db, cleanup := NewTestDB(t)
	t.Cleanup(cleanup)
	if _, err := GetClientPluginMeta(db, "demo-plugin"); err != ErrNotFound {
		t.Fatalf("不存在的插件元数据: err=%v, want ErrNotFound", err)
	}
	p := clientPluginFixture()
	if err := UpsertClientPlugin(db, p); err != nil {
		t.Fatal(err)
	}
	meta, err := GetClientPluginMeta(db, "demo-plugin")
	if err != nil {
		t.Fatal(err)
	}
	if meta.Content != nil || meta.Sha256 != "abc123" || meta.Version != "1.0.0" || meta.Size != 4 {
		t.Fatalf("元数据 = %+v（content 必须为空）", meta)
	}
	if c, err := GetClientPluginContent(db, "demo-plugin", "abc123"); err != nil || string(c) != "tgz!" {
		t.Fatalf("按 sha 读内容 = %q, %v", c, err)
	}
	p2 := clientPluginFixture()
	p2.Version, p2.Sha256, p2.Content = "1.0.1", "def456", []byte("tgz2")
	if err := UpsertClientPlugin(db, p2); err != nil {
		t.Fatal(err)
	}
	if _, err := GetClientPluginContent(db, "demo-plugin", "abc123"); err != ErrNotFound {
		t.Fatalf("换版后旧 sha 读内容: err=%v, want ErrNotFound", err)
	}
	if c, err := GetClientPluginContent(db, "demo-plugin", "def456"); err != nil || string(c) != "tgz2" {
		t.Fatalf("新 sha 读内容 = %q, %v", c, err)
	}
}
