/**
 * AUDIT-2026-12-08 M-3：目录只在会话事件时拉一次。新增模型要重登才可见；管理员改了
 * 上游协议后，已运行的客户端继续按旧 `modelProtocols` 请求，网关回 `NOT_FOUND`。
 * 判据：定时重拉、窗口获得焦点重拉、网关 404 触发立即重拉（后两者节流）；以及
 * GatewayAdapter 在 404 时发出通知。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmAdapter, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  apply as applyBootstrap,
  CATALOG_REFRESH_INTERVAL_MS,
  CATALOG_REFRESH_MIN_GAP_MS,
} from '../src/bootstrap.ts'
import { GATEWAY_MODEL_NOT_FOUND_EVENT, GatewayAdapter } from '../src/gateway-adapter.ts'
import { GATEWAY_LLM_ROW_ID } from '../src/gateway-contract.ts'
import type { Session } from '../src/server-connector/config.ts'

const SESSION: Session = { serverURL: 'https://gateway.example', username: 'tester', token: 'tok-1' }

function stubCtx(): {
  ctx: Context
  settings: { update: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn> }
  fire: (event: string, ...args: unknown[]) => void
  focus: () => void
  dispose: () => void
} {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const disposers: Array<() => void> = []
  let focusListener: (() => void) | undefined
  // 参数签名只用于让 `.mock.calls` 可下标记取；vi.fn 运行时忽略实参。
  const update = vi.fn(async (_ns: string, _patch: object) => undefined)
  const replace = vi.fn(async (_ns: string, _section: object) => undefined)
  // 恢复仍在飞行（isRestored=false）⇒ subscribeSessionChanges 不补发；会话只由 fire 驱动。
  // `get('zeokeelSession')` 必须返回它：真实 Cordis 上下文有这个服务，替身不给会让
  // 订阅层把"服务缺席"补发成一次未登录（sync(null)），混进 settings 调用记录。
  const sessionProbe = { clear: vi.fn(), clearIfCurrent: vi.fn(), isRestored: () => false, getSession: () => null }
  const ctx = {
    settings: { update, replace },
    zeokeelSession: sessionProbe,
    logger: { error: vi.fn() },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => { handlers.set(event, handler) }),
    effect: vi.fn((execute: () => () => void) => { disposers.push(execute()) }),
    get: vi.fn((name: string) => {
      if (name === 'zeokeelSession') return sessionProbe
      if (name === 'desktopRuntime') {
        return { onWindowFocus: (listener: () => void) => { focusListener = listener; return () => { focusListener = undefined } } }
      }
      return undefined
    }),
  } as unknown as Context
  return {
    ctx,
    settings: { update, replace },
    fire: (event, ...args) => { handlers.get(event)?.(...args) },
    focus: () => { focusListener?.() },
    dispose: () => { for (const dispose of disposers.splice(0)) dispose() },
  }
}

/** `agent-default-model` 的写入调用（= 服务端默认模型/思考强度落地点，也是用户保存的选择）。 */
function defaultModelWrites(replace: ReturnType<typeof vi.fn>): unknown[][] {
  return replace.mock.calls.filter(call => call[0] === 'agent-default-model')
}

describe('bootstrap catalog refresh (M-3)', () => {
  let fetchCalls = 0
  const original = globalThis.fetch

  beforeEach(() => {
    fetchCalls = 0
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1
      return Response.json({ default_model: 'm', models: [{ id: 'm', display_name: 'M' }], skills: [], mcp: [] })
    }) as typeof fetch
  })

  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = original
  })

  async function settle(): Promise<void> {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  }

  it('re-pulls the catalog on a timer while signed in', async () => {
    const { ctx, fire, dispose } = stubCtx()
    applyBootstrap(ctx)
    fire('zeokeel/session-changed', SESSION)
    // 现象：进程内异步状态传播（会话事件/定时器 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
    await vi.waitFor(() => expect(fetchCalls).toBe(1), { timeout: 10_000 })
    await settle()
    vi.advanceTimersByTime(CATALOG_REFRESH_INTERVAL_MS)
    // 现象：进程内异步状态传播（会话事件/定时器 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
    await vi.waitFor(() => expect(fetchCalls).toBe(2), { timeout: 10_000 })
    dispose()
    await settle()
    vi.advanceTimersByTime(CATALOG_REFRESH_INTERVAL_MS * 2)
    await settle()
    expect(fetchCalls).toBe(2)
  })

  it('re-pulls on window focus and on a gateway 404, throttled', async () => {
    const { ctx, fire, focus, dispose } = stubCtx()
    try {
      applyBootstrap(ctx)
      fire('zeokeel/session-changed', SESSION)
      // 现象：进程内异步状态传播（会话事件/定时器 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(1), { timeout: 10_000 })
      await settle()
      // 刚同步过：节流窗口内焦点不重拉。
      focus()
      await settle()
      expect(fetchCalls).toBe(1)
      vi.setSystemTime(Date.now() + CATALOG_REFRESH_MIN_GAP_MS + 1)
      focus()
      // 现象：进程内异步状态传播（会话事件/定时器 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(2), { timeout: 10_000 })
      await settle()
      vi.setSystemTime(Date.now() + CATALOG_REFRESH_MIN_GAP_MS + 1)
      fire(GATEWAY_MODEL_NOT_FOUND_EVENT, 'm')
      // 现象：进程内异步状态传播（会话事件/定时器 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(3), { timeout: 10_000 })
    } finally {
      dispose()
    }
  })

  it('does nothing while signed out', async () => {
    const { ctx, fire, focus, dispose } = stubCtx()
    try {
      applyBootstrap(ctx)
      fire('zeokeel/session-changed', null)
      await settle()
      vi.advanceTimersByTime(CATALOG_REFRESH_INTERVAL_MS)
      vi.setSystemTime(Date.now() + CATALOG_REFRESH_MIN_GAP_MS + 1)
      focus()
      await settle()
      expect(fetchCalls).toBe(0)
    } finally {
      dispose()
    }
  })

  it('会话事件仍把服务端默认模型写入 agent-default-model（既有语义）', async () => {
    const { ctx, settings, fire, dispose } = stubCtx()
    try {
      applyBootstrap(ctx)
      fire('zeokeel/session-changed', SESSION)
      // 现象：进程内异步状态传播（会话事件 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(1), { timeout: 10_000 })
      await settle()
      expect(defaultModelWrites(settings.replace)).toHaveLength(1)
      expect(defaultModelWrites(settings.replace)[0]?.[1]).toEqual({ provider: 'deepseek-official', model: 'm' })
    } finally {
      dispose()
    }
  })

  it('定时重拉只刷新目录 settings，不覆盖用户已保存的默认模型', async () => {
    const { ctx, settings, fire, dispose } = stubCtx()
    try {
      applyBootstrap(ctx)
      fire('zeokeel/session-changed', SESSION)
      // 现象：进程内异步状态传播（会话事件 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(1), { timeout: 10_000 })
      await settle()
      // 模拟用户在模型选择器里保存了自己的默认模型：此后任何目录重拉都不能再写这个 ns。
      settings.replace.mockClear()
      settings.update.mockClear()
      vi.advanceTimersByTime(CATALOG_REFRESH_INTERVAL_MS)
      // 现象：进程内异步状态传播（定时器 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(2), { timeout: 10_000 })
      await settle()
      expect(defaultModelWrites(settings.replace)).toHaveLength(0)
      // 目录/搜索这些"同步核心"仍必须刷新。
      expect(settings.update).toHaveBeenCalledWith(GATEWAY_LLM_ROW_ID, expect.objectContaining({
        models: expect.arrayContaining([expect.objectContaining({ id: 'm' })]),
        modelProtocols: expect.objectContaining({ m: 'anthropic' }),
      }))
      expect(settings.update).toHaveBeenCalledWith('web-search-deepseek', expect.objectContaining({
        baseURL: 'https://gateway.example/v1',
      }))
    } finally {
      dispose()
    }
  })

  it('窗口焦点重拉不覆盖用户已保存的默认模型', async () => {
    const { ctx, settings, focus, fire, dispose } = stubCtx()
    try {
      applyBootstrap(ctx)
      fire('zeokeel/session-changed', SESSION)
      // 现象：进程内异步状态传播（会话事件 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(1), { timeout: 10_000 })
      await settle()
      settings.replace.mockClear()
      vi.setSystemTime(Date.now() + CATALOG_REFRESH_MIN_GAP_MS + 1)
      focus()
      // 现象：进程内异步状态传播（焦点 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(2), { timeout: 10_000 })
      await settle()
      expect(defaultModelWrites(settings.replace)).toHaveLength(0)
    } finally {
      dispose()
    }
  })

  it('网关 404 重拉不覆盖用户已保存的默认模型', async () => {
    const { ctx, settings, fire, dispose } = stubCtx()
    try {
      applyBootstrap(ctx)
      fire('zeokeel/session-changed', SESSION)
      // 现象：进程内异步状态传播（会话事件 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(1), { timeout: 10_000 })
      await settle()
      settings.replace.mockClear()
      vi.setSystemTime(Date.now() + CATALOG_REFRESH_MIN_GAP_MS + 1)
      fire(GATEWAY_MODEL_NOT_FOUND_EVENT, 'm')
      // 现象：进程内异步状态传播（404 事件 → bootstrap 请求）；vitest 缺省的 1s 在 CI 4 vCPU 负载下不够（R11-B-02）。
      await vi.waitFor(() => expect(fetchCalls).toBe(2), { timeout: 10_000 })
      await settle()
      expect(defaultModelWrites(settings.replace)).toHaveLength(0)
    } finally {
      dispose()
    }
  })
})

describe('GatewayAdapter 404 notification (M-3)', () => {
  function adapterStreaming(chunks: StreamChunk[], thrown?: Error): LlmAdapter {
    return {
      // eslint-disable-next-line require-yield
      async *stream() {
        for (const chunk of chunks) yield chunk
        if (thrown !== undefined) throw thrown
      },
      async prepareCall() {
        return { model: {} as never, stream: () => this.stream({} as never) }
      },
    } as unknown as LlmAdapter
  }

  async function drain(iterable: AsyncIterable<StreamChunk>): Promise<void> {
    try {
      for await (const _chunk of iterable) { /* drain */ }
    } catch {
      // 抛出的失败照样上抛，这里只关心通知。
    }
  }

  it('notifies on an error finish with status 404 and on a thrown 404 LlmError, not on other failures', async () => {
    const seen: string[] = []
    const notFoundFinish: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { message: '模型不存在或不可用', code: 'NOT_FOUND', status: 404 } } }
    const serverError: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'TRANSPORT', status: 500 } } }
    const anthropic = adapterStreaming([notFoundFinish])
    const openai = adapterStreaming([], new LlmError('not found', 'NOT_FOUND', { status: 404 }))
    const adapter = new GatewayAdapter(anthropic, openai, () => ({ 'openai-model': 'openai' }), model => { seen.push(model) })
    await drain(adapter.stream({ model: 'anthropic-model' } as never))
    await drain(adapter.stream({ model: 'openai-model' } as never))
    const prepared = await adapter.prepareCall('deepseek-official', 'anthropic-model')
    await drain(prepared.stream({ model: 'anthropic-model' } as never))
    expect(seen).toEqual(['anthropic-model', 'openai-model', 'anthropic-model'])

    const quiet = new GatewayAdapter(adapterStreaming([serverError]), openai, () => ({}), model => { seen.push(model) })
    await drain(quiet.stream({ model: 'x' } as never))
    expect(seen).toHaveLength(3)
  })
})
