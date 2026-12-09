/**
 * R3(2026-09-13 审计):出站策略与 Go 侧 `connectorURLAllowed` 的口径必须一致。
 *
 * 修复前 `classifyHost('localhost')` 在 isIP()==0 分支直接返回 'name',于是
 * 下面的"http 但主机不是回环"把 `http://localhost:PORT/mcp` 判掉——管理员能在
 * webadmin 保存这条连接器(Go 侧把 localhost 当回环),客户端却静默丢弃。
 * 同一轮还归一了 FQDN 根点(`host.` 与 `host` 解析到同一目标)。
 * 2026-12-08 起地址类别不再拦截(所有者决定),这里改为确认:非回环 http、
 * 名字型元数据主机都放行,只有非 http(s) 协议仍被拒。
 */
import { describe, expect, it } from 'vitest'
import { assertOutboundUrlAllowed, OutboundUrlBlockedError } from '../src/outbound.ts'

describe('出站主机分类:回环名单与 Go 侧同口径', () => {
  it('localhost / *.localhost / 带根点的 http 视为回环,放行', () => {
    for (const url of [
      'http://localhost:3000/mcp',
      'http://LOCALHOST:3000/mcp',
      'http://localhost.:3000/mcp',
      'http://mcp.localhost:8080/mcp',
      'http://127.0.0.1:3000/mcp',
      'http://[::1]:3000/mcp',
    ]) {
      expect(assertOutboundUrlAllowed(url, 'MCP 端点').host, url).toBeTruthy()
    }
  })

  it('非回环主机的 http 同样放行(2026-12-08 所有者决定:员工能到的网络 agent 都能到)', () => {
    for (const url of ['http://example.com/mcp', 'http://10.0.0.5:3000/mcp', 'http://192.168.1.9/mcp', 'http://intranet-wiki/mcp']) {
      expect(assertOutboundUrlAllowed(url, 'MCP 端点').host, url).toBeTruthy()
    }
  })

  it('名字型元数据主机不再特判(含带根点写法),非 http(s) 协议仍被拒', () => {
    for (const url of [
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.google.internal./computeMetadata/v1/',
      'http://instance-data/latest/meta-data/',
    ]) {
      expect(assertOutboundUrlAllowed(url, 'MCP 端点').host, url).toBeTruthy()
    }
    expect(() => assertOutboundUrlAllowed('ftp://localhost/mcp', 'MCP 端点')).toThrow(OutboundUrlBlockedError)
  })
})
