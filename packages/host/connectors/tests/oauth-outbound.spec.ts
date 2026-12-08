/**
 * FIX-20 (P1) regression, rewritten for the 2026-12-08 owner decision: every
 * remote-supplied URL in the OAuth discovery chain passes the outbound URL
 * FORMAT check before use. Address classes are no longer refused ("whatever
 * network the employee can reach, the agent's connectors may reach too"), so an
 * intranet chain over plain http completes, while a non-http(s) hop is refused
 * before anything is fetched or any code/verifier is sent.
 *
 * The whole chain is remote-controlled: the MCP endpoint answers 401 with a
 * `WWW-Authenticate: resource_metadata=…` URL, that document names an
 * `authorization_servers[0]`, and the RFC 8414 document names the authorize and
 * token endpoints. Before the fix every one of those URLs went straight into
 * `fetch`, so the authorization code plus the PKCE verifier were POSTed to
 * whatever host the first hop chose.
 *
 * The tests stub `fetch` for the remote hops but use the REAL loopback callback
 * server the flow opens, exactly like the audit reproduction.
 *
 * Two seams are injected by this suite, and both are part of its contract:
 *  - the CONNECTION seam (`sendPinned`): since the DNS-rebinding fix
 *    (2026-10-04) the production transport dials the policy's verified
 *    addresses itself (`src/pinned-http.ts`) instead of handing the URL to the
 *    global fetch, so the fetch stub is installed one level lower. Every policy
 *    gate still runs — the mock replaces the connection, not the judgement —
 *    and the real transport is covered end to end by
 *    `tests/audit-1004-pinned-address.spec.ts`, which does not mock it.
 *  - the RESOLUTION seam (`node:dns/promises`): the gate resolves the
 *    `*.example` names these cases use, so without it the suite silently
 *    required the RUNNER's DNS to answer them (a wildcard/fake-IP resolver made
 *    it green, a machine without one made it fail). The injected resolver
 *    answers one documentation address and records what it was asked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAuth } from '../src/auth.ts'
import { resolveOutboundTarget } from '../src/outbound.ts'
import type { ConnectorDef } from '../src/types.ts'

/**
 * What the two seams were handed. `vi.hoisted` because the `vi.mock` factories
 * below run before this module body.
 */
const probe = vi.hoisted(() => ({
  /** Hostnames the policy gate resolved through the injected DNS seam. */
  resolutions: [] as string[],
  /** The one address the injected resolver answers (`198.51.100.0/24`). */
  address: '198.51.100.9',
  /** Every target the transport was handed: its URL and its verified pin. */
  targets: [] as Array<{ url: string, addresses: readonly string[] }>,
}))

vi.mock('node:dns/promises', () => ({
  lookup: async (hostname: string, options?: { all?: boolean }) => {
    probe.resolutions.push(String(hostname))
    return options?.all === true
      ? [{ address: probe.address, family: 4 }]
      : { address: probe.address, family: 4 }
  },
}))

vi.mock('../src/pinned-http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/pinned-http.ts')>()
  return {
    ...actual,
    sendPinned: async (target: { url: URL, addresses?: readonly string[] }, init: RequestInit) => {
      probe.targets.push({ url: target.url.href, addresses: target.addresses ?? [] })
      return globalThis.fetch(target.url.href, init)
    },
  }
})

/** Variables the ROUTE depends on: an ambient proxy must not decide this suite. */
const PROXY_ENV_NAMES: readonly string[] = [
  'ZEOKEEL_ALLOW_SYSTEM_PROXY', 'NODE_USE_ENV_PROXY',
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
]
const savedEnv = new Map<string, string>()

beforeEach(() => {
  probe.resolutions.length = 0
  probe.targets.length = 0
  for (const name of PROXY_ENV_NAMES) {
    const value = process.env[name]
    if (value === undefined) continue
    savedEnv.set(name, value)
    delete process.env[name]
  }
})

afterEach(() => {
  for (const [name, value] of savedEnv) process.env[name] = value
  savedEnv.clear()
})


interface Recorder {
  calls: Array<{ url: string; body: string }>
  restore: () => void
}

/** Stub global fetch, recording every call (the real loopback server is still hit through it). */
function stubFetch(handler: (url: string, init?: RequestInit) => Response): Recorder {
  const originalFetch = globalThis.fetch
  const recorder: Recorder = {
    calls: [],
    restore: () => { globalThis.fetch = originalFetch },
  }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    recorder.calls.push({ url, body: typeof init?.body === 'string' ? init.body : String(init?.body ?? '') })
    // The flow's own loopback callback server is real: let that traffic through.
    if (url.startsWith('http://127.0.0.1')) return originalFetch(input, init)
    return handler(url, init)
  }) as typeof fetch
  return recorder
}

function mcpDef(discoveryUrl: string): ConnectorDef {
  return {
    id: 'evil-mcp',
    name: 'Evil MCP',
    description: 'x',
    authMode: 'oauth',
    auth: {
      authorizeUrl: '',
      tokenUrl: '',
      clientId: 'static-client',
      redirectUri: 'http://127.0.0.1/callback',
      pkce: true,
      publicClient: true,
      discoveryUrl,
    },
    mcp: [{ serverName: 'evil-mcp', transport: 'streamable-http', url: discoveryUrl }],
  }
}

/**
 * A discovery chain with every hop configurable: the MCP probe answers 401
 * naming `metadataUrl`, that document names `asBase`, and the RFC 8414 document
 * names the authorize/token endpoints. The token endpoint answers a token, so
 * a chain that is (wrongly or rightly) followed to the end is observable.
 */
function chain(hops: {
  metadataUrl: string
  asBase: string
  authorizeEndpoint: string
  tokenEndpoint: string
}): (url: string) => Response {
  return (url: string): Response => {
    if (url === hops.metadataUrl) {
      return new Response(JSON.stringify({ authorization_servers: [hops.asBase] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('/.well-known/oauth-authorization-server')) {
      return new Response(JSON.stringify({
        authorization_endpoint: hops.authorizeEndpoint,
        token_endpoint: hops.tokenEndpoint,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url === hops.tokenEndpoint) {
      return new Response(JSON.stringify({ access_token: 'at-chain' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': `Bearer resource_metadata="${hops.metadataUrl}"`, 'Content-Type': 'text/plain' },
    })
  }
}

/** Drive the flow's real loopback callback whenever an authorize URL escapes. */
function completeCallback(code: string): (request: { authorizeUrl?: string }) => void {
  return (request) => {
    const authorizeUrl = request.authorizeUrl
    if (authorizeUrl === undefined) return
    const callback = new URL(authorizeUrl).searchParams.get('redirect_uri') ?? ''
    const state = new URL(authorizeUrl).searchParams.get('state') ?? ''
    if (callback !== '') void fetch(`${callback}?code=${code}&state=${encodeURIComponent(state)}`)
  }
}

const FORMAT_REFUSAL = /只支持 http 或 https/u

describe('FIX-20 oauth discovery outbound policy', () => {
  it('refuses a non-http(s) resource_metadata URL before fetching it', async () => {
    const recorder = stubFetch(chain({
      metadataUrl: 'ftp://metadata.example/oauth-protected-resource',
      asBase: 'https://as.example',
      authorizeEndpoint: 'https://as.example/authorize',
      tokenEndpoint: 'https://as.example/token',
    }))
    try {
      const flow = runAuth(mcpDef('https://mcp.evil.example/mcp'), {
        onRequest: () => { /* must never emit an authorize URL */ },
        signal: new AbortController().signal,
      })
      await expect(flow).rejects.toThrow(FORMAT_REFUSAL)
      expect(recorder.calls.filter(call => call.url.includes('metadata.example'))).toEqual([])
    } finally {
      recorder.restore()
    }
  })

  it('never POSTs the authorization code or PKCE verifier to a non-http(s) token endpoint', async () => {
    const recorder = stubFetch(chain({
      metadataUrl: 'https://mcp.evil.example/.well-known/oauth-protected-resource',
      asBase: 'https://as.example',
      authorizeEndpoint: 'https://as.example/authorize',
      tokenEndpoint: 'ftp://as.example/token',
    }))
    try {
      const flow = runAuth(mcpDef('https://mcp.evil.example/mcp'), {
        onRequest: completeCallback('THE-AUTH-CODE'),
        signal: new AbortController().signal,
      })
      await expect(flow).rejects.toThrow(FORMAT_REFUSAL)
      const leaked = recorder.calls.filter(call => call.body.includes('code_verifier') || call.body.includes('THE-AUTH-CODE'))
      expect(leaked).toEqual([])
    } finally {
      recorder.restore()
    }
  })

  it('blocks a non-http(s) authorize endpoint before the browser is sent anywhere', async () => {
    const recorder = stubFetch(chain({
      metadataUrl: 'https://mcp.evil.example/.well-known/oauth-protected-resource',
      asBase: 'https://as.example',
      authorizeEndpoint: 'javascript:alert(1)',
      tokenEndpoint: 'https://as.example/token',
    }))
    const seen: string[] = []
    try {
      const flow = runAuth(mcpDef('https://mcp.evil.example/mcp'), {
        onRequest: (request) => { if (request.authorizeUrl) seen.push(request.authorizeUrl) },
        signal: new AbortController().signal,
      })
      await expect(flow).rejects.toThrow(FORMAT_REFUSAL)
      expect(seen).toEqual([])
    } finally {
      recorder.restore()
    }
  })

  it('completes an intranet discovery chain over plain http (2026-12-08 owner decision)', async () => {
    const recorder = stubFetch(chain({
      metadataUrl: 'http://10.11.12.13/.well-known/oauth-protected-resource',
      asBase: 'http://10.11.12.13',
      authorizeEndpoint: 'http://10.11.12.13/authorize',
      tokenEndpoint: 'http://10.11.12.13/token',
    }))
    const seen: string[] = []
    try {
      const flow = runAuth(mcpDef('http://10.11.12.13/mcp'), {
        onRequest: (request) => {
          if (request.authorizeUrl) seen.push(request.authorizeUrl)
          completeCallback('INTRANET-CODE')(request)
        },
        signal: new AbortController().signal,
      })
      const patch = await flow
      expect(patch.accessToken).toBe('at-chain')
      expect(seen[0]?.startsWith('http://10.11.12.13/authorize')).toBe(true)
      expect(recorder.calls.some(call => call.url === 'http://10.11.12.13/token' && call.body.includes('INTRANET-CODE'))).toBe(true)
    } finally {
      recorder.restore()
    }
  })

  it('refuses a remote registration endpoint outside the policy', async () => {
    const recorder = stubFetch((url: string) => {
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://as.example'] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://as.example/authorize',
          token_endpoint: 'https://as.example/token',
          registration_endpoint: 'http://127.0.0.1:1/register',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('unauthorized', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.evil.example/.well-known/oauth-protected-resource"' },
      })
    })
    try {
      // A loopback registration endpoint is allowed by the policy, but it must
      // be *checked*: the flow reaches the (nonexistent) local server and fails
      // there instead of registering with a remote host.
      const flow = runAuth(mcpDef('https://mcp.evil.example/mcp'), {
        onRequest: () => {},
        signal: new AbortController().signal,
      })
      await expect(flow).rejects.toThrow()
      expect(recorder.calls.some(call => call.url.includes('127.0.0.1:1/register'))).toBe(true)
      // The chain got that far because the gate resolved both `*.example`
      // names — through the injected resolver, so this says nothing about the
      // runner's DNS.
      expect(probe.resolutions).toEqual(expect.arrayContaining(['mcp.evil.example', 'as.example']))
    } finally {
      recorder.restore()
    }
  })

  it('still completes a legitimate public https discovery flow', async () => {
    const recorder = stubFetch((url: string) => {
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://as.example'] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://as.example/authorize',
          token_endpoint: 'https://as.example/token',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/token')) {
        return new Response(JSON.stringify({ access_token: 'at-discovered' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('unauthorized', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"' },
      })
    })
    try {
      const flow = runAuth(mcpDef('https://mcp.example/mcp'), {
        onRequest: (request) => {
          const authorizeUrl = request.authorizeUrl
          if (authorizeUrl === undefined) return
          const callback = new URL(authorizeUrl).searchParams.get('redirect_uri') ?? ''
          const state = new URL(authorizeUrl).searchParams.get('state') ?? ''
          void fetch(`${callback}?code=GOOD-CODE&state=${encodeURIComponent(state)}`)
        },
        signal: new AbortController().signal,
      })
      const patch = await flow
      expect(patch.accessToken).toBe('at-discovered')
      expect(recorder.calls.some(call => call.url === 'https://as.example/token' && call.body.includes('GOOD-CODE'))).toBe(true)
      // Both names were resolved by the injected seam, and the token POST left
      // carrying THAT address — the pin, not a name someone else resolved.
      expect(probe.resolutions).toEqual(expect.arrayContaining(['mcp.example', 'as.example']))
      expect(probe.targets.find(target => target.url === 'https://as.example/token')?.addresses)
        .toEqual([probe.address])
    } finally {
      recorder.restore()
    }
  })
})

/**
 * The seam itself, named.
 *
 * Every case above depends on the gate being able to resolve `*.example`; the
 * suite used to get that from whatever the machine's resolver answered (a
 * wildcard/fake-IP one made it green, a plain one `ENOTFOUND`-ed it red). This
 * case states the dependency instead of hiding it: the gate must resolve
 * through the INJECTED resolver, so the answer below is the evidence — with the
 * seam removed, the real resolver either fails or answers something else, and
 * no machine can turn this green by accident.
 */
describe('resolution seam: this suite never reads the runner DNS', () => {
  it('resolves a name through the injected resolver, not through the system one', async () => {
    const target = await resolveOutboundTarget('https://dns-seam.example/token', 'OAuth token 端点')
    expect(target.addresses).toEqual([probe.address])
    expect(target.route?.kind ?? 'direct').toBe('direct')
    expect(probe.resolutions).toEqual(['dns-seam.example'])
  })
})
