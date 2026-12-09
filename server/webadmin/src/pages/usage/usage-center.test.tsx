import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { request } from '../../api'
import { setCurrentAdmin } from '../../lib/rbac'
import { rangePreset, monthRange } from '../../lib/format'
import Overview from './Overview'
import Departments from './Departments'
import Members from './Members'
import MemberDetail from './MemberDetail'
import Models from './Models'
import Logs from './Logs'
import Balance from './Balance'
import { ROUTER_FUTURE } from '@/lib/router-future'

// 图表懒加载(VChart)在 jsdom 无 canvas:统一 mock 为占位
vi.mock('../../components/chart-lazy', () => ({
  ChartLazy: () => <div data-testid="chart-mock" />,
}))

const mockRequest = vi.mocked(request)

const USERS = [
  { id: 1, username: 'alice', display_name: '', role: 'user', status: 1, is_admin: false, balance_money: 88.5, balance_activated: true, monthly_usage: 1000, monthly_cost: 12.34, groups: ['研发部'] },
  { id: 2, username: 'bob', display_name: 'Bob', role: 'user', status: 1, is_admin: false, balance_money: 0, balance_activated: false, monthly_usage: 90000, monthly_cost: 3.21, groups: [] },
  { id: 3, username: 'boss', display_name: '', role: 'super_admin', status: 1, is_admin: true, balance_money: 0, balance_activated: false, monthly_usage: 0, monthly_cost: 0, groups: [] },
]

const DEPTS = [
  { id: 1, name: '研发部', parent_id: 2, leader_name: 'alice', member_count: 2 },
  { id: 2, name: '全员', parent_id: 0, leader_name: '', member_count: 3 },
]

const usageRow = (label: string, cost: number, requests = 1, pt = 100, ct = 50) => ({
  label, prompt_tokens: pt, completion_tokens: ct, requests,
  embed_requests: 0, embed_tokens: 0, cache_tokens: 0, cost,
})

beforeEach(() => {
  mockRequest.mockReset()
  mockRequest.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/server/admin/usage/overview')) {
      return {
        range: { cost: 20, tokens: 300, requests: 3 },
        month: { cost: 100, tokens: 1000, requests: 10 },
        today: { cost: 5, tokens: 60, requests: 1 },
        trend: [usageRow('2026-09-01', 12), usageRow('2026-09-02', 8)],
        top_models: [usageRow('deepseek-chat', 18), usageRow('gpt-4o', 2)],
      }
    }
    if (path === '/api/server/admin/providers') return { providers: [{ id: 1, name: 'DeepSeek', base_url: 'https://api.deepseek.com', enabled: true }] }
    if (path.startsWith('/api/server/admin/providers/1/balance')) {
      return { supported: true, is_available: true, fetched_at: '2026-09-02T10:00:00Z', infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] }
    }
    if (path === '/api/server/admin/departments') return { departments: DEPTS }
    if (path.startsWith('/api/server/admin/usage?group=dept')) return { rows: [usageRow('研发部', 15.55, 5), usageRow('全员', 15.55, 5)] }
    if (path.startsWith('/api/server/admin/usage?group=day')) return { rows: [usageRow('2026-09-01', 1), usageRow('2026-09-02', 2)] }
    if (path.startsWith('/api/server/admin/usage?group=user')) return { rows: [usageRow('alice', 12.34, 5), usageRow('bob', 3.21, 2)] }
    if (path.startsWith('/api/server/admin/usage?group=model')) return { rows: [usageRow('deepseek-chat', 14), usageRow('embed-model', 1, 1, 10, 0)] }
    if (path.startsWith('/api/server/admin/usage?group=provider')) return { rows: [usageRow('DeepSeek', 14), usageRow('(未配置渠道)', 1)] }
    if (path.startsWith('/api/server/admin/usage/requests')) return { rows: [{ id: 9, time: '2026-09-02T10:00:00Z', user_id: 1, username: 'alice', model: 'deepseek-chat', kind: 'chat', prompt_tokens: 100, completion_tokens: 50, cache_tokens: 0, cost: 0.12 }], total: 1, page: 1, size: 20, kind: '' }
    if (path === '/api/server/admin/models') return { models: [{ id: 1, name: 'deepseek-chat', provider_id: 1, display_name: '', default_params: '{}', input_price_per_1m: 2, output_price_per_1m: 8, cache_input_price_per_1m: null, offpeak_discount: null }, { id: 2, name: 'embed-model', provider_id: 1, display_name: '', default_params: '{}', input_price_per_1m: null, output_price_per_1m: null, cache_input_price_per_1m: null, offpeak_discount: null }] }
    if (path === '/api/server/admin/gateway') return { default_model: 'deepseek-chat', rate_limit: '60', peak_windows: '', server_base_url: '' }
    if (path === '/api/server/admin/balance') {
      return {
        settings: { enabled: true, monthly_amount: 100, monthly_mode: 'add' },
        last_grant: { month: '202609', mode: 'add', amount: 100, affected: 2 },
        month_grant: { month: '202609', mode: 'add', amount: 100, affected: 2 },
        status: { month: '202609', eligible: 3, granted: 2, pending: 1, activated: 1 },
        users: 3,
        total_balance: 88.5,
      }
    }
    if (path.includes('/balance/ledger')) return { items: [], total: 0, ledger_sum: 88.5, balance_money: 88.5 }
    if (path.startsWith('/api/server/admin/users')) return { users: USERS, total: 3 }
    return {}
  })
})

function renderAt(path: string, ui: React.ReactNode, routePath?: string) {
  return render(
    <MemoryRouter future={ROUTER_FUTURE} initialEntries={[path]}>
      <Routes>
        <Route path={routePath ?? path} element={ui} />
      </Routes>
    </MemoryRouter>,
  )
}

// 权限快照是 lib/rbac 的模块级状态：本文件里凡显式 setCurrentAdmin 的用例都必须复位，
// 否则会渗到同文件后面的用例（渲染成"另一个角色"的视角）。
afterEach(() => setCurrentAdmin(null))

describe('用量中心 · 总览', () => {
  it('渲染渠道余额卡、KPI 行、趋势与模型 TOP', async () => {
    renderAt('/usage', <Overview />)
    expect(await screen.findByText('上游账户余额')).toBeInTheDocument()
    expect(await screen.findByText('110.00')).toBeInTheDocument() // DeepSeek 余额
    expect(await screen.findByText('赠金 10.00')).toBeInTheDocument()
    expect(screen.getByTestId('overview-kpis')).toBeInTheDocument()
    expect(await screen.findByText('本月消耗')).toBeInTheDocument()
    expect(await screen.findByText('今日消耗')).toBeInTheDocument()
    expect(screen.getByText('消耗趋势')).toBeInTheDocument()
    expect(screen.getByText('模型消耗 TOP 10')).toBeInTheDocument()
    expect(screen.getAllByTestId('chart-mock').length).toBeGreaterThanOrEqual(2)
  })

  // 审计 2026-09-12 P1-1(回归):预设按钮曾 `setFrom/setTo` 后同步调
  // **上一次渲染**的 onQuery 闭包 → 请求打到旧区间,而 KPI 标签(`desc={from} ~ {to}`)
  // 用新值渲染。断言「点预设后最新请求的 from == 输入框当前值」。
  it('预设按钮(近7天/近30天/本月)用新区间取数:请求参数 == 输入框值', async () => {
    renderAt('/usage', <Overview />)
    await screen.findByTestId('overview-kpis')

    const overviewCalls = () => mockRequest.mock.calls
      .map((c) => String(c[0]))
      .filter((p) => p.includes('/usage/overview'))
    // ES2020 目标(tsconfig lib 无 ES2022),不用 Array.prototype.at。
    const latestOverviewCall = () => {
      const calls = overviewCalls()
      return calls[calls.length - 1]
    }
    const inputFrom = () => (screen.getByLabelText('起始日期') as HTMLInputElement).value
    const inputTo = () => (screen.getByLabelText('结束日期') as HTMLInputElement).value

    for (const [label, days] of [['近7天', 7], ['近30天', 30]] as const) {
      const expected = rangePreset(days)
      fireEvent.click(screen.getByRole('button', { name: label }))
      await waitFor(() => {
        // 改前:latest 恒等于点击**之前**的区间(闭包读到旧 state) → 断言红。
        expect(latestOverviewCall()).toContain(`from=${expected.from}&to=${expected.to}`)
      })
      expect(inputFrom()).toBe(expected.from)
      expect(inputTo()).toBe(expected.to)
      expect(latestOverviewCall()).toContain(`from=${inputFrom()}&to=${inputTo()}`)
    }

    const month = monthRange()
    fireEvent.click(screen.getByRole('button', { name: '本月' }))
    await waitFor(() => {
      expect(latestOverviewCall()).toContain(`from=${month.from}&to=${month.to}`)
    })
    expect(inputFrom()).toBe(month.from)
  })

  it('「查询」按钮用输入框当前值取数', async () => {
    renderAt('/usage', <Overview />)
    await screen.findByTestId('overview-kpis')
    fireEvent.change(screen.getByLabelText('起始日期'), { target: { value: '2026-01-05' } })
    fireEvent.change(screen.getByLabelText('结束日期'), { target: { value: '2026-02-06' } })
    fireEvent.click(screen.getByRole('button', { name: '查询' }))
    await waitFor(() => {
      const calls = mockRequest.mock.calls.map((c) => String(c[0])).filter((p) => p.includes('/usage/overview'))
      expect(calls[calls.length - 1]).toContain('from=2026-01-05&to=2026-02-06')
    })
  })
})

// AUDIT-2026-12-08 F-6：上游余额是逐个上游的实时外呼（服务端有 60s 缓存），此前每次改
// 日期区间都对每个上游查一次；余额与日期区间无关。
describe('用量中心 · 总览余额（F-6）', () => {
  const balancePaths = () => mockRequest.mock.calls
    .map((c) => String(c[0]))
    .filter((p) => p.startsWith('/api/server/admin/providers/1/balance'))
  const balanceCalls = () => balancePaths().length

  it('只在挂载时查一次余额；改区间查询不再外呼，手动「刷新」才重查', async () => {
    renderAt('/usage', <Overview />)
    expect(await screen.findByText('110.00')).toBeInTheDocument()
    expect(balanceCalls()).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: '近30天' }))
    fireEvent.change(screen.getByLabelText('起始日期'), { target: { value: '2026-01-05' } })
    fireEvent.click(screen.getByRole('button', { name: '查询' }))
    await waitFor(() => {
      const calls = mockRequest.mock.calls.map((c) => String(c[0])).filter((p) => p.includes('/usage/overview'))
      expect(calls[calls.length - 1]).toContain('from=2026-01-05')
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(balanceCalls()).toBe(1)
    expect(screen.getByText('110.00')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))
    await waitFor(() => expect(balanceCalls()).toBe(2))
  })

  // F-6 收尾：服务端 balance.go 对同一上游有 60s 缓存，只有 ?refresh=1 才回源。
  // 首屏/普通加载继续走缓存（不带参数）；手动「刷新」必须带 refresh=1，
  // 否则按钮只是把 60s 内的缓存旧值再渲染一遍。
  it('「刷新」按钮的余额请求带 refresh=1 绕过服务端缓存；首屏加载不带', async () => {
    renderAt('/usage', <Overview />)
    expect(await screen.findByText('110.00')).toBeInTheDocument()
    expect(balancePaths()[0]).toBe('/api/server/admin/providers/1/balance')

    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))
    await waitFor(() => expect(balanceCalls()).toBe(2))
    expect(balancePaths()[1]).toBe('/api/server/admin/providers/1/balance?refresh=1')
  })
})

describe('用量中心 · 部门用量', () => {
  it('持有 dept:read 时必须请求组织树并渲染成员列(正向夹具)', async () => {
    // 第三十二轮 FIX-47 子泳道 B：本用例是 auditor-access.test.tsx 那条负例
    //（「不请求需要 dept:read 的组织树」）的**另一半**。
    //
    // 为什么必须有这一半：`hasPermission` 在实参匹配不上任何权限点（例如把
    // `PERM_DEPT_READ` 就地写成行内字面量 `'dept:raed'`）时对**所有角色**恒 false，
    // 而负例在 `canReadDepts === false` 时照样通过 —— "取值在夹具里不存在"与
    // "实现正确"无法区分（第三十一轮 AD2 真跑：变异后 pages/usage 5 files / 28 tests
    // 全绿）。这里**显式授予 dept:read**，断言请求真的发出、且只有组织树才有的
    // 「成员」列真的渲染 —— 实参写错任何一处，本用例当场红。
    setCurrentAdmin({ role: 'super_admin', permissions: ['dept:read', 'usage:read'] })
    renderAt('/usage', <Departments />)
    await screen.findByText('研发部')

    const paths = mockRequest.mock.calls.map(([p]) => String(p))
    expect(paths).toContain('/api/server/admin/departments')
    expect(screen.getAllByRole('columnheader', { name: '成员' }).length).toBeGreaterThan(0)
    // 也不该出现"没有 dept:read"的说明（那是没权限时的文案）。
    expect(screen.queryByText(/没有组织架构读取权限/)).toBeNull()
  })

  it('渲染部门表与部门详情下钻', async () => {
    renderAt('/usage', <Departments />)
    expect(await screen.findByText('研发部')).toBeInTheDocument()
    // 区间费用(部门预算已下线,列只剩区间费用与成员数)
    expect((await screen.findAllByText('¥15.55')).length).toBeGreaterThanOrEqual(1)
    // 点击部门行 → 详情(成员排行 + 模型花费)
    fireEvent.click(screen.getByText('研发部'))
    expect(await screen.findByText('成员消费排行')).toBeInTheDocument()
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(await screen.findByText('模型花费')).toBeInTheDocument()
    expect(screen.getByText('导出 CSV')).toBeInTheDocument()
  })
})

describe('用量中心 · 成员用量', () => {
  it('渲染成员表并链接到个人详情', async () => {
    renderAt('/usage/members', <Members />)
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(screen.getByText('Bob')).toBeInTheDocument()
    expect(screen.getByText('研发部')).toBeInTheDocument() // 部门列
    expect(screen.getByText('¥12.34')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /alice/ })).toHaveAttribute('href', '/usage/members/alice')
    // 账户余额列(alice 88.5 / bob 未开通;配额已下线)
    expect(screen.getByText('¥88.50')).toBeInTheDocument()
    expect(screen.getByText('未开通')).toBeInTheDocument()
    // P3: 员工数不再假设「仅一名超管」——3 个账号 1 个超管 → 2 名员工
    expect(screen.getByText('共 2 名员工')).toBeInTheDocument()
  })

  it('个人详情:徽章 + 趋势 + 模型构成 + 最近请求', async () => {
    renderAt('/usage/members/alice', <MemberDetail />, '/usage/members/:username')
    expect(await screen.findByText('成员用量 · alice')).toBeInTheDocument()
    expect(await screen.findByText(/本月消耗/)).toBeInTheDocument()
    expect(await screen.findByText('模型构成')).toBeInTheDocument()
    expect((await screen.findAllByText('deepseek-chat')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('最近请求')).toBeInTheDocument()
    expect(screen.getByText(/2026-09-02 10:00:00/)).toBeInTheDocument()
    expect(screen.getAllByTestId('chart-mock').length).toBeGreaterThanOrEqual(1)
    // 徽章用账户余额(配额已下线)
    expect(screen.getByText('账户余额 ¥88.50')).toBeInTheDocument()
  })
})

describe('用量中心 · 模型分析', () => {
  it('渲染模型单价列、渠道消耗与占比图', async () => {
    renderAt('/usage', <Models />)
    expect(await screen.findByText('模型明细')).toBeInTheDocument()
    expect(await screen.findByText('deepseek-chat')).toBeInTheDocument()
    expect(await screen.findByText(/2\.00 \/ 8\.00/)).toBeInTheDocument() // 单价
    expect(await screen.findByText('未定价')).toBeInTheDocument() // embed-model
    expect(await screen.findByText('渠道消耗')).toBeInTheDocument()
    expect(screen.getByText('(未配置渠道)')).toBeInTheDocument()
    expect(screen.getByText('金额占比')).toBeInTheDocument()
  })
})

describe('用量中心 · 请求日志', () => {
  it('渲染统计徽标、过滤条件与明细分页', async () => {
    renderAt('/usage', <Logs />)
    expect(await screen.findByText(/区间请求/)).toBeInTheDocument()
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(await screen.findByText('deepseek-chat')).toBeInTheDocument()
    expect(screen.getByText(/共 1 条/)).toBeInTheDocument()
    // 过滤条件存在
    expect(screen.getByText('过滤条件')).toBeInTheDocument()
    expect(screen.getByText('导出 CSV')).toBeInTheDocument()
  })
})

// AUDIT-2026-12-08 F-7：导出没有错误处理与 busy 锁、用的是**未提交**的筛选值、超过
// 5000 行静默截断；翻页还串行重拉一次与页码无关的日聚合。
describe('用量中心 · 请求日志（F-7）', () => {
  const reqRow = (id: number) => ({ id, time: '2026-09-02T10:00:00Z', user_id: 1, username: 'alice', model: 'deepseek-chat', kind: 'chat', prompt_tokens: 1, completion_tokens: 1, cache_tokens: 0, cost: 0.01 })
  const calls = () => mockRequest.mock.calls.map((c) => String(c[0]))
  let restore: (() => void) | null = null
  beforeEach(() => {
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    ;(URL as any).createObjectURL = () => 'blob:test'
    ;(URL as any).revokeObjectURL = () => {}
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    restore = () => { (URL as any).createObjectURL = origCreate; (URL as any).revokeObjectURL = origRevoke; click.mockRestore() }
  })
  afterEach(() => { restore?.(); restore = null })

  it('导出用已应用查询的快照（输入框里未点「查询」的值不进导出）', async () => {
    renderAt('/usage', <Logs />)
    expect(await screen.findByText(/共 1 条/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }))
    await waitFor(() => expect(calls().some((p) => p.includes('/usage/requests') && p.includes('size=100'))).toBe(true))
    const exportCalls = calls().filter((p) => p.includes('/usage/requests') && p.includes('size=100'))
    for (const p of exportCalls) expect(p).not.toContain('username=bob')
  })

  it('导出失败给出错误提示（不是未处理的 Promise 拒绝）', async () => {
    const base = mockRequest.getMockImplementation()!
    mockRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (String(path).includes('/usage/requests') && String(path).includes('size=100')) throw new Error('导出接口超时')
      return base(path, init)
    })
    renderAt('/usage', <Logs />)
    expect(await screen.findByText(/共 1 条/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }))
    expect(await screen.findByText(/导出失败.*导出接口超时/)).toBeInTheDocument()
  })

  it('导出进行中按钮锁定，重复点击不重复导出', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const base = mockRequest.getMockImplementation()!
    mockRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (String(path).includes('/usage/requests') && String(path).includes('size=100')) { await gate; return { rows: [reqRow(1)], total: 1 } }
      return base(path, init)
    })
    renderAt('/usage', <Logs />)
    expect(await screen.findByText(/共 1 条/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /导出中/ })).toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: /导出中/ }))
    release()
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 CSV' })).not.toBeDisabled())
    expect(calls().filter((p) => p.includes('/usage/requests') && p.includes('size=100')).length).toBe(1)
  })

  it('超过 5000 行时明示截断', async () => {
    const full = Array.from({ length: 100 }, (_, i) => reqRow(i))
    const base = mockRequest.getMockImplementation()!
    mockRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (String(path).includes('/usage/requests')) return { rows: String(path).includes('size=100') ? full : full.slice(0, 20), total: 6000 }
      return base(path, init)
    })
    renderAt('/usage', <Logs />)
    expect(await screen.findByText(/共 6000 条/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }))
    expect(await screen.findByText(/仅导出前 5000 行.*共 6000 条/)).toBeInTheDocument()
  })

  it('翻页只拉明细，不重拉日聚合；翻页沿用已应用的筛选值', async () => {
    const base = mockRequest.getMockImplementation()!
    mockRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (String(path).includes('/usage/requests')) return { rows: [reqRow(1)], total: 40 }
      return base(path, init)
    })
    renderAt('/usage', <Logs />)
    expect(await screen.findByText(/共 40 条/)).toBeInTheDocument()
    const aggBefore = calls().filter((p) => p.includes('/usage?group=day')).length
    expect(aggBefore).toBe(1)
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    await waitFor(() => expect(calls().some((p) => p.includes('/usage/requests') && p.includes('page=2'))).toBe(true))
    const page2 = calls().filter((p) => p.includes('/usage/requests') && p.includes('page=2'))
    expect(page2[0]).not.toContain('username=bob')
    await new Promise((r) => setTimeout(r, 20))
    expect(calls().filter((p) => p.includes('/usage?group=day')).length).toBe(aggBefore)
  })
})

describe('用量中心 · 余额', () => {
  it('策略未落地时写面禁用(即使员工表已加载完)', async () => {
    // 2026-09-17 审计 F1 复现：闸门若挂在**员工列表**的 loading 上，`/users` 先回来、
    // `/balance` 还在飞时写面就解锁，而 draft 仍是空串 ⇒ 点保存会 PUT
    // monthly_amount=0（误清空）。所以断言点必须在"员工表已落地"之后。
    let releaseBalance!: () => void
    const gate = new Promise<void>((resolve) => { releaseBalance = resolve })
    const base = mockRequest.getMockImplementation()!
    mockRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/server/admin/balance' && (init?.method ?? 'GET') === 'GET') await gate
      return base(path, init)
    })
    renderAt('/usage', <Balance />)
    // 员工表先落地（这曾经是"写面解锁"的充要条件）。
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /保存/ })).toBeDisabled()
    expect(screen.getByLabelText('每人每月额度(元)')).toBeDisabled()
    expect(screen.getByText(/发放策略加载中/)).toBeInTheDocument()
    releaseBalance()
    await waitFor(() => expect(screen.getByRole('button', { name: /保存/ })).toBeEnabled())
    expect(screen.queryByText(/发放策略加载中/)).toBeNull()
  })

  it('策略加载失败时写面保持锁定并说明原因(不再静默吞错)', async () => {
    const base = mockRequest.getMockImplementation()!
    mockRequest.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/server/admin/balance' && (init?.method ?? 'GET') === 'GET') {
        throw new Error('balance unavailable')
      }
      return base(path, init)
    })
    renderAt('/usage', <Balance />)
    expect(await screen.findByText(/发放策略加载失败/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /保存/ })).toBeDisabled()
  })

  it('展示发放策略与员工余额,调整弹窗实时预览并提交', async () => {
    renderAt('/usage', <Balance />)
    // 发放策略卡：标题在数据落地前就渲染（Balance.tsx 静态 CardTitle），额度值必须自己等。
    await waitFor(() => expect((screen.getByLabelText('每人每月额度(元)') as HTMLInputElement).value).toBe('100'))
    // 员工余额表(过滤掉 super_admin)
    expect(await screen.findByText('alice')).toBeInTheDocument()
    expect(screen.queryByText('boss')).not.toBeInTheDocument()
    expect(await screen.findByText('未开通')).toBeInTheDocument()
    // 调整弹窗:预览 + 提交
    fireEvent.click(screen.getAllByRole('button', { name: /调整/ })[0]!)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeInTheDocument()
    const amountInput = dialog.querySelector('input[inputmode="decimal"]')
    fireEvent.change(amountInput!, { target: { value: '20' } })
    expect(await screen.findByText('¥108.50')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /确认/ }))
    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith(
      '/api/server/admin/users/1/balance',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('"mode":"add"') }),
    ))
  })
})
