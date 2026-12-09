/**
 * B-2 服务端心跳格式回归（AUDIT-2026-12-08，2026-12-09 修复补测）。
 *
 * 缺陷面：`src/index.ts` 的 `/api/zeokeel/browser/stream` 曾用注释帧 `': ping'` 做心跳；
 * EventSource 收到注释**不触发任何事件**，页面因此永远判"流已静默"并每 1.5 s 轮询
 * `/state` + `/ops`。2026-12-08 的 B-2 修复把心跳改成**具名**事件，但当时新增的用例
 * 只用假 EventSource 手动 emit，没有任何测试请求真实 `/stream` 路由 —— 把这行改回
 * 注释帧，全包用例仍然全绿（2026-12-09 审计 L2 报告的判别力缺口）。
 *
 * 本文件用**真实 `apply()` + 真实路由 handler**（沿用 `audit-r7-write-proof.spec.ts`
 * 的挂载方式）锁定：首个心跳必须是 `event: ping\ndata: {}\n\n`、周期 = `SSE_HEARTBEAT_MS`、
 * 且响应 close 后不再写（未闭合的响应被持续写入会泄漏内存/日志）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import { SSE_HEARTBEAT_MS } from '../src/shell-pages.ts'

interface Route {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
}

let home: string
let routes: Route[]

function mount(): void {
  routes = []
  const ctx = {
    get: () => undefined,
    on: () => () => {},
    effect: (fn: () => unknown) => {
      const disposer = fn()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    webServer: {
      port: 3080,
      register: (route: Route) => { routes.push(route); return () => {} },
    },
  }
  apply(ctx as never, {})
}

/** `guard()` 放行的那一组头（浏览器同源标记 + 回环 Host + 回环 socket）。 */
function streamRequest(): IncomingMessage {
  return {
    method: 'GET',
    url: '/api/zeokeel/browser/stream',
    headers: {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
      'sec-fetch-site': 'same-origin',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage
}

/** 只实现 SSE 路由用到的那一刀：writeHead / write / on('close')。 */
function streamResponse(): { res: ServerResponse, writes: string[], headers: Record<string, unknown>, close: () => void } {
  const writes: string[] = []
  const headers: Record<string, unknown> = {}
  let closeHandler: (() => void) | undefined
  const res = {
    writeHead: (status: number, header?: Record<string, unknown>) => {
      headers[':status'] = status
      Object.assign(headers, header ?? {})
    },
    write: (chunk: string | Buffer) => { writes.push(String(chunk)); return true },
    on: (event: string, fn: () => void) => { if (event === 'close') closeHandler = fn },
    once: () => {},
    end: () => {},
  } as unknown as ServerResponse
  return { res, writes, headers, close: () => closeHandler?.() }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'zeokeel-browser-sse-'))
  vi.stubEnv('DSH_HOME', home)
  // 只假 setInterval/clearInterval：心跳由它们驱动，setTimeout 等保持真实（apply()
  // 期间 runtime 的其它定时器行为与线上一致）。
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  mount()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe('B-2 服务端心跳：具名事件 + 周期 + close 停机', () => {
  it('/stream 先发 retry，之后每个 SSE_HEARTBEAT_MS 推一条 event: ping（注释帧会让页面永久判死）', () => {
    const handler = routes.find((route) => route.kind === 'exact' && route.path === '/api/zeokeel/browser/stream')?.handler
    expect(handler).toBeDefined()
    const { res, writes, headers, close } = streamResponse()
    handler?.(streamRequest(), res)

    expect(headers[':status']).toBe(200)
    expect(headers['Content-Type']).toBe('text/event-stream')
    expect(writes).toEqual(['retry: 1500\n\n'])

    // 间隔未到：不写心跳（避免变成每 tick 一发的忙流）。
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS - 1)
    expect(writes).toEqual(['retry: 1500\n\n'])

    // 到点：必须是**具名** `event: ping`，不能是注释帧 `: ping`（EventSource 会丢弃注释）。
    vi.advanceTimersByTime(1)
    expect(writes.at(-1)).toBe('event: ping\ndata: {}\n\n')

    // 周期重复。
    const afterFirstHeartbeat = writes.length
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS)
    expect(writes.length).toBe(afterFirstHeartbeat + 1)
    expect(writes.at(-1)).toBe('event: ping\ndata: {}\n\n')

    // close 之后必须停掉定时器（否则对已断开的响应持续写入）。
    close()
    const afterClose = writes.length
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS * 3)
    expect(writes.length).toBe(afterClose)
  })
})