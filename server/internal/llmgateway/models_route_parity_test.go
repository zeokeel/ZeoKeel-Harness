package llmgateway

import (
	"errors"
	"sort"
	"testing"

	"github.com/zeokeel/zeokeel-harness/server/internal/serverstore"
)

// AUDIT-2026-12-08 M-5：目录（ListModels）与路由（LoadUpstreams）必须按**同一判据**
// 过滤 provider。修复前 key 解不开 / models JSON 损坏的 provider 被路由跳过，却仍把
// 它的模型下发给客户端 ⇒ 选中即永久 404。
func TestListModelsMatchesRoutableProviders(t *testing.T) {
	InvalidateUpstreams()
	db, cleanup := serverstore.NewTestDB(t)
	defer cleanup()
	orig := DecryptSecret
	DecryptSecret = func(s string) (string, error) {
		// 与生产 util.Decrypt 同形：空串不是密文（"not an encrypted value"）。
		if s == "broken" || s == "" {
			return "", errors.New("cannot decrypt")
		}
		return s, nil
	}
	t.Cleanup(func() { DecryptSecret = orig; InvalidateUpstreams() })

	for _, q := range []string{
		`INSERT INTO gateway_providers (name, base_url, api_key_enc, models, enabled, protocol) VALUES ('good', 'https://a.example.com', 'k', '["m-good"]', 1, 'openai')`,
		`INSERT INTO gateway_providers (name, base_url, api_key_enc, models, enabled, protocol) VALUES ('badkey', 'https://b.example.com', 'broken', '["m-badkey"]', 1, 'openai')`,
		`INSERT INTO gateway_providers (name, base_url, api_key_enc, models, enabled, protocol) VALUES ('badjson', 'https://c.example.com', 'k', '{not json', 1, 'openai')`,
		// 无 key 的手动型上游（企业内网免鉴权推理服务）：管理端允许创建，路由与目录都应可用。
		`INSERT INTO gateway_providers (name, base_url, api_key_enc, models, enabled, protocol) VALUES ('keyless', 'https://d.example.com', '', '["m-keyless"]', 1, 'openai')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	for pid, name := range map[int64]string{1: "m-good", 2: "m-badkey", 3: "m-badjson", 4: "m-keyless"} {
		if _, err := db.Exec(`INSERT INTO models (name, provider_id, display_name) VALUES (?, ?, ?)`, name, pid, name); err != nil {
			t.Fatal(err)
		}
	}

	ms, err := ListModels(db)
	if err != nil {
		t.Fatal(err)
	}
	var listed []string
	for _, m := range ms {
		listed = append(listed, m.ID)
	}
	sort.Strings(listed)

	ups, err := LoadUpstreams(db)
	if err != nil {
		t.Fatal(err)
	}
	var routable []string
	for _, u := range ups {
		routable = append(routable, u.Models...)
	}
	sort.Strings(routable)

	want := []string{"m-good", "m-keyless"}
	if len(listed) != len(want) || listed[0] != want[0] || listed[1] != want[1] {
		t.Fatalf("ListModels = %v, want %v（坏 key / 坏 models JSON 的 provider 不得下发）", listed, want)
	}
	if len(routable) != len(want) || routable[0] != want[0] || routable[1] != want[1] {
		t.Fatalf("LoadUpstreams models = %v, want %v", routable, want)
	}
}
