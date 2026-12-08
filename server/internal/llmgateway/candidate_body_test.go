package llmgateway

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// AUDIT-2026-12-08 S-10：候选出站体的三个编辑合并为一次往返，结果必须与逐步编辑
// （修复前的三次往返）语义一致；输出再过净化闸门时不得再往返（返回同一切片）。
func TestPrepareCandidateBodyMatchesSequentialEdits(t *testing.T) {
	cases := []struct {
		name    string
		body    string
		channel string
		params  string
		stream  bool
	}{
		{"all three", `{"model":"deepseek-chat","messages":[{"role":"user","content":"提到 dsh_ 也不算键"}],"temperature":0.7,"stream":true}`, "deepseek", `{"max_output":8192}`, true},
		{"stream only", `{"model":"m","messages":[],"stream":true,"stream_options":{"include_usage":false}}`, "", "", true},
		{"max tokens kept", `{"model":"m","max_tokens":5}`, "", `{"max_output":8192}`, false},
		{"private key stripped", `{"model":"m","stream":true,"dsh_session_log":"secret"}`, "", "", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			a := &API{}
			up := &Upstream{Channel: c.channel}
			got, ok := a.prepareCandidateBody(nil, 0, up, "deepseek-chat", outboundBody(c.body), c.params, c.stream)
			if !ok {
				t.Fatal("prepareCandidateBody rejected")
			}
			// 逐步编辑（修复前口径）+ 净化。
			want := []byte(c.body)
			var err error
			if c.channel != "" {
				ov, rm := map[string]any{"thinking": map[string]any{"type": "enabled"}, "reasoning_effort": "max"},
					[]string{"temperature", "top_p", "presence_penalty", "frequency_penalty"}
				if want, err = a.applyChannelOverrides(want, ov, rm); err != nil {
					t.Fatal(err)
				}
			}
			if c.params != "" {
				if want, err = a.applyMaxTokensDefault(want, c.params); err != nil {
					t.Fatal(err)
				}
			}
			if c.stream {
				if want, err = a.applyStreamUsageRequest(want); err != nil {
					t.Fatal(err)
				}
			}
			if want, err = sanitizeOutboundBody(nil, want); err != nil {
				t.Fatal(err)
			}
			var gm, wm map[string]any
			if err := json.Unmarshal(got, &gm); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(want, &wm); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(gm, wm) {
				t.Fatalf("combined %s\nsequential %s", got, want)
			}
			clean, err := sanitizeOutboundBody(nil, got)
			if err != nil {
				t.Fatal(err)
			}
			if len(clean) > 0 && &clean[0] != &got[0] {
				t.Fatalf("净化对已加工的体又做了一次往返")
			}
		})
	}
}

// 无任何编辑时原字节透传（零重编码）。
func TestPrepareCandidateBodyNoEditKeepsBytes(t *testing.T) {
	body := outboundBody(`{"z":1,"a":2}`)
	got, ok := (&API{}).prepareCandidateBody(nil, 0, &Upstream{}, "m", body, "", false)
	if !ok || string(got) != string(body) {
		t.Fatalf("got %s", got)
	}
}

// O-5 快路径的判据：只看顶层键（含转义写法），嵌套键与值里的前缀不算。
func TestTopLevelKeyHasPrefix(t *testing.T) {
	cases := []struct {
		raw          string
		found, valid bool
	}{
		{`{"model":"m","dsh_session_log":"x"}`, true, true},
		{`{"dsh_session_log":"x"}`, true, true},
		{`{"messages":[{"content":"dsh_session_log"}],"meta":{"dsh_x":1}}`, false, true},
		{`{"a":"dsh_\"quoted\" {not a brace","b":[1,2,{"c":"]"}],"n":-1.5e3,"t":true,"z":null}`, false, true},
		{`{}`, false, true},
		{` { "k" : "v" , "dsh_a" : 1 } `, true, true},
		{`[1,2]`, false, false},
		{`{"a":1`, false, false},
		{`{"a" 1}`, false, false},
	}
	for _, c := range cases {
		found, valid := topLevelKeyHasPrefix([]byte(c.raw), upstreamExtensionPrefix)
		if found != c.found || valid != c.valid {
			t.Errorf("%s: found=%v valid=%v, want %v/%v", c.raw, found, valid, c.found, c.valid)
		}
	}
}

// 正文里大量出现 dsh_（只在值里）时净化不往返：返回同一切片。
func TestSanitizeSkipsRoundTripWhenPrefixOnlyInValues(t *testing.T) {
	raw := []byte(`{"model":"m","messages":[{"role":"user","content":"` + strings.Repeat("dsh_ 文本 ", 1000) + `"}]}`)
	out, err := sanitizeOutboundBody(nil, raw)
	if err != nil {
		t.Fatal(err)
	}
	if &out[0] != &raw[0] {
		t.Fatal("prefix only in values must not trigger a full round trip")
	}
	// 修复前这里会整体解码到 map（数百次分配）；快路径零分配。
	if n := testing.AllocsPerRun(20, func() { _, _ = sanitizeOutboundBody(nil, raw) }); n != 0 {
		t.Fatalf("sanitize allocs = %.0f, want 0 (top-level key scan only)", n)
	}
}

func BenchmarkSanitizePrefixInValues(b *testing.B) {
	raw := []byte(`{"model":"m","messages":[{"role":"user","content":"` + strings.Repeat("dsh_ 文本 ", 30000) + `"}]}`)
	b.SetBytes(int64(len(raw)))
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if _, err := sanitizeOutboundBody(nil, raw); err != nil {
			b.Fatal(err)
		}
	}
}
