/**
 * AUDIT-2026-12-08 P1-3 / H-1：proof 签发必须在出站预算之内。
 *
 * 修前三处缺口：
 *  - handler 的 `budget` 先计时、`appProof.get` 在 race 之外 ⇒ proof 挂住时 handler 永不
 *    返回，而 budget 到点 reject 无人处理 ⇒ unhandledRejection ⇒ 桌面壳 installFailLoud
 *    `exit(1)`（整个客户端退出）；
 *  - `issue()` 的签发 fetch 没有 signal/超时 ⇒ 单飞 `inFlight` 永久挂住，该应用后续所有
 *    子资源请求一起挂死；
 *  - open-gate 的 `appProof.get` 同样在超时之外。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppSchemeHandler } from './handler.ts'
import { createAppProofProvider, type InstallKeyStore, type StoredInstallKey } from './app-proof.ts'
import { createAppOpenGate } from './open-gate.ts'

const SERVER = 'https://harness.example.com'
const never = <T>(): Promise<T> => new Promise<T>(() => {})

/** 收集测试期间的 unhandledRejection（vitest 自己的捕获只在文件末尾报，这里要逐条断言）。 */
let unhandled: unknown[] = []
const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
beforeEach(() => {
  unhandled = []
  process.on('unhandledRejection', onUnhandled)
})
afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
})

/** 给事件循环几拍，让迟到的 rejection 有机会冒出来。 */
async function settle(ms = 60): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

/** 与一个硬上限竞速：修前 handler 永不返回，这里把"挂死"变成可断言的失败。 */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'hung'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<'hung'>(resolve => { timer = setTimeout(() => resolve('hung'), ms) })
  try {
    return await Promise.race([promise, hung])
  } finally {
    clearTimeout(timer)
  }
}

function memoryStore(): InstallKeyStore {
  let key: StoredInstallKey | null = null
  return {
    load: async () => key,
    save: async (next) => { key = next },
  } as InstallKeyStore
}

describe('P1-3 proof issuance stays inside the outbound budget', () => {
  it('handler: proof never settles ⇒ answers within budget, no unhandledRejection', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    const handler = createAppSchemeHandler({
      appOriginScheme: 'zeokeel-app',
      session: () => ({ serverURL: SERVER, token: 'tok', username: 'u' }) as never,
      fetch: fetchMock,
      clearSession: () => {},
      hostLocale: () => 'en',
      appProof: { get: () => never<string | null>(), invalidate: () => {} },
      timeoutMs: 30,
    })
    const response = await within(handler(new Request('zeokeel-app://demo/', { headers: { accept: 'text/html' } })), 1000)
    expect(response).not.toBe('hung')
    expect((response as Response).status).toBe(502)
    expect(await (response as Response).text()).toContain('budget exceeded')
    // proof 没拿到就不该出站。
    expect(fetchMock).not.toHaveBeenCalled()
    await settle()
    expect(unhandled).toEqual([])
  })

  it('handler: budget firing after a successful response never leaks a rejection', async () => {
    const handler = createAppSchemeHandler({
      appOriginScheme: 'zeokeel-app',
      session: () => ({ serverURL: SERVER, token: 'tok', username: 'u' }) as never,
      // 平台直接 500 非信封：handler 会走完整个响应路径并返回，budget 计时器被清除。
      fetch: async () => new Response('nope', { status: 500 }),
      clearSession: () => {},
      hostLocale: () => 'en',
      appProof: { get: async () => 'p', invalidate: () => {} },
      timeoutMs: 20,
    })
    const response = await handler(new Request('zeokeel-app://demo/', { headers: { accept: 'text/html' } }))
    expect(response.status).toBe(502)
    await settle()
    expect(unhandled).toEqual([])
  })

  it('issue(): signing fetch carries an AbortSignal and gives up on its own deadline', async () => {
    const seen: Array<AbortSignal | undefined> = []
    const warnings: string[] = []
    const provider = createAppProofProvider({
      store: memoryStore(),
      // 永不 settle，且**不**尊重 signal（最坏的适配器）：截止期限也必须兑现。
      fetch: async (_url, init) => {
        seen.push(init.signal ?? undefined)
        return await never<Response>()
      },
      session: () => ({ token: 'tok', serverURL: SERVER }),
      warn: message => warnings.push(message),
      issueTimeoutMs: 30,
    })
    const first = await within(provider.get('demo'), 1000)
    expect(first).toBeNull()
    expect(seen[0]).toBeInstanceOf(AbortSignal)
    expect(seen[0]?.aborted).toBe(true)
    expect(warnings.some(message => message.includes('app proof'))).toBe(true)
    // 单飞不能被一次挂住的签发永久占住：下一次调用会重新发起签发。
    const second = await within(provider.get('demo'), 1000)
    expect(second).toBeNull()
    expect(seen).toHaveLength(2)
    await settle()
    expect(unhandled).toEqual([])
  })

  it('open-gate: proof never settles ⇒ unreachable within the open budget', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    const gate = createAppOpenGate({
      session: () => ({ token: 'tok', serverURL: SERVER }),
      fetch: fetchMock,
      appProof: { get: () => never<string | null>(), invalidate: () => {} },
      timeoutMs: 30,
    })
    const outcome = await within(gate.check('demo', ''), 1000)
    expect(outcome).not.toBe('hung')
    expect((outcome as { kind: string }).kind).toBe('unreachable')
    expect(fetchMock).not.toHaveBeenCalled()
    await settle()
    expect(unhandled).toEqual([])
  })
})
