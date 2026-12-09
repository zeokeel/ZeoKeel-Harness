package serverauth

import (
	"errors"
	"fmt"
	"testing"
)

// A-9（AUDIT-2026-12-08）：QR 流程表的单来源配额逐地址计数时，IPv6 攻击者在自己的
// /64 里换地址即可绕过。判据：同一 /64 内的不同地址共用一份配额；不同 /64、IPv4
// 互不影响。
func TestA9QRFlowQuotaAggregatesIPv6Per64(t *testing.T) {
	tbl := newQRFlowTable()
	for i := 0; i < qrMaxFlowsPerIP; i++ {
		if _, err := tbl.create("wecom", fmt.Sprintf("2001:db8:1:2::%x", i+1)); err != nil {
			t.Fatalf("第 %d 条：%v", i+1, err)
		}
	}
	if _, err := tbl.create("wecom", "2001:db8:1:2:ffff::1"); !errors.Is(err, errQRFlowQuotaPerIP) {
		t.Fatalf("同一 /64 第 %d 条 err = %v, want errQRFlowQuotaPerIP", qrMaxFlowsPerIP+1, err)
	}
	if _, err := tbl.create("wecom", "2001:db8:1:3::1"); err != nil {
		t.Fatalf("另一个 /64 不应受影响：%v", err)
	}
	if _, err := tbl.create("wecom", "192.0.2.7"); err != nil {
		t.Fatalf("IPv4 不应受影响：%v", err)
	}
}

// TestA9SourceKey 是 /64 归一的唯一定义点（QR 流程表/启动预算与 OIDC 流程表共用）
// 的边界表：IPv6 聚合、IPv4-mapped 归一为 IPv4、非法串原样返回（不放宽也不合并）。
func TestA9SourceKey(t *testing.T) {
	for in, want := range map[string]string{
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
		"::ffff:192.0.2.9":     "192.0.2.9",
		"192.0.2.9":            "192.0.2.9",
		"not-an-ip":            "not-an-ip",
	} {
		if got := sourceKey(in); got != want {
			t.Errorf("sourceKey(%q) = %q, want %q", in, got, want)
		}
	}
}
