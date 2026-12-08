package llmgateway

import (
	"strings"
	"testing"
)

// fastEventCorpus 覆盖快路径接受与拒绝的形态（拒绝的必须返回 nil，交给通用解析）。
var fastEventCorpus = []struct {
	event, payload string
	wantFast       bool
}{
	{"", `{"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"你好"},"logprobs":null,"finish_reason":null}]}`, true},
	{"", `{"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","system_fingerprint":"fp","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}],"usage":null}`, true},
	{"", `{"choices":[{"index":0,"delta":{"reasoning_content":"think"},"finish_reason":null}]}`, true},
	{"", `{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`, true},
	{"", `{"choices":[{"index":0,"delta":{"content":null},"finish_reason":""}]}`, true},
	{"", `{"choices":[]}`, true},
	{"", `{"choices":[{"index":0,"delta":{"content":"a"}},{"index":1,"delta":{"content":"bc"}}]}`, true},
	{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}`, true},
	{"content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"hmm"}}`, true},
	{"content_block_delta", `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"q\":"}}`, true},
	{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":""}}`, true},
	// 拒绝：交给通用路径。
	{"", `{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}`, false},
	{"", `{"choices":[{"index":0,"delta":{"content":[{"type":"text","text":"x"}]}}]}`, false},
	{"", `{"choices":[{"index":0,"message":{"content":"full"}}]}`, false},
	{"", `{"choices":[{"index":0,"delta":{}}],"usage":{"prompt_tokens":1,"completion_tokens":2}}`, false},
	{"", `{"choices":[{"index":0,"delta":{"content":"x"},"text":"y"}]}`, false},
	{"", `{"type":"response.output_text.delta","delta":"x"}`, false},
	{"", `{"type":"response.completed","response":{}}`, false},
	{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"abc"}}`, false},
	{"message_start", `{"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}`, false},
	{"message_delta", `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}`, false},
	{"content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"web_search_tool_result","content":[{"type":"web_search_result"}]}}`, false},
	{"", `{"choices":[{"index":0,"delta":{"content":"x"}}]} trailing`, false},
	{"", `[DONE]`, false},
	{"", `{"choices":[{"index":0,"delta":{"content":"x"}}]`, false},
}

// AUDIT-2026-12-08 S-5 的等价性判据：快路径接受的每个报文上，正文计数、收尾判定、
// usage / 搜索计数都必须与通用路径逐字一致。
func TestFastStreamEventMatchesGenericPath(t *testing.T) {
	for _, c := range fastEventCorpus {
		ev := decodeFastStreamEvent([]byte(c.payload))
		if (ev != nil) != c.wantFast {
			t.Errorf("fast accept = %v, want %v: %s", ev != nil, c.wantFast, c.payload)
			continue
		}
		if ev == nil {
			continue
		}
		if got, want := ev.contentParse(), parseStreamContentEvent(c.event, []byte(c.payload), false); got != want {
			t.Errorf("content parse fast=%+v generic=%+v: %s", got, want, c.payload)
		}
		if got, want := ev.terminal, streamTerminalMarkerSeen("data: "+c.payload+"\n"); got != want {
			t.Errorf("terminal fast=%v generic=%v: %s", got, want, c.payload)
		}
		if _, _, _, ok, _ := parseUsage([]byte("data: " + c.payload)); ok {
			t.Errorf("fast-path payload carries OpenAI usage: %s", c.payload)
		}
		if _, _, _, ok, _ := anthropicUsage([]byte("data: " + c.payload)); ok {
			t.Errorf("fast-path payload carries Anthropic usage: %s", c.payload)
		}
		var m searchMeter
		m.observe([]byte("data: " + c.payload))
		if m.count() != 0 {
			t.Errorf("fast-path payload moves the search meter: %s", c.payload)
		}
	}
}

// 端到端口径：tracker 按事件累积后，快路径与通用路径给出同样的交付计数。
func TestStreamContentTrackerFastPathSameTotals(t *testing.T) {
	var sb strings.Builder
	for _, c := range fastEventCorpus {
		if c.event != "" {
			sb.WriteString("event: " + c.event + "\n")
		}
		sb.WriteString("data: " + c.payload + "\n\n")
	}
	lines := strings.SplitAfter(sb.String(), "\n")
	run := func(disableFast bool) (bytes, chunks int64) {
		var tr streamContentTracker
		for _, l := range lines {
			if disableFast {
				tr.fast = nil
			}
			n, ok := tr.observe(l)
			if disableFast {
				tr.fast = nil
			}
			if ok {
				chunks++
				bytes += n
			}
		}
		if n, ok := tr.flush(); ok {
			chunks++
			bytes += n
		}
		return
	}
	fb, fc := run(false)
	gb, gc := run(true)
	if fb != gb || fc != gc {
		t.Fatalf("fast totals %d/%d != generic %d/%d", fb, fc, gb, gc)
	}
}

const benchChatChunk = `{"id":"chatcmpl-123","object":"chat.completion.chunk","created":1733000000,"model":"deepseek-chat","system_fingerprint":"fp_1","choices":[{"index":0,"delta":{"content":"这是一个流式增量"},"logprobs":null,"finish_reason":null}],"usage":null}`

// 修复前每个 chat chunk 的三次解析：parseUsage（含 "usage"）+ 收尾判定（含
// "finish_reason"）+ 正文识别（解析到 any）。
func BenchmarkStreamChunkGeneric(b *testing.B) {
	line := "data: " + benchChatChunk + "\n"
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_, _, _, _, _ = parseUsage([]byte(line))
		_ = streamTerminalMarkerSeen(line)
		_ = parseStreamContentEvent("", []byte(benchChatChunk), false)
	}
}

// 修复后：一次定向解析。
func BenchmarkStreamChunkFast(b *testing.B) {
	payload := []byte(benchChatChunk)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		ev := decodeFastStreamEvent(payload)
		_ = ev.contentParse()
	}
}

// 分配计数断言（可复跑的性能判据）：快路径的分配必须显著少于修复前的三次解析。
func TestStreamChunkFastPathAllocatesLess(t *testing.T) {
	line := "data: " + benchChatChunk + "\n"
	payload := []byte(benchChatChunk)
	generic := testing.AllocsPerRun(200, func() {
		_, _, _, _, _ = parseUsage([]byte(line))
		_ = streamTerminalMarkerSeen(line)
		_ = parseStreamContentEvent("", payload, false)
	})
	fast := testing.AllocsPerRun(200, func() {
		if ev := decodeFastStreamEvent(payload); ev == nil {
			t.Fatal("bench chunk must take the fast path")
		}
	})
	t.Logf("allocs per chunk: generic=%.0f fast=%.0f", generic, fast)
	if fast*2 > generic {
		t.Fatalf("fast path allocs %.0f not < half of generic %.0f", fast, generic)
	}
}
