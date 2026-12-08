// @vitest-environment jsdom
/**
 * AUDIT-2026-12-08 C-7：账户卡每 10s 拉 auth/state + account/usage，并**无条件**
 * `setAuth` / `setUsage`（每次都是新对象）⇒ 内容不变也整卡重渲染；窗口隐藏时照样轮询。
 *
 * 判据：
 *   1. 轮询结果与上一轮相同 ⇒ 不产生新的 React 提交（Profiler 计数）；
 *   2. `document.hidden` 时不发请求；重新可见立刻补一次。
 *
 * 判别力：去掉判等 ⇒ ①红；去掉 hidden 闸 ⇒ ②红。
 */
import { Profiler, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountCard } from '../src/client/AccountCard.tsx'
import { setActiveLocale } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Tooltip: (props: { children: unknown }) => props.children,
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SERVER = 'https://gw.example'
const identity = JSON.stringify([SERVER, 'alice'])

const replies: Record<string, unknown> = {
  '/api/zeokeel/auth/state': { loggedIn: true, username: 'alice', serverURL: SERVER, identity },
  '/api/zeokeel/account/usage': {
    data: { balance_money: 11, balance_activated: true, balance_enabled: true, balance_monthly: 0, balance_mode: 'add', is_admin: false, monthly_usage: 0, monthly_cost: 3.5, today_usage: 0, today_cost: 0, yesterday_usage: 0, yesterday_cost: 0, total_usage: 0, total_cost: 0 },
    fetchedAt: 1,
    state: 'idle',
    error: null,
    identity,
  },
}

let container: HTMLDivElement
let footArea: HTMLDivElement
let root: Root
let fetchMock: ReturnType<typeof vi.fn>
let commits = 0

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
}

beforeEach(async () => {
  setActiveLocale('zh')
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  setHidden(false)
  fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
    const body = replies[String(input)]
    if (body === undefined) throw new Error(`unrouted request: ${String(input)}`)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  footArea = document.createElement('div')
  footArea.className = 'spec_footArea'
  document.body.appendChild(footArea)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  commits = 0
  await act(async () => {
    root.render(<Profiler id="card" onRender={() => { commits += 1 }}><AccountCard wide /></Profiler>)
  })
  // 首轮取数落地。
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  footArea.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setHidden(false)
})

async function pollOnce(): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(10_000) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

describe('账户卡轮询（C-7）', () => {
  it('内容不变的轮询不产生新的提交', async () => {
    expect(footArea.textContent).toContain('alice')
    const settled = commits
    const calls = fetchMock.mock.calls.length
    for (let index = 0; index < 3; index += 1) await pollOnce()
    expect(fetchMock.mock.calls.length).toBe(calls + 6)
    expect(commits).toBe(settled)
  })

  it('页面隐藏时不轮询，重新可见立即补一次', async () => {
    const calls = fetchMock.mock.calls.length
    setHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    for (let index = 0; index < 3; index += 1) await pollOnce()
    expect(fetchMock.mock.calls.length).toBe(calls)
    setHidden(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(fetchMock.mock.calls.length).toBe(calls + 2)
  })
})
