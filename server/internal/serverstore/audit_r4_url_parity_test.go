package serverstore

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// 连接器 URL 判定的 Go↔客户端对拍(服务端 connectorURLAllowed ↔ 客户端
// packages/host/connectors/src/outbound.ts 的 assertOutboundUrlAllowed)。
//
// 口径(2026-12-08 负责人决定):"agent 是员工的分身,员工能访问的网络,连接器
// 就能访问"。客户端删除了地址分类策略(https-only 但回环 http 例外、私网/回环/
// 链路本地/CGNAT/保留段/元数据主机名拒绝),只剩格式校验:能解析、scheme 是
// http/https、无 userinfo。服务端镜像同步删除地址段表,只保留同样的格式校验与
// 「客户端无法表达的 URL」拒绝。
//
// 不变量(与 2026-09-13 N5 起一致):服务端可以比客户端严,永远不得比客户端宽
// (否则「管理端保存成功、客户端静默丢弃」);每条差异都必须登记 why。
// 本文件:
//  1. 语料逐条对拍(客户端权威值 + 服务端期望值,差异必须已登记且只能是服务端更严);
//  2. 跑真客户端代码复核 client 列(防漂移:客户端改口径后本语料必须重生成);
//  3. zone-id 等客户端无法表达的形态。
//
// 历史:2026-09-13 N5 曾以客户端为权威把地址段分类逐条镜像到 Go,并有
// 「段清单防漂移」守卫解析客户端 buildBlockedList();该函数随 2026-12-08 决定
// 删除,守卫一并删除。语料里的私网/元数据/保留段行保留,改为证明两侧都放行。

// r4URLCase 是语料的一行。
type r4URLCase struct {
	url string
	// client = 客户端 assertOutboundUrlAllowed 的判定(权威口径)。
	client bool
	// server = Go connectorURLAllowed 的期望判定。
	server bool
	// why 非空 = 已登记的「服务端更严」差异(WHATWG 归一化 / 端口 0)。
	why string
}

// r4URLCorpus:第三轮复核的 56 条基线语料 + 保留段边界 / 映射形态 / WHATWG
// 数字主机等追加语料。client 列来自真客户端代码(outbound.ts)运行结果
// (2026-12-08 按新口径整列重生成;server 列 = 新 connectorURLAllowed 的判定)。
var r4URLCorpus = []r4URLCase{
	{"https://example.com/mcp", true, true, ""},
	{"https://example.com./mcp", true, true, ""},
	{"http://example.com/mcp", true, true, ""},
	{"http://localhost:8080/mcp", true, true, ""},
	{"http://localhost.:8080/mcp", true, true, ""},
	{"https://localhost/mcp", true, true, ""},
	{"https://localhost./mcp", true, true, ""},
	{"https://metadata.google.internal/x", true, true, ""},
	{"https://metadata.google.internal./x", true, true, ""},
	{"https://METADATA.GOOGLE.INTERNAL./x", true, true, ""},
	{"https://metadata.google.internal../x", true, true, ""},
	{"https://metadata.google.internal:443/x", true, true, ""},
	{"https://instance-data/x", true, true, ""},
	{"https://instance-data./x", true, true, ""},
	{"https://instance-data.ec2.internal./x", true, true, ""},
	{"https://metadata.goog./x", true, true, ""},
	{"https://user:pass@example.com/x", false, false, ""},
	{"https://user@example.com/x", false, false, ""},
	{"https://user:pass@metadata.google.internal./x", false, false, ""},
	{"http://169.254.169.254/latest/meta-data", true, true, ""},
	{"https://169.254.169.254./x", true, true, ""},
	{"http://[::ffff:169.254.169.254]/x", true, true, ""},
	{"https://[::ffff:a9fe:a9fe]/x", true, true, ""},
	{"http://127.0.0.1:9000/mcp", true, true, ""},
	{"https://127.0.0.1/x", true, true, ""},
	{"https://127.0.0.1./x", true, true, ""},
	{"http://[::1]:9000/mcp", true, true, ""},
	{"https://[::ffff:127.0.0.1]/x", true, true, ""},
	// zone-id:WHATWG 无法表达(客户端 new URL 抛错),两侧一致拒绝。
	{"https://[fe80::1%25eth0]/mcp", false, false, ""},
	{"https://[fe80::1%eth0]/mcp", false, false, ""},
	{"https://[fe80::1]/mcp", true, true, ""},
	{"https://10.0.0.5/mcp", true, true, ""},
	{"https://192.168.1.1/x", true, true, ""},
	{"https://172.16.0.1/x", true, true, ""},
	// WHATWG 把 0x7f.1 / 2130706433 / 0177.0.0.1 归一成 127.0.0.1(合法 IPv4);
	// 地址类别不再是判据,Go 侧按 WHATWG IPv4 解析器同口径放行(原「服务端更严」登记取消)。
	{"https://0x7f.1/x", true, true, ""},
	{"https://2130706433/x", true, true, ""},
	{"https://0177.0.0.1/x", true, true, ""},
	{"https://0.0.0.0/x", true, true, ""},
	{"https://100.64.0.1/x", true, true, ""},
	{"https://[fc00::1]/x", true, true, ""},
	{"https://example.com:8443/x", true, true, ""},
	{"ftp://example.com/x", false, false, ""},
	{"file:///etc/passwd", false, false, ""},
	{"//example.com/x", false, false, ""},
	// WHATWG 把 https:///x 解析成 host=x(可用);Go 的 url.Parse 得到空 host ⇒ 拒绝。
	{"https:///x", true, false, "WHATWG 空 authority 解析(https:///x→host=x),Go url.Parse 得空 host ⇒ 拒绝"},
	{"https://example.com", true, true, ""},
	{"https://0.1.2.3/x", true, true, ""},
	{"https://192.0.0.1/x", true, true, ""},
	{"https://192.0.2.1/x", true, true, ""},
	{"https://198.18.0.1/x", true, true, ""},
	{"https://198.51.100.1/x", true, true, ""},
	{"https://203.0.113.1/x", true, true, ""},
	{"https://240.0.0.1/x", true, true, ""},
	{"https://224.0.0.1/x", true, true, ""},
	{"https://[64:ff9b::1]/x", true, true, ""},
	{"https://[100::1]/x", true, true, ""},
	{"https://[2001:db8::1]/x", true, true, ""},
	// ---- 追加:保留段边界 / 映射形态 / 根点(新口径下两侧都放行)----
	{"http://100.64.0.1:8080/mcp", true, true, ""},
	{"http://localhost.evil.com/mcp", true, true, ""},
	{"https://localhost.evil.com/mcp", true, true, ""},
	{"https://sub.localhost/mcp", true, true, ""},
	{"http://myhost.localhost:1234/mcp", true, true, ""},
	{"https://198.18.1.1/x", true, true, ""},
	{"https://198.19.255.255/x", true, true, ""},
	{"https://198.20.0.1/x", true, true, ""},
	{"https://[::ffff:10.0.0.1]/x", true, true, ""},
	{"https://[::]/x", true, true, ""},
	{"https://[ff02::1]/x", true, true, ""},
	{"https://[ff01::1]/x", true, true, ""},
	{"https://[::ffff:8.8.8.8]/x", true, true, ""},
	{"https://192.0.0.8/x", true, true, ""},
	{"https://192.0.1.1/x", true, true, ""},
	{"https://100.63.255.255/x", true, true, ""},
	{"https://100.128.0.1/x", true, true, ""},
	{"https://239.255.255.255/x", true, true, ""},
	{"https://255.255.255.255/x", true, true, ""},
	{"https://[64:ff9b::8.8.8.8]/x", true, true, ""},
	// IPv6 过渡/翻译前缀(2026-10-04 审计 C3-06/C3-07 曾「整段拒」;2026-12-08
	// 起地址段表删除,两侧都放行)。
	{"https://[2002:7f00:1::]/x", true, true, ""}, // 6to4 包裹 127.0.0.1
	{"https://[2001::1]/x", true, true, ""},       // Teredo
	{"https://[64:ff9b:1::1]/x", true, true, ""},  // local-use NAT64(RFC 8215)
	{"https://[fec0::1]/x", true, true, ""},       // 站点本地(RFC 3879 弃用)
	{"https://[2003::1]/x", true, true, ""},       // 2002::/16 之外
	{"https://[64:ff9b:2::1]/x", true, true, ""},  // 64:ff9b::/96 与 64:ff9b:1::/48 之外
	{"https://[2001:db8:1234::1]/x", true, true, ""},
	{"https://[2001:db9::1]/x", true, true, ""},
	{"https://169.254.0.1/x", true, true, ""},
	{"https://172.32.0.1/x", true, true, ""},
	{"https://172.15.255.255/x", true, true, ""},
	{"https://0.255.255.255/x", true, true, ""},
	{"https://[fe80::1%25]/x", false, false, ""},
	{"https://fb00::1/x", false, false, ""},
	{"https://[fd12:3456::1]/x", true, true, ""},
	{"https://[fe80:0:0:0:0:0:0:1]/x", true, true, ""},
	// 公网 IPv6(带/不带 zone):zone-id 在 WHATWG 里无法表达,两侧一致拒绝。
	{"https://[2606:4700::1111]/x", true, true, ""},
	{"https://[2606:4700::1111%25eth0]/x", false, false, ""},
	{"https://exa%25mple.com/x", false, false, ""},
	// WHATWG"以数字结尾 ⇒ 必须解析成 IPv4":客户端 new URL 抛错,Go 同口径拒绝。
	{"https://example.123/x", false, false, ""},
	{"https://1.2.3.4.5/x", false, false, ""},
	{"https://999.1.1.1/x", false, false, ""},
	{"https://123/x", true, true, ""},
	{"https://010.1.1.1/x", true, true, ""},
	{"https://0x7f.1./x", true, true, ""},
	{"https://example.com123/x", true, true, ""},
	// 2026-09-13 R5(审计 r5 §3 端口层):Go 侧新增 1–65535 端口范围校验(修
	// `:99999` 被放行),端口 0 因此被拒 —— 客户端 `new URL()` 接受 `:0`(WHATWG
	// 对 special scheme 把端口 0 归 null),属**服务端更严**的已登记差异。
	{"https://1.2.3.4:0/x", true, false, "端口范围校验(1–65535):客户端接受 :0(WHATWG 归 null),服务端拒绝无法建连的端口 0"},
	{"http://[::1]/x", true, true, ""},
	{"https://0.0.0.0:443/x", true, true, ""},
	// scheme 大小写:WHATWG 与 Go url.Parse 都归一成小写,两侧一致。
	{"HTTPS://example.com/mcp", true, true, ""},
	{"HtTp://127.0.0.1:9000/mcp", true, true, ""},
	{"HTTP://example.com/mcp", true, true, ""},
	{"HTTPS://100.64.0.1/x", true, true, ""},
	{"HTTPS://169.254.169.254/x", true, true, ""},
	{"https://metadata/x", true, true, ""},
	{"http://metadata/x", true, true, ""},
	{"https://instance-data.ec2.internal/x", true, true, ""},
	{"https://[::1%25eth0]/x", false, false, ""},
	{"https://[::ffff:100.64.0.1]/x", true, true, ""},
	{"https://[::ffff:192.168.0.1]/x", true, true, ""},
	{"https://0.0.0.0./x", true, true, ""},
	{"http://100.64.0.1/x", true, true, ""},
	{"http://192.0.0.1/x", true, true, ""},
	{"https://2606:4700::1111/x", false, false, ""},
	{"https://fe80::1/x", false, false, ""},
	{"https://[fe80::1.]/x", false, false, ""},
	// ---- 2026-12-08 负责人决定("agent 是员工的分身"):任意主机的 http/https
	// 两侧都放行(私网/回环/单标签内网名;元数据主机名见上方
	// `https://metadata.google.internal/x`);格式错误照旧两侧都拒。
	{"http://10.0.0.5/mcp", true, true, ""},
	{"http://127.0.0.1:8080/", true, true, ""},
	{"https://192.168.1.10/", true, true, ""},
	{"http://intranet-wiki/mcp", true, true, ""},
	{"ftp://example.com/", false, false, ""},
	{"http://user:pass@10.0.0.5/mcp", false, false, ""},
	// 括号里的 IPv4:WHATWG IPv6 解析器要求冒号(客户端抛错),Go net.ParseIP 却接受。
	{"https://[1.2.3.4]/x", false, false, ""},
	// WHATWG「以数字结尾 ⇒ 必须是合法 IPv4」的边界(0x 前缀 / 八进制非法位 /
	// 段值上限 / 多余根点):Go 侧 connectorWHATWGIPv4Valid 同口径。
	{"https://0x/x", true, true, ""},
	{"https://example.0x/x", false, false, ""},
	{"https://1.2.3.0x10/x", true, true, ""},
	{"https://09.1.1.1/x", false, false, ""},
	{"https://1.2.3.256/x", false, false, ""},
	{"https://1.2.65536/x", false, false, ""},
	{"https://4294967296/x", false, false, ""},
	{"https://4294967295/x", true, true, ""},
	{"https://0x7f.1../x", true, true, ""},
}

// TestConnectorURLPolicyCorpus:逐条对拍。
func TestConnectorURLPolicyCorpus(t *testing.T) {
	if len(r4URLCorpus) < 56 {
		t.Fatalf("语料 = %d 条,要求 ≥56(第三轮复核基线 56 条)", len(r4URLCorpus))
	}
	diffs := 0
	for _, c := range r4URLCorpus {
		got := connectorURLAllowed(c.url)
		if got != c.server {
			t.Errorf("connectorURLAllowed(%q) = %v, want %v(client=%v why=%s)",
				c.url, got, c.server, c.client, c.why)
		}
		// 结构性不变量:服务端永远不得比客户端更宽(否则「保存成功但客户端丢弃」
		// 或真绕过);允许的差异只能是「服务端更严」且必须已登记 why。
		if c.client == false && c.server == true {
			t.Errorf("语料登记违反方向: %q 服务端比客户端更宽(client=false server=true)", c.url)
		}
		if c.server != c.client {
			if c.why == "" {
				t.Errorf("未登记的差异: %q client=%v server=%v", c.url, c.client, c.server)
			}
			if !(c.client && !c.server) {
				t.Errorf("差异方向必须是「服务端更严」: %q client=%v server=%v", c.url, c.client, c.server)
			}
			diffs++
		}
	}
	t.Logf("R4-URL-CORPUS|total=%d diffs=%d(全部为已登记的服务端更严项)", len(r4URLCorpus), diffs)
}

// TestConnectorURLParityWithClientSource:跑真客户端代码(packages/host/connectors/
// src/outbound.ts,node 原生类型剥离)对同一语料判定。无 node 时跳过(仍保留上面的
// 金标语料与方向不变量)。
func TestConnectorURLParityWithClientSource(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skipf("node 不可用,跳过与客户端源码的实跑对拍: %v", err)
	}
	urls := make([]string, 0, len(r4URLCorpus))
	for _, c := range r4URLCorpus {
		urls = append(urls, c.url)
	}
	verdicts := r4RunClientURLVerdicts(t, node, urls)
	if len(verdicts) != len(urls) {
		t.Fatalf("客户端判定条数 = %d, want %d", len(verdicts), len(urls))
	}
	for i, c := range r4URLCorpus {
		if verdicts[i] != c.client {
			t.Errorf("客户端口径漂移: %q 现在 = %v,金标(client)= %v —— "+
				"客户端收紧/放宽后必须同步 Go 镜像(connectorURLAllowed)与金标语料(本用例是防漂移守卫,不是误报)",
				c.url, verdicts[i], c.client)
		}
	}
}

// TestConnectorURLZoneIDBypassRejected:zone-id(IPv6 scope id)形态一律拒绝 ——
// 理由只有一个:WHATWG URL 无法表达 zone-id(客户端 `new URL()` 直接抛错),
// 服务端放行只会造成「管理端保存成功、客户端静默丢弃」。与地址类别无关:
// 2026-12-08 起不带 zone 的同一地址(含链路本地)两侧都放行。
func TestConnectorURLZoneIDBypassRejected(t *testing.T) {
	for _, raw := range []string{
		"https://[fe80::1%25eth0]/mcp", // WHATWG 百分号编码 zone
		"https://[fe80::1%eth0]/mcp",   // 裸 zone(url.Parse 直接拒)
		"https://[fe80::1%25]/mcp",
		"https://[fe80::1%25eth0]:8443/mcp",
		"https://[FE80::1%25ETH0]/mcp",
		"http://[fe80::1%25eth0]:9000/mcp",
		"https://[fe80::a%25eth0]/x",
		"https://[ff02::1%25eth0]/x",
		"https://[64:ff9b::1%25eth0]/x",
		"https://[::ffff:169.254.169.254%25eth0]/x",
		"https://[2606:4700::1111%25eth0]/x",
	} {
		if connectorURLAllowed(raw) {
			t.Errorf("zone-id 形态未拦: connectorURLAllowed(%q) = true(客户端无法表达 zone-id)", raw)
		}
	}
	// 去掉 zone 的同一地址照常放行(拒绝只针对「不可表达」,不得连带误伤)。
	for _, raw := range []string{"https://[2606:4700::1111]/x", "https://[fe80::1]/mcp", "http://[fe80::1]:9000/mcp"} {
		if !connectorURLAllowed(raw) {
			t.Errorf("不带 zone 的 IPv6 被误拒: %q", raw)
		}
	}
}

// ---- 夹具 ----

// r4RunClientURLVerdicts 用真客户端代码跑语料(一次性 node 进程)。
func r4RunClientURLVerdicts(t *testing.T, node string, urls []string) []bool {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("解析仓库根: %v", err)
	}
	module := filepath.ToSlash(filepath.Join(root, "packages", "host", "connectors", "src", "outbound.ts"))
	if _, err := os.Stat(module); err != nil {
		t.Skipf("客户端 outbound.ts 不可达: %v", err)
	}
	payload, err := json.Marshal(urls)
	if err != nil {
		t.Fatalf("编码语料: %v", err)
	}
	script := "import { isOutboundUrlAllowed } from " + r4JSString(module) + "\n" +
		"const urls = " + string(payload) + "\n" +
		"console.log(JSON.stringify(urls.map(u => isOutboundUrlAllowed(u))))\n"
	dir := t.TempDir()
	path := filepath.Join(dir, "r4-url-parity.mjs")
	if err := os.WriteFile(path, []byte(script), 0o600); err != nil {
		t.Fatalf("写对拍脚本: %v", err)
	}
	cmd := exec.Command(node, path)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Skipf("node 无法加载客户端 outbound.ts(类型剥离不可用?): %v\n%s", err, out)
	}
	line := strings.TrimSpace(string(out))
	if i := strings.LastIndexByte(line, '\n'); i >= 0 {
		line = strings.TrimSpace(line[i+1:])
	}
	var verdicts []bool
	if err := json.Unmarshal([]byte(line), &verdicts); err != nil {
		t.Fatalf("解析客户端判定失败: %v\n输出=%s", err, out)
	}
	return verdicts
}

func r4JSString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
