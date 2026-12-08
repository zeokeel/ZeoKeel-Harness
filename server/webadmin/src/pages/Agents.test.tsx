import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import Agents, { DELISTED_UPLOAD_HINT } from './Agents'
import { request } from '../api'
import { setCurrentAdmin } from '../lib/rbac'

const mockRequest = vi.mocked(request)
const confirmSpy = vi.fn((_message?: string) => true)

const DEPTS = [{ id: 1, name: '研发部', parent_id: 0 }]

/** 市场行:服务端 agentJSON 把 apps.owner 投影到 `author` 键。 */
const MARKET_AGENTS = [
  {
    id: 0, name: 'ppt-gen', display_name: 'PPT 生成', title: 'PPT 生成', version: '1.0.0',
    description: '做 PPT', author: 'seed', enabled: true, official: false, quality: '', downloads: 7,
  },
  {
    id: 0, name: 'retired-market', display_name: '已下架市场智能体', title: '已下架市场智能体',
    version: '0.5.0', description: '老包', author: 'seed', enabled: false, official: false,
    quality: '', downloads: 0,
  },
]

/** 组织共享行:author(上传者) 与 owner(apps.owner) **不同**,便于判"归属用哪个字段"。 */
const ORG_ROWS = [
  {
    name: 'code-reviewer', version: '1.1.0', display_name: '代码评审', description: 'review',
    author: 'bob', owner: 'alice', enabled: true, downloads: 2, official: false, quality: '',
  },
  {
    name: 'retired-org', version: '0.9.0', display_name: '退役组织智能体', description: '老包',
    author: 'carol', owner: 'dave', enabled: false, downloads: 0, official: false, quality: '',
  },
]

const ORG_ROOT = '/api/server/admin/agent-presets'

function mockRows() {
  mockRequest.mockImplementation(async (path: string) => {
    if (path === '/api/server/admin/departments') return { departments: DEPTS }
    if (path === '/api/server/admin/agents') return { agents: MARKET_AGENTS }
    if (path === '/api/server/admin/capabilities/approvals?status=approved&type=agent') return { approvals: ORG_ROWS }
    if (path.startsWith('/api/server/admin/users')) {
      return { users: [{ username: 'alice', display_name: 'Alice' }, { username: 'bob', display_name: 'Bob' }], total: 2 }
    }
    if (path.startsWith('/api/server/admin/agents/')) {
      if (path.endsWith('/preview')) return { files: ['agent.cordis.yml'], composition: 'id: ppt-gen\n' }
      if (path.endsWith('/grants')) return { grants: [{ grantee_type: 'group', grantee: '研发部' }] }
      return { ok: true }
    }
    if (path.startsWith(ORG_ROOT)) {
      if (path.endsWith('/preview')) return { files: ['agent.cordis.yml', 'preset.yml'], composition: 'id: code-reviewer\n' }
      if (path.endsWith('/grants')) return { grants: [{ grantee_type: 'group', grantee: '研发部' }] }
      if (path.includes('/file?path=')) return { content: 'x', size: 1, binary: false, too_large: false }
      return { ok: true }
    }
    return {}
  })
}

function card(name: string): HTMLElement {
  return screen.getByText(name).closest<HTMLElement>('[class*="group"]')!
}

beforeEach(() => {
  window.confirm = confirmSpy as any
  mockRequest.mockReset()
  mockRows()
})

describe('Agents 智能体市场页 · 市场行', () => {
  it('编辑与上下架走市场命名空间（PUT / DELETE / POST enable）', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '编辑' }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        '/api/server/admin/agents/ppt-gen',
        expect.objectContaining({ method: 'PUT' }),
      )
    })
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '下架' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith('/api/server/admin/agents/ppt-gen', { method: 'DELETE' })
    })
    fireEvent.click(within(card('已下架市场智能体')).getByRole('button', { name: '重新上架' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith('/api/server/admin/agents/retired-market/enable', { method: 'POST' })
    })
  })

  it('上传新版走市场归档端点', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '上传新版' }))
    const dialog = within(await screen.findByRole('dialog'))
    const file = new File(['x'], 'agent.zip', { type: 'application/zip' })
    const input = document.querySelector('input[type="file"]')!
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)
    fireEvent.click(dialog.getByRole('button', { name: '发布' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        '/api/server/admin/agents/ppt-gen/archive',
        expect.objectContaining({ method: 'POST' }),
      )
    })
  })

  it('预览走市场命名空间（name 级，无版本段）', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '预览' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith('/api/server/admin/agents/ppt-gen/preview')
    })
  })

  it('授权对话框基路径走市场命名空间', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '授权' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('@研发部')).toBeInTheDocument()
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith('/api/server/admin/agents/ppt-gen/grants')
    })
    fireEvent.click(dialog.getAllByRole('button', { name: '撤销' })[0])
    expect(mockRequest).toHaveBeenCalledWith(
      '/api/server/admin/agents/ppt-gen/grant',
      expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ group: '研发部' }) }),
    )
  })
})

// ---------------------------------------------------------------------------
// org 行(员工上传、审批通过,并入本页并打「员工上传」徽标)
//
// 与市场技能页同源缺陷:这些行此前每个按钮都打**市场命名空间**
// (`/api/server/admin/agents/<name>…`),而服务端对 org 行在该命名空间下正确 404
// (marketplace 的渠道守卫)。生产当前 0 个 org 智能体 ⇒ 未触发,但同源必修。
// 路径与动词的穷举对拍在 src/lib/capability-endpoints.spec.ts(读 Go 路由声明)。
// ---------------------------------------------------------------------------

describe('Agents 智能体市场页 · org 行按 channel 走共享命名空间', () => {
  it('预览打到 agent-presets 的 name@version 端点', async () => {
    render(<Agents />)
    await screen.findByText('代码评审')
    fireEvent.click(within(card('代码评审')).getByRole('button', { name: '预览' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(`${ORG_ROOT}/code-reviewer/1.1.0/preview`)
    })
    expect(mockRequest).not.toHaveBeenCalledWith('/api/server/admin/agents/code-reviewer/preview')
  })

  it('授权对话框基路径走 agent-presets(名级,不带版本)', async () => {
    render(<Agents />)
    await screen.findByText('代码评审')
    fireEvent.click(within(card('代码评审')).getByRole('button', { name: '授权' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('@研发部')).toBeInTheDocument()
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(`${ORG_ROOT}/code-reviewer/grants`)
    })
    expect(mockRequest).not.toHaveBeenCalledWith('/api/server/admin/agents/code-reviewer/grants')
  })

  it('下架/重新上架走 PUT /agent-presets/:name/enabled 并透传真实上下架状态', async () => {
    render(<Agents />)
    await screen.findByText('代码评审')
    expect(card('退役组织智能体').textContent).toContain('已下架')
    expect(card('代码评审').textContent).toContain('上架')
    fireEvent.click(within(card('代码评审')).getByRole('button', { name: '下架' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(`${ORG_ROOT}/code-reviewer/enabled`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: false }),
      })
    })
    fireEvent.click(within(card('退役组织智能体')).getByRole('button', { name: '重新上架' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(`${ORG_ROOT}/retired-org/enabled`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: true }),
      })
    })
    expect(mockRequest).not.toHaveBeenCalledWith('/api/server/admin/agents/code-reviewer', expect.objectContaining({ method: 'DELETE' }))
    expect(mockRequest).not.toHaveBeenCalledWith('/api/server/admin/agents/retired-org/enable', expect.objectContaining({ method: 'POST' }))
  })

  it('服务端没有的端点(编辑)对 org 行禁用并给文案;上传新版已放开(2026-10-23)', async () => {
    render(<Agents />)
    await screen.findByText('代码评审')
    const org = within(card('代码评审'))
    const edit = org.getByRole('button', { name: '编辑' })
    expect(edit, 'org 行的「编辑」必须禁用(服务端无该端点)').toBeDisabled()
    expect(edit.getAttribute('title')).toBeTruthy()
    // 组织行「上传新版」:服务端新增 POST /agent-presets/:name/archive
    // (AdminPublish ⇒ 发布即已审核)。修订前这里被禁用,是「已上架内容无法更新」
    // 在智能体侧的同一处根因。
    expect(org.getByRole('button', { name: '上传新版' })).toBeEnabled()
    expect(card('代码评审').textContent).toContain('组织共享智能体')
    const market = within(card('PPT 生成'))
    expect(market.getByRole('button', { name: '编辑' })).toBeEnabled()
    expect(market.getByRole('button', { name: '上传新版' })).toBeEnabled()
  })

  it('org 行上传新版打 /agent-presets/:name/archive，body 只有 archive（版本以包内为准）', async () => {
    render(<Agents />)
    await screen.findByText('代码评审')
    fireEvent.click(within(card('代码评审')).getByRole('button', { name: '上传新版' }))
    const dialog = within(await screen.findByRole('dialog'))
    // 组织行的版本来自包内 preset.yml ⇒ 不渲染版本输入,body 不带 version 键。
    expect(dialog.queryByLabelText(/版本/)).toBeNull()
    expect(dialog.getAllByText(/版本以包内 preset\.yml 为准/).length).toBeGreaterThan(0)
    const file = new File(['x'], 'agent.zip', { type: 'application/zip' })
    const input = document.querySelector('input[type="file"]')!
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)
    fireEvent.click(dialog.getByRole('button', { name: '发布' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        `${ORG_ROOT}/code-reviewer/archive`,
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ archive: 'eA==' }) }),
      )
    })
    expect(mockRequest).not.toHaveBeenCalledWith('/api/server/admin/agents/code-reviewer/archive', expect.anything())
  })

  it('已下架的市场行「上传新版」禁用并说明原因（不再点完才吃 409）', async () => {
    render(<Agents />)
    await screen.findByText('已下架市场智能体')
    const btn = within(card('已下架市场智能体')).getByRole('button', { name: '上传新版' })
    expect(btn).toBeDisabled()
    expect(btn.getAttribute('title')).toBe(DELISTED_UPLOAD_HINT)
    // 禁用控件不派发鼠标事件 ⇒ 原因同时挂在它的外层 span 上。
    expect(within(card('已下架市场智能体')).getAllByTitle(DELISTED_UPLOAD_HINT)).toHaveLength(2)
    // 已上架的市场行与组织行都不受影响。
    expect(within(card('PPT 生成')).getByRole('button', { name: '上传新版' })).toBeEnabled()
    expect(within(card('代码评审')).getByRole('button', { name: '上传新版' })).toBeEnabled()
    // 下架的**组织**行同样禁用:发布内核的下架冻结没有渠道例外(409 APP_DELISTED)。
    const orgOff = within(card('退役组织智能体')).getByRole('button', { name: '上传新版' })
    expect(orgOff).toBeDisabled()
    expect(orgOff.getAttribute('title')).toBe(DELISTED_UPLOAD_HINT)
  })

  it('归属显示与转移预填用 apps.owner(不是本行上传者 author)', async () => {
    render(<Agents />)
    await screen.findByText('代码评审')
    expect(card('代码评审').textContent).toContain('归属 alice')
    expect(card('代码评审').textContent).not.toContain('归属 bob')
    fireEvent.click(within(card('代码评审')).getByRole('button', { name: '归属' }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('combobox'))
    // 候选列表走 Popover portal(在 dialog 子树之外),按整页查。
    const marker = await screen.findByText('当前归属')
    expect(marker.closest('[role="option"]')?.textContent).toContain('alice')
  })
})

// ---------------------------------------------------------------------------
// D 系列显示修复(2026-10-26):展示名(display_name)是卡片与弹窗标题的唯一来源
// ---------------------------------------------------------------------------
describe('Agents 智能体市场页 · 展示名(D 系列)', () => {
  it('卡片主标题用 display_name,目录名作副标题', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    const cardEl = card('PPT 生成')
    expect(cardEl.textContent).toContain('ppt-gen') // 目录名降为副标题
    // 展示名与目录名不同的行才渲染副标题;这里各出现一次。
    expect(screen.getAllByText('PPT 生成')).toHaveLength(1)
  })

  it('转移归属弹窗用展示名而不是 slug', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '归属' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('将「PPT 生成」')
  })

  it('上传新版弹窗标题用展示名', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '上传新版' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('上传新版 · PPT 生成')
  })

  it('编辑弹窗回填展示名并随 PUT 提交 title(可编辑展示名)', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '编辑' }))
    const dialog = within(await screen.findByRole('dialog'))
    const input = dialog.getByLabelText('展示名')
    expect((input as HTMLInputElement).value).toBe('PPT 生成')
    fireEvent.change(input, { target: { value: '演示文稿生成器' } })
    fireEvent.click(dialog.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        '/api/server/admin/agents/ppt-gen',
        expect.objectContaining({ method: 'PUT', body: expect.stringContaining('"title":"演示文稿生成器"') }),
      )
    })
  })
})

// ---------------------------------------------------------------------------
// F-48 / F-21 / F-49 / F-50（2026-10-26）：权限门、下架确认、来源术语
// ---------------------------------------------------------------------------
afterEach(() => setCurrentAdmin(null))

describe('Agents 智能体市场页 · 权限门与文案（F-48 / F-21 / F-49 / F-50）', () => {
  it('F-48 正向夹具:持有 market:write/capability:write 时写入口可见', async () => {
    setCurrentAdmin({
      role: 'super_admin',
      permissions: ['market:read', 'market:write', 'capability:read', 'capability:write'],
    })
    render(<Agents />)
    await screen.findByText('PPT 生成')
    expect(screen.getByRole('button', { name: '上架智能体' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '锁定管理' })).toBeInTheDocument()
    const cardEl = within(card('PPT 生成'))
    for (const name of ['预览', '上传新版', '编辑', '归属', '授权', '下架']) {
      expect(cardEl.getByRole('button', { name }), `缺少写入口：${name}`).toBeInTheDocument()
    }
  })

  it('F-48 只读:没有写权限时不显示写按钮,也不发写请求', async () => {
    setCurrentAdmin({ role: 'super_admin', permissions: ['market:read', 'capability:read'] })
    render(<Agents />)
    await screen.findByText('PPT 生成')
    expect(screen.queryByRole('button', { name: '上架智能体' })).toBeNull()
    expect(screen.queryByRole('button', { name: '锁定管理' })).toBeNull()
    const cardEl = within(card('PPT 生成'))
    expect(cardEl.queryByRole('button', { name: '编辑' })).toBeNull()
    expect(cardEl.queryByRole('button', { name: '下架' })).toBeNull()
    expect(cardEl.queryByRole('button', { name: '归属' })).toBeNull()
    expect(cardEl.getByRole('button', { name: '预览' })).toBeInTheDocument()
    for (const call of mockRequest.mock.calls) {
      const init = call[1] as RequestInit | undefined
      expect(init?.method ?? 'GET').toBe('GET')
    }
  })

  it('F-21/F-49 下架确认:与技能页同一份「可恢复」文案', async () => {
    render(<Agents />)
    await screen.findByText('PPT 生成')
    confirmSpy.mockClear()
    fireEvent.click(within(card('PPT 生成')).getByRole('button', { name: '下架' }))
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('可恢复'))
    })
    expect(confirmSpy.mock.calls[0]![0] as string).toContain('下架不是删除')
  })

  it('F-50 来源术语:org 行的徽章与客户端一致，叫「组织」而不是「员工上传」', async () => {
    render(<Agents />)
    await screen.findByText('代码评审')
    const orgCardEl = within(card('代码评审'))
    expect(orgCardEl.getByText('组织')).toBeInTheDocument()
    expect(orgCardEl.queryByText('员工上传')).toBeNull()
  })
})

// AUDIT-2026-12-08 F-3：组织行读取失败不得静默吞掉（组织智能体会凭空消失）。
describe('Agents 组织行读取失败（F-3）', () => {
  it('市场行照常显示，同时给出"列表不完整"的横幅与重试', async () => {
    mockRequest.mockImplementation(async (path: string) => {
      if (path === '/api/server/admin/capabilities/approvals?status=approved&type=agent') throw new Error('审批读取超时')
      if (path === '/api/server/admin/agents') return { agents: MARKET_AGENTS }
      return {}
    })
    render(<Agents />)
    await screen.findByText('PPT 生成')
    expect(screen.getByText(/组织智能体读取失败.*审批读取超时/)).toBeInTheDocument()
    expect(screen.queryByText('代码评审')).toBeNull()

    mockRows()
    fireEvent.click(screen.getByRole('button', { name: '重新读取组织智能体' }))
    await screen.findByText('代码评审')
    expect(screen.queryByText(/组织智能体读取失败/)).toBeNull()
  })
})
