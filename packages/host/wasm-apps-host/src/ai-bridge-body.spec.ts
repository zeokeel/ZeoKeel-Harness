/**
 * AUDIT-2026-12-08 H-4（P3，内存卫生）：应用 AI 桥先 `arrayBuffer()` 读满请求体再判体积。
 *
 * 修后：先看声明长度（超限不读一个字节），再流式计数读取（超限立刻停止并 413）。
 */
import { describe, expect, it, vi } from 'vitest'
import { createAppSchemeHandler } from './handler.ts'
import { AI_CHAT_BODY_MAX_BYTES, AI_CHAT_PATH } from './ai-chat.ts'

const SERVER = 'https://harness.example.com'

function makeHandler(aiChat = vi.fn(async () => ({ kind: 'json' as const, status: 200, body: { ok: true } }))) {
  const handler = createAppSchemeHandler({
    appOriginScheme: 'zeokeel-app',
    session: () => ({ serverURL: SERVER, token: 'tok', username: 'u' }),
    fetch: async () => new Response('{}'),
    clearSession: () => {},
    hostLocale: () => 'en',
    aiChat,
  })
  return { handler, aiChat }
}

/** 无限体流：记录被拉走的字节数（修前会被一直读下去）。 */
function endlessBody(): { stream: ReadableStream<Uint8Array>, pulled: () => number } {
  const chunk = new Uint8Array(64 * 1024).fill(0x20)
  let pulled = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += chunk.byteLength
      controller.enqueue(chunk)
      // 让出一拍：修前 `arrayBuffer()` 会在这里无限累积，测试靠 pulled 上限判红。
      return new Promise(resolve => setTimeout(resolve, 0))
    },
  })
  return { stream, pulled: () => pulled }
}

describe('H-4 AI bridge bounds the request body while reading', () => {
  it('declared content-length over the limit ⇒ 413 without reading the body', async () => {
    const { handler, aiChat } = makeHandler()
    const body = endlessBody()
    const request = new Request(`zeokeel-app://demo${AI_CHAT_PATH}`, {
      method: 'POST',
      headers: { 'content-length': String(AI_CHAT_BODY_MAX_BYTES + 1) },
      body: body.stream,
      duplex: 'half',
    } as RequestInit)
    const response = await handler(request)
    expect(response.status).toBe(413)
    expect(aiChat).not.toHaveBeenCalled()
    // ReadableStream 构造时会预拉一块填满 highWaterMark；之后不得再拉。
    expect(body.pulled()).toBeLessThanOrEqual(64 * 1024)
  })

  it('undeclared oversized stream ⇒ 413 after at most limit + one chunk', async () => {
    const { handler, aiChat } = makeHandler()
    const body = endlessBody()
    const request = new Request(`zeokeel-app://demo${AI_CHAT_PATH}`, { method: 'POST', body: body.stream, duplex: 'half' } as RequestInit)
    const response = await Promise.race([
      handler(request),
      new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 4_000)),
    ])
    expect(response).not.toBe('hung')
    expect((response as Response).status).toBe(413)
    expect(aiChat).not.toHaveBeenCalled()
    expect(body.pulled()).toBeLessThanOrEqual(AI_CHAT_BODY_MAX_BYTES + 2 * 64 * 1024)
  })

  it('a body within the limit still reaches the bridge byte-for-byte', async () => {
    const { handler, aiChat } = makeHandler()
    const payload = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
    const response = await handler(new Request(`zeokeel-app://demo${AI_CHAT_PATH}`, { method: 'POST', body: payload }))
    expect(response.status).toBe(200)
    expect(aiChat).toHaveBeenCalledTimes(1)
    const calls = aiChat.mock.calls as unknown as Array<[string, Uint8Array]>
    expect(Buffer.from(calls[0]![1]).toString('utf8')).toBe(payload)
  })
})
