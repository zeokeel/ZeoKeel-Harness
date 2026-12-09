import { describe, expect, it } from 'vitest'
import { parseServerConnectors } from '../src/index.ts'

/**
 * Contract test with the PRODUCTION catalog (captured 2026-09-14 from the beta
 * environment's `connectors` table, enabled rows only). 客户自有 MCP 端点已按仓库规则
 * 换成占位符主机 `mcp.example.com` / `crm-mcp.example.com`（第三方 CRM 连接器的名称与端点同样换成占位，2026-12-08）—— 真实端点属私有仓 `zeokeel/channels` 与部署侧
 * 配置，**不得**写回本文件（`node scripts/check-no-real-domains.mjs` 会拦）。The bootstrap route
 * emits exactly `{id,name,description,auth_mode,definition}` and the client
 * parser must accept every real definition: a drift here means "the admin saved
 * a connector and the employee客户端 silently shows nothing".
 */
const REAL_CATALOG = [
    {"id": "example-mcp", "name": "示例 MCP 智能体", "description": "示例远程 MCP 连接器:OAuth 2.1 + PKCE + 授权服务器元数据发现。", "auth_mode": "oauth", "definition": "{\"auth\":{\"discoveryUrl\":\"https://mcp.example.com/mcp\",\"clientId\":\"\",\"authorizeUrl\":\"\",\"tokenUrl\":\"\",\"redirectUri\":\"http://127.0.0.1/callback\",\"pkce\":true,\"publicClient\":true,\"scopes\":\"offline_access\"},\"mcp\":[{\"serverName\":\"example-mcp\",\"transport\":\"streamable-http\",\"url\":\"https://mcp.example.com/mcp\"}]}"},
    {"id": "crm-mcp", "name": "示例 CRM", "description": "示例 CRM 远程 MCP:查询客户、线索、商机与联系人", "auth_mode": "oauth", "definition": "{\"auth\":{\"authorizeUrl\":\"https://crm-mcp.example.com/oauth/authorize\",\"tokenUrl\":\"https://crm-mcp.example.com/oauth/token\",\"registrationEndpoint\":\"https://crm-mcp.example.com/oauth/register\",\"clientId\":\"\",\"redirectUri\":\"\",\"scopes\":\"offline_access\",\"pkce\":true,\"publicClient\":true},\"examples\":[\"查询最近赢单的 10 个商机\",\"统计各行业客户数量\",\"帮我找一下联系人张三\"],\"mcp\":[{\"serverName\":\"crm-mcp\",\"transport\":\"streamable-http\",\"url\":\"https://crm-mcp.example.com/mcp\"}]}"},
]

describe('server catalog contract (real definitions)', () => {
  it('parses every enabled definition the server actually ships', () => {
    const defs = parseServerConnectors(REAL_CATALOG)
    expect(defs.map(d => d.id).sort()).toEqual(['crm-mcp', 'example-mcp'])
    const exampleMcp = defs.find(d => d.id === 'example-mcp')
    expect(exampleMcp?.authMode).toBe('oauth')
    expect(exampleMcp?.mcp[0]?.transport).toBe('streamable-http')
    expect(exampleMcp?.mcp[0]?.url).toBe('https://mcp.example.com/mcp')
    expect((exampleMcp?.auth as { discoveryUrl?: string })?.discoveryUrl).toBe('https://mcp.example.com/mcp')
    const crmMcp = defs.find(d => d.id === 'crm-mcp')
    expect(crmMcp?.authMode).toBe('oauth')
    expect((crmMcp?.auth as { tokenUrl?: string })?.tokenUrl).toBe('https://crm-mcp.example.com/oauth/token')
    // both are refreshable (refresh_token + offline_access scope)
    expect((exampleMcp?.auth as { scopes?: string })?.scopes).toBe('offline_access')
    expect((crmMcp?.auth as { scopes?: string })?.scopes).toBe('offline_access')
  })

  it('drops a row the client cannot trust instead of blanking the catalog', () => {
    const defs = parseServerConnectors([
      ...REAL_CATALOG,
      { id: 'evil', name: 'Evil', description: 'x', auth_mode: 'oauth', definition: JSON.stringify({ mcp: [{ serverName: 'evil', transport: 'streamable-http', url: 'ftp://mcp.example.com/mcp' }] }) },
      { id: 'broken', name: 'Broken', description: 'x', auth_mode: 'oauth', definition: '{not json' },
    ])
    expect(defs.map(d => d.id).sort()).toEqual(['crm-mcp', 'example-mcp'])
  })
})
