package serverauth

import (
	"errors"
	"fmt"
	"testing"
)

// A-9 回归（AUDIT-2026-12-08 审计 P2-2）：OIDC 流程表的单来源在途配额此前按**裸
// 地址**计数，同一 IPv6 /64 内换地址即可绕过 —— 攻击者用 10 个地址各占 100 条在途
// 流程就能灌满 1000 格流程表，全组织 SSO 最长 10 分钟起不了新流程（与 QR 侧同一个
// 缺陷；A-9 第一版只修了 QR）。修后两侧共用 sourceKey：同一 /64 的一份配额。
func TestA9OIDCQuotaAggregatesIPv6Per64(t *testing.T) {
	p := newOIDCProvider(t, newFakeIDP(t))
	// 同一 /64 内 100 个不同地址（每个地址单独看都没到上限）。
	for i := 1; i <= oidcMaxFlowsPerIP; i++ {
		ip := fmt.Sprintf("2001:db8:aa:bb::%x", i)
		if _, err := p.AuthURL(fmt.Sprintf("state-%d", i), "", ip); err != nil {
			t.Fatalf("第 %d 个地址失败：%v", i, err)
		}
	}
	// 第 101 条必须被同一个 /64 的配额挡住（修前：换地址即绕过、继续成功）。
	if _, err := p.AuthURL("overflow", "", "2001:db8:aa:bb::ffff"); !errors.Is(err, errOIDCFlowQuotaPerIP) {
		t.Fatalf("同一 /64 第 %d 条 err = %v, want errOIDCFlowQuotaPerIP", oidcMaxFlowsPerIP+1, err)
	}
	// 另一个 /64 与 IPv4 地址互不影响（聚合不能变成全局封禁）。
	if _, err := p.AuthURL("other-v6", "", "2001:db8:aa:bc::1"); err != nil {
		t.Fatalf("另一个 /64 不应受影响：%v", err)
	}
	if _, err := p.AuthURL("v4", "", "192.0.2.7"); err != nil {
		t.Fatalf("IPv4 不应受影响：%v", err)
	}
}

// TestA9OIDCQuotaStillBansSingleAddress：聚合没有放宽逐地址语义 —— 同一裸地址
// 100 条后第 101 条仍被拒（IPv4 行为不变）。
func TestA9OIDCQuotaStillBansSingleAddress(t *testing.T) {
	p := newOIDCProvider(t, newFakeIDP(t))
	for i := 1; i <= oidcMaxFlowsPerIP; i++ {
		if _, err := p.AuthURL(fmt.Sprintf("state-%d", i), "", "192.0.2.9"); err != nil {
			t.Fatalf("第 %d 条失败：%v", i, err)
		}
	}
	if _, err := p.AuthURL("overflow", "", "192.0.2.9"); !errors.Is(err, errOIDCFlowQuotaPerIP) {
		t.Fatalf("同一地址第 %d 条 err = %v, want errOIDCFlowQuotaPerIP", oidcMaxFlowsPerIP+1, err)
	}
}
