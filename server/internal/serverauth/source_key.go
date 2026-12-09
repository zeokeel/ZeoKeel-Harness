package serverauth

import "net"

// sourceKey 把来源 IP 归一成配额/预算的计数键（AUDIT-2026-12-08 A-9）。
//
// IPv6 按 /64 聚合：一个 /64 是单个终端/站点的最小分配单位，攻击者在其中可以
// 随意换地址 —— 逐地址计数时，几台主机就能凑出 10 个"来源"把 1000 格的流程表
// 占满（QR 表 TTL 5 分钟、OIDC 表 TTL 10 分钟），让全组织登录不可用。IPv4
// （含 IPv4 映射的 IPv6）保持逐地址；解析不了的串原样返回（不放宽，也不合并）。
//
// 这是 /64 归一的**唯一定义点**：QR 流程表与其启动限流预算（qr.go）、OIDC
// 流程表（oidc.go）共用。A-9 的第一版修复只改了 QR，OIDC 侧漏改 ⇒ 同一 /64
// 换地址仍可绕过 oidcMaxFlowsPerIP；抽成共享函数后两侧口径由同一份实现保证。
func sourceKey(ip string) string {
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return ip
	}
	if v4 := parsed.To4(); v4 != nil {
		return v4.String()
	}
	return parsed.Mask(net.CIDRMask(64, 128)).String() + "/64"
}
