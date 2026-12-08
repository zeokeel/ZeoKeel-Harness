/**
 * AUDIT-2026-12-08 H-3：`gatewayRequest` 的预算与取消必须覆盖到**响应体读完**，且有上限。
 *
 * 修前计时器在拿到响应头时就被清掉，之后的 `upstream.text()` 不受预算约束、也不可取消：
 * 上游回完头就挂住（或无限流式吐字节）时，工具调用/路由永远等下去，字节全进主进程内存。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { CLIENT_UPLOAD_TIMEOUT_MS, GATEWAY_RESPONSE_MAX_BYTES, listCatalog, parseWasmBody } from './wasm-apps.ts'

// 纯 Node 下 `gatewayFetch` 先 `import('electron')`，离线机上那会去下载 Electron 二进制
// 并挂住；这里只把出站换成全局 fetch（被测的是 wasm-apps 的读体预算，不是出站选择）。
vi.mock('@zeokeel/dsh-gateway-client/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@zeokeel/dsh-gateway-client/auth')>(),
  gatewayFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
}))

const session = { serverURL: 'https://harness.example.com', token: 'tok', username: 'alice' }
const ctx = { logger: { warn: () => {}, info: () => {} }, emit: () => {} } as unknown as Context

/** 头已到、体永不结束（读到一块之后挂住）；记录是否被 cancel。 */
function hangingBody(): { response: Response, cancelled: () => boolean } {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"apps":[')) },
    cancel() { cancelled = true },
  })
  return { response: new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }), cancelled: () => cancelled }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('H-3 gatewayRequest budget covers the body read', () => {
  it('body that never finishes ⇒ GATEWAY_TIMEOUT when the budget elapses, stream cancelled', async () => {
    vi.useFakeTimers()
    const body = hangingBody()
    vi.stubGlobal('fetch', vi.fn(async () => body.response))
    let settled: Awaited<ReturnType<typeof listCatalog>> | undefined
    void listCatalog(ctx, session).then((value) => { settled = value })
    await vi.advanceTimersByTimeAsync(CLIENT_UPLOAD_TIMEOUT_MS + 1_000)
    expect(settled).toBeDefined()
    expect(settled!.status).toBe(502)
    expect((parseWasmBody(settled!) as { error: { code: string } }).error.code).toBe('GATEWAY_TIMEOUT')
    expect(body.cancelled()).toBe(true)
  })

  it('caller abort during the body read ends the call', async () => {
    const body = hangingBody()
    vi.stubGlobal('fetch', vi.fn(async () => body.response))
    const controller = new AbortController()
    const pending = listCatalog(ctx, session, controller.signal)
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.abort()
    const result = await Promise.race([pending, new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 1_000))])
    expect(result).not.toBe('hung')
    expect((result as { status: number }).status).toBe(502)
    expect(body.cancelled()).toBe(true)
  })

  it('body over the cap ⇒ fails instead of buffering it all', async () => {
    const chunk = new Uint8Array(1 << 20).fill(0x20)
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })))
    const result = await listCatalog(ctx, session)
    expect(result.status).toBe(502)
    expect(result.text).toContain('exceeds')
    expect(pulled).toBeLessThanOrEqual(GATEWAY_RESPONSE_MAX_BYTES + 2 * chunk.byteLength)
  })

  it('a normal body is still delivered byte-for-byte', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"apps":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } })))
    const result = await listCatalog(ctx, session)
    expect(result.status).toBe(200)
    expect(result.text).toBe('{"apps":[]}')
  })
})
