/**
 * AUDIT-2026-12-08 regressions for the pinned transport's BODY phase and its
 * keep-alive pool (`src/pinned-http.ts`), plus the JSON byte cap on
 * third-party documents (`readOutboundJson`, used by `src/auth.ts`).
 *
 *  - **P1-5** — a gzip body was attached with `message.pipe(decoder)`. `pipe`
 *    does not forward the source's errors, so a compressed body that was cut
 *    mid-stream, or that stalled until the request's abort/deadline fired,
 *    never settled: `response.text()` hung and the plugin's serial lifecycle
 *    chain parked behind it. Measured before the fix: > 5 s and still pending
 *    for the truncated case, still pending after `AbortSignal.timeout(1000)`
 *    for the stalled one.
 *  - **B-7** — an agent evicted from the keep-alive cache was only dropped from
 *    the map (its idle sockets stayed open until the server closed them), idle
 *    pooled sockets had no timeout, and discovery/token `.json()` reads had no
 *    size bound (a small gzip answer could inflate without limit).
 *
 * Every case runs the REAL transport against real loopback servers; "settles"
 * is asserted against an explicit wall-clock bound so a hang is a red result,
 * not a vitest timeout.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { refreshOAuthToken } from '../src/auth.ts'
import {
  OUTBOUND_JSON_MAX_BYTES,
  OutboundResponseTooLargeError,
  outboundFetch,
  readOutboundJson,
} from '../src/outbound.ts'
import { sendPinned, type OutboundTarget } from '../src/pinned-http.ts'
import type { ConnectorDef } from '../src/types.ts'

const PROXY_ENV_NAMES: readonly string[] = [
  'ZEOKEEL_ALLOW_SYSTEM_PROXY', 'NODE_USE_ENV_PROXY',
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
]
const savedEnv = new Map<string, string>()
const cleanups: Array<() => Promise<void> | void> = []

beforeEach(() => {
  for (const name of PROXY_ENV_NAMES) {
    const value = process.env[name]
    if (value === undefined) continue
    savedEnv.set(name, value)
    delete process.env[name]
  }
})

afterEach(async () => {
  for (const [name, value] of savedEnv) process.env[name] = value
  savedEnv.clear()
  while (cleanups.length > 0) await cleanups.pop()?.()
})

interface Served {
  port: number
  /** Server-side sockets, in accept order, with their close state. */
  sockets: Array<{ socket: Socket, closed: boolean }>
}

/** A loopback server whose sockets are tracked (to observe pooling/closing). */
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Served> {
  const sockets: Served['sockets'] = []
  const server: Server = createServer(handler)
  server.on('connection', (socket: Socket) => {
    const entry = { socket, closed: false }
    sockets.push(entry)
    socket.on('close', () => { entry.closed = true })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  cleanups.push(() => new Promise<void>((resolve) => {
    for (const { socket } of sockets) socket.destroy()
    server.close(() => { resolve() })
  }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no loopback port')
  return { port: address.port, sockets }
}

function target(port: number, path: string): OutboundTarget {
  return { url: new URL(`http://127.0.0.1:${port}${path}`), addresses: ['127.0.0.1'] }
}

/** Settle `task` or report `'pending'` after `ms` — a hang becomes a value. */
async function within<T>(task: Promise<T>, ms: number): Promise<{ kind: 'resolved', value: T } | { kind: 'rejected', error: unknown } | { kind: 'pending' }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const pending = new Promise<{ kind: 'pending' }>((resolve) => { timer = setTimeout(() => { resolve({ kind: 'pending' }) }, ms) })
  try {
    return await Promise.race([
      task.then(value => ({ kind: 'resolved' as const, value }), (error: unknown) => ({ kind: 'rejected' as const, error })),
      pending,
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitUntil(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return predicate()
}

/** A gzip body big enough that half of it is a valid, incomplete prefix. */
const GZIP_BODY = gzipSync(Buffer.from(JSON.stringify({ filler: 'x'.repeat(64 * 1024), n: Math.PI })), { level: 0 })

describe('P1-5: a compressed body that dies or stalls settles the read', () => {
  it('rejects promptly when a gzip body is truncated mid-stream', async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.write(GZIP_BODY.subarray(0, GZIP_BODY.length >> 1))
      // Cut the connection without finishing the chunked body.
      setTimeout(() => { res.socket?.destroy() }, 20)
    })
    const response = await sendPinned(target(port, '/truncated'))
    const outcome = await within(response.text(), 2_000)
    expect(outcome.kind, 'a truncated gzip body must reject, not hang').toBe('rejected')
  })

  it('rejects when the abort signal fires after the head of a stalled gzip body', async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.write(GZIP_BODY.subarray(0, 64))
      // ...and never another byte.
    })
    const response = await sendPinned(target(port, '/stall'), { signal: AbortSignal.timeout(300) })
    const outcome = await within(response.text(), 2_000)
    expect(outcome.kind, 'the abort must reach the body phase of a gzip answer').toBe('rejected')
  })

  it('rejects when the abort signal fires after the head of a stalled plain body', async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"partial":')
    })
    const response = await sendPinned(target(port, '/stall-plain'), { signal: AbortSignal.timeout(300) })
    const outcome = await within(response.text(), 2_000)
    expect(outcome.kind).toBe('rejected')
  })

  it('outboundFetch’s own deadline covers the body phase too', async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.write(GZIP_BODY.subarray(0, 64))
    })
    const response = await outboundFetch(`http://127.0.0.1:${port}/stall`, 'OAuth token 端点', {}, { timeoutMs: 300 })
    const outcome = await within(response.text(), 2_000)
    expect(outcome.kind, 'the request deadline must not stop at the response head').toBe('rejected')
  })

  it('still decodes a complete gzip body', async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(GZIP_BODY)
    })
    const response = await sendPinned(target(port, '/ok'), { signal: AbortSignal.timeout(2_000) })
    const parsed = JSON.parse(await response.text()) as { n: number }
    expect(parsed.n).toBe(Math.PI)
  })
})

describe('B-7: the keep-alive pool does not leak sockets', () => {
  it('closes the idle sockets of an agent evicted from the cache', async () => {
    const answer = (_req: IncomingMessage, res: ServerResponse): void => { res.end('ok') }
    const first = await serve(answer)
    const second = await serve(answer)

    expect(await (await sendPinned(target(first.port, '/a'))).text()).toBe('ok')
    // The first agent keeps its socket pooled (keep-alive)...
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(first.sockets.map(entry => entry.closed)).toEqual([false])

    // ...until a request for another origin evicts it (cache bound of one).
    expect(await (await sendPinned(target(second.port, '/b'), {}, { maxAgents: 1 })).text()).toBe('ok')
    expect(await waitUntil(() => first.sockets.every(entry => entry.closed), 2_000),
      'the evicted agent’s idle socket must be closed').toBe(true)
  })

  it('does not cut a request still in flight on an evicted agent, and closes its socket afterwards', async () => {
    const streaming = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('first;')
      setTimeout(() => { res.end('second') }, 200)
    })
    const other = await serve((_req, res) => { res.end('ok') })

    const response = await sendPinned(target(streaming.port, '/stream'))
    const body = response.text()
    await sendPinned(target(other.port, '/evict'), {}, { maxAgents: 1 }).then(async r => await r.text())
    expect(await body, 'the in-flight body must complete').toBe('first;second')
    expect(await waitUntil(() => streaming.sockets.every(entry => entry.closed), 2_000),
      'a retired agent must not pool the socket once its request is done').toBe(true)
  })

  it('closes a pooled socket after its idle timeout', async () => {
    const served = await serve((_req, res) => { res.end('ok') })
    expect(await (await sendPinned(target(served.port, '/idle'), {}, { idleSocketTimeoutMs: 150 })).text()).toBe('ok')
    expect(await waitUntil(() => served.sockets.every(entry => entry.closed), 2_000),
      'an idle keep-alive socket must not stay open indefinitely').toBe(true)
  })
})

describe('B-7: third-party JSON documents are read with a decoded-size cap', () => {
  /** ~4 MiB of JSON that gzips to a few KiB. */
  const BOMB = gzipSync(Buffer.from(`{"access_token":"${'0'.repeat(4 * 1024 * 1024)}"}`))

  it('refuses a gzip bomb by DECODED size, without buffering it', async () => {
    expect(BOMB.length).toBeLessThan(64 * 1024)
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(BOMB)
    })
    const response = await outboundFetch(`http://127.0.0.1:${port}/meta`, 'OAuth resource metadata')
    await expect(readOutboundJson(response, 'OAuth resource metadata', 'zh'))
      .rejects.toBeInstanceOf(OutboundResponseTooLargeError)
  })

  it('reads an ordinary document unchanged', async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ authorization_servers: ['http://10.0.0.5'] }))
    })
    const response = await outboundFetch(`http://127.0.0.1:${port}/meta`, 'OAuth resource metadata')
    expect(await readOutboundJson(response, 'OAuth resource metadata')).toEqual({ authorization_servers: ['http://10.0.0.5'] })
    expect(OUTBOUND_JSON_MAX_BYTES).toBeGreaterThanOrEqual(64 * 1024)
  })

  it('auth.ts reads the token answer through the cap', async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(BOMB)
    })
    const def: ConnectorDef = {
      id: 'capped',
      name: 'Capped',
      description: 'x',
      authMode: 'oauth',
      auth: {
        authorizeUrl: `http://127.0.0.1:${port}/authorize`,
        tokenUrl: `http://127.0.0.1:${port}/token`,
        clientId: 'fixed-client',
        redirectUri: 'http://127.0.0.1/callback',
        pkce: true,
      },
      mcp: [],
    }
    await expect(refreshOAuthToken(def, { refreshToken: 'rt', clientId: 'fixed-client', updatedAt: Date.now() }))
      .rejects.toBeInstanceOf(OutboundResponseTooLargeError)
  })
})
