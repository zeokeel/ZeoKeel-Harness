/**
 * Shared outbound-URL handling for every connector-controlled endpoint (the MCP
 * `url`, RFC 9728/8414 discovery documents, OAuth authorization/token/
 * registration endpoints).
 *
 * ## Policy (owner decision, 2026-12-08)
 *
 * "The agent is the employee's avatar: whatever network the employee can reach,
 * the agent's connectors may reach too." Connectors are routinely deployed
 * against intranet MCP servers and identity providers addressed by private IP,
 * loopback or a single-label intranet name, often over plain http. The earlier
 * client-side address-class policy (https-only except loopback, refusal of
 * private / loopback / link-local / CGNAT / unique-local / reserved literals,
 * metadata hostnames and the machine's own hostname) blocked exactly those
 * deployments while the employee's own browser reached them fine, so it was
 * removed. Access control for connector endpoints is the catalog owner's job
 * (the server decides which definitions exist), not this process's.
 *
 * What remains is FORMAT sanity, not access control
 * ({@link assertOutboundUrlAllowed}):
 *  - the value must parse as an absolute URL;
 *  - the scheme must be `http:` or `https:` (the only ones the transport speaks);
 *  - no `user:password@` userinfo: the URL is echoed into connector error rows,
 *    the app log and `Response.url`, and Node's `urlToHttpOptions` would turn it
 *    into an `Authorization: Basic` header on the wire — a credential smuggled
 *    in a discovered URL would leak in both directions. Connector credentials
 *    travel through the credential store and headers, never through the URL.
 *
 * Transport rules that are NOT address policy and stay in force:
 *  - **no redirect following** ({@link outboundFetch} pins `redirect: 'manual'`
 *    and refuses a 3xx), so the OAuth code + PKCE verifier only ever reach the
 *    URL the flow named;
 *  - **one resolution per request**: {@link resolveOutboundTarget} resolves a
 *    NAME once, under its own bounded deadline and with stable error codes
 *    ({@link OutboundResolutionUnverifiedError}), and {@link sendPinned} dials
 *    exactly that answer while TLS still verifies the NAME. The bounded deadline
 *    is what keeps a dead resolver from parking the plugin's serial lifecycle
 *    chain; the resolved address is no longer judged;
 *  - **proxy route** (P8, `docs/decisions/2026-09-22-client-system-proxy-ban.md`):
 *    decided in the same call and carried on the target; in proxy mode the name
 *    is not resolved locally (the proxy does), and loopback targets never go
 *    through a proxy;
 *  - **origin scope + header hygiene** for the MCP transport live in
 *    `mcp-transport-fence.ts` (credential scoping, not address policy).
 *
 * @module
 */
import { lookup as lookupHostname } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { DEFAULT_HOST_LOCALE, hostT, stepLabel, type HostLocale } from './host-copy.ts'
import { sendPinned, type OutboundTarget } from './pinned-http.ts'
import { resolveConnectorProxyRoute } from './proxy-route.ts'

export type { OutboundTarget }

/** Thrown when a connector-controlled URL is outside the allowed outbound set. */
export class OutboundUrlBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboundUrlBlockedError'
  }
}

/**
 * Thrown when a connector-controlled request outlived its deadline (conn-1,
 * audit R7 P1).
 *
 * A deadline breach is NOT a policy refusal: call sites that keep working with
 * a stale credential on an `OutboundUrlBlockedError` (`refreshOAuthToken`) must
 * still see a timeout, and the lifecycle task that awaits them must unwind
 * rather than stay parked on a socket. The message names the flow step and the
 * deadline so the row's error text is diagnosable.
 */
export class OutboundTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboundTimeoutError'
  }
}

/**
 * Stable, locale-independent reasons of
 * {@link OutboundResolutionUnverifiedError} (audit C3-06).
 *
 * `resolution-failed` = the resolver answered with an error; `resolution-timeout`
 * = it did not answer inside {@link OUTBOUND_RESOLUTION_TIMEOUT_MS};
 * `resolution-empty` = it answered without a single address;
 * `resolution-malformed` = it answered with something that is not a readable list
 * of address literals (not a list at all, a non-string entry, or a string that
 * is not an IP). All four mean the same thing to the transport (there is no
 * address to dial) but a different thing to whoever has to fix the deployment,
 * so the code travels with the error.
 *
 * `resolution-malformed` deliberately gets its own code instead of reusing
 * `resolution-failed`: nothing FAILED — an answer arrived and the gate could not
 * read it — and instead of the closest existing code (`resolution-empty`, "the
 * answer carried no usable entry") it stays separate because the two have
 * different owners (an empty answer is a DNS/deployment answer, a malformed one
 * is the seam contract being broken).
 */
export const OUTBOUND_RESOLUTION_CODES = [
  'resolution-failed',
  'resolution-timeout',
  'resolution-empty',
  'resolution-malformed',
] as const

/** One stable reason code of {@link OutboundResolutionUnverifiedError}. */
export type OutboundResolutionCode = (typeof OUTBOUND_RESOLUTION_CODES)[number]

/**
 * Thrown when a NAME could not be resolved to a usable address list (audit
 * C3-06, 2026-10-04): the request has nothing to dial, so it fails here with a
 * stable `code` instead of falling back to a second, unbounded resolution.
 *
 * Deliberately NOT an {@link OutboundUrlBlockedError}: that one is a verdict
 * about the URL itself (format / scheme / userinfo / redirect), this one is a
 * DNS/deployment failure. `auth.ts`'s `isClassifiedStepFailure` classifies only
 * the former as "authorize again"; telling the user to re-authorize because of
 * a DNS hiccup is the misdiagnosis that rule was narrowed for (2026-09-16 R2).
 */
export class OutboundResolutionUnverifiedError extends Error {
  /** Stable, locale-independent reason this verification failed. */
  readonly code: OutboundResolutionCode

  constructor(code: OutboundResolutionCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'OutboundResolutionUnverifiedError'
    this.code = code
  }
}

/**
 * Deadline of ONE connector outbound request, in milliseconds.
 *
 * Before this existed the request had no deadline at all, so an endpoint that
 * accepted the TCP connection and never answered parked the request until
 * undici's own `headersTimeout` — measured at **300 798 ms**. Because the
 * plugin's lifecycle (boot restore / logout / user switch) is ONE serial chain,
 * a logout queued behind such a request did not run for up to ~5 minutes: the
 * previous user's MCP servers stayed registered and every later operation
 * stacked up. 30 s is far below that window and still generous for a metadata
 * document or a token exchange (the OAuth code exchange keeps its own 60 s
 * budget by passing `timeoutMs` explicitly).
 */
export const OUTBOUND_REQUEST_TIMEOUT_MS = 30_000

/** Optional outbound knobs. `timeoutMs` must be a positive, finite number. */
export interface OutboundFetchOptions {
  /**
   * Deadline override (tests, and a deployment that knows its endpoints are
   * slower). Never fed from a connector definition: a definition must not be
   * able to widen or shorten its own deadline.
   */
  timeoutMs?: number
  /**
   * Locale for the error text this request may throw. Omitted callers get
   * {@link DEFAULT_HOST_LOCALE} (the pre-i18n behaviour); every plugin call
   * site passes the locale resolved from `desktopRuntime` for THIS request.
   */
  locale?: HostLocale
  /**
   * Test seam for the resolution step: how a hostname is resolved. The plugin
   * never sets it — a definition must not be able to replace the resolver.
   */
  resolve?: OutboundHostResolver
}

/** Loopback ranges, used only for routing (loopback is never proxied) and the reserved-name pin. */
function buildLoopbackList(): BlockList {
  const list = new BlockList()
  list.addSubnet('127.0.0.0', 8, 'ipv4')
  list.addSubnet('::1', 128, 'ipv6')
  return list
}

const LOOPBACK_ADDRESSES = buildLoopbackList()

/** Strip the brackets the WHATWG URL parser keeps around IPv6 hosts. */
function bareHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/**
 * Loopback check for one hostname: `localhost` / `*.localhost` (RFC 6761), any
 * 127/8 address, `::1`, or an IPv4-mapped loopback (`BlockList` matches the
 * mapped form against the IPv4 rule). Named `…Literal` to stay distinct from
 * `loopback.ts`'s `isLoopbackHostname`, which serves the package's own HTTP
 * trust fence. This is a ROUTING fact (loopback bypasses any proxy, reserved
 * names are pinned to loopback), not an access verdict.
 */
function isLoopbackLiteral(hostname: string): boolean {
  const bare = bareHostname(hostname).toLowerCase().replace(/\.$/u, '')
  if (bare === 'localhost' || bare.endsWith('.localhost')) return true
  const family = isIP(bare)
  if (family === 0) return false
  return LOOPBACK_ADDRESSES.check(bare, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * Parse and format-check one connector-controlled URL.
 *
 * Accepts http and https to ANY host — public, private, loopback, link-local,
 * IP literal or single-label intranet name (owner decision 2026-12-08, see the
 * module header). Refuses only what the transport cannot or must not speak:
 * an unparseable value, a non-http(s) scheme, and userinfo in the authority.
 * @param rawUrl - the URL as the remote side supplied it.
 * @param what - the flow step naming the URL in the error (e.g. `MCP 端点`).
 * @param locale - locale for the error text (defaults to the product default).
 * @returns the parsed URL when it is allowed.
 * @throws {OutboundUrlBlockedError} when the URL is malformed, not http(s), or carries userinfo.
 */
export function assertOutboundUrlAllowed(rawUrl: string, what: string, locale: HostLocale = DEFAULT_HOST_LOCALE): URL {
  // The step label and every sentence below are rendered HERE, from the locale
  // this call was given — never from a module-level constant.
  const label = stepLabel(locale, what)
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new OutboundUrlBlockedError(hostT(locale, 'outbound.notUrl', { what: label, url: rawUrl }))
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new OutboundUrlBlockedError(hostT(locale, 'outbound.notHttps', { what: label, target: `${parsed.protocol}//${parsed.host}` }))
  }
  // Userinfo would be echoed into error rows / logs / `Response.url` and turned
  // into a Basic header by `urlToHttpOptions`; see the module header.
  if (parsed.username !== '' || parsed.password !== '') {
    throw new OutboundUrlBlockedError(hostT(locale, 'outbound.credentials', { what: label, target: parsed.host }))
  }
  return parsed
}

/**
 * Boolean form for call sites that validate a definition instead of performing
 * a request (the server catalog parser drops the entry on `false`).
 * @param rawUrl - candidate URL.
 * @returns true when {@link assertOutboundUrlAllowed} would accept it.
 */
export function isOutboundUrlAllowed(rawUrl: string): boolean {
  try {
    assertOutboundUrlAllowed(rawUrl, 'url')
    return true
  } catch {
    return false
  }
}

/**
 * Deadline of the transport's OWN name resolution.
 *
 * A resolver that never answers must not park the request: a breach of this
 * budget fails the request with {@link OutboundResolutionUnverifiedError}
 * (`resolution-timeout`) instead of waiting on the system resolver.
 *
 * Magnitude is part of the contract (audit C3-06 gap ①, 2026-10-04): the gate
 * runs BEFORE the request's own deadline starts (`outboundFetch` resolves the
 * name first, then arms `AbortSignal.timeout`), and it runs on the same serial
 * plugin lifecycle chain (boot restore / logout / user switch) that conn-1 was
 * about — so this budget cannot be allowed to converge with, let alone exceed,
 * one request deadline. Concretely: at most half of
 * `OUTBOUND_REQUEST_TIMEOUT_MS` and at most 10 s. Widening it to "an hour"
 * would park exactly the chain this deadline exists to protect, which is why
 * `tests/audit-1004-outbound-resolution-gate.spec.ts` pins both the ratio and
 * the ceiling against the constants themselves (and proves the DEFAULT budget
 * really fires without any `timeoutMs` override).
 */
export const OUTBOUND_RESOLUTION_TIMEOUT_MS = 5_000

/** Test seam: how a hostname is resolved (defaults to `dns.lookup`). */
export type OutboundHostResolver = (hostname: string) => Promise<readonly string[]>

const defaultHostResolver: OutboundHostResolver = async (hostname) => {
  const answers = await lookupHostname(hostname, { all: true, verbatim: true })
  return answers.map(answer => answer.address)
}

/**
 * Whether one entry of a resolver answer is an address literal the pinned
 * transport can dial: a string that `isIP` accepts once trimmed.
 */
function isAddressLiteralEntry(entry: unknown): entry is string {
  return typeof entry === 'string' && isIP(entry.trim()) !== 0
}

/**
 * Bounded, throw-free description of a resolver answer (or one entry of it) for
 * the `resolution-malformed` message. Never echoes more than a few characters
 * of caller-controlled data, and never calls a method that may not exist.
 */
function describeResolutionAnswer(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `array(${value.length})`
  if (typeof value === 'string') return `string "${value.slice(0, 60)}"`
  return typeof value
}

/** Internal sentinel: the gate's own resolution deadline fired (not a resolver error). */
class ResolutionDeadlineExceededError extends Error {}

async function withResolutionDeadline<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ResolutionDeadlineExceededError('outbound resolution deadline exceeded')),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Addresses a loopback NAME (`localhost`, `*.localhost`) is pinned to.
 *
 * RFC 6761 reserves these names for loopback, and the route decision already
 * treats them as loopback (never proxied); pinning them keeps the connection
 * consistent with that decision instead of depending on whether the system
 * resolver knows `*.localhost`. Both families are offered so a local server
 * listening on either one is still reached.
 */
const LOOPBACK_PIN_ADDRESSES: readonly string[] = ['127.0.0.1', '::1']

/**
 * Format-check one connector-controlled URL, decide its route, and resolve the
 * addresses the request will dial.
 *
 * No address is judged here (owner decision 2026-12-08: any network the
 * employee can reach is in scope, private and loopback included). What this
 * call still owns:
 *  - the format verdict of {@link assertOutboundUrlAllowed};
 *  - the proxy route ({@link resolveConnectorProxyRoute}), carried on the
 *    target so the transport cannot pick a different one;
 *  - ONE bounded resolution ({@link OUTBOUND_RESOLUTION_TIMEOUT_MS}) whose
 *    answer `sendPinned` dials, so the request has a single, deadline-bounded
 *    DNS step with stable failure codes rather than an unbounded second lookup
 *    inside the socket stack.
 *
 * Fast paths: an IP literal is pinned to itself, `localhost`/`*.localhost` to
 * {@link LOOPBACK_PIN_ADDRESSES}. Every other name is resolved on every call
 * (no positive cache).
 * @param rawUrl - the URL as the remote side supplied it.
 * @param what - the flow step naming the URL in the error (e.g. `MCP 端点`).
 * @param locale - locale for the error text (defaults to the product default).
 * @param options - resolution seam and deadline (tests inject a resolver so the
 *   result never depends on the runner's DNS).
 * @returns the parsed URL, the addresses it will connect to (never empty in
 *   direct mode, always IP literals; deliberately empty in proxy mode, where the
 *   proxy resolves the name) and the route the transport must take.
 * @throws {OutboundUrlBlockedError} when the URL is malformed, not http(s), or
 *   carries userinfo.
 * @throws {OutboundResolutionUnverifiedError} when the name's addresses could
 *   not be established (resolver error, deadline, empty answer) or the answer
 *   could not be read as a list of address literals (`resolution-malformed`).
 */
export async function resolveOutboundTarget(
  rawUrl: string,
  what: string,
  locale: HostLocale = DEFAULT_HOST_LOCALE,
  options: { resolve?: OutboundHostResolver | undefined; timeoutMs?: number | undefined } = {},
): Promise<OutboundTarget> {
  const url = assertOutboundUrlAllowed(rawUrl, what, locale)
  const bare = bareHostname(url.hostname).toLowerCase().replace(/\.$/u, '')
  // The route is decided here, carried on the target, and used by `sendPinned`
  // — so a request cannot be resolved for a direct connection and then leave
  // through a proxy (or the other way round). Loopback never goes via a proxy.
  const route = resolveConnectorProxyRoute(process.env, url, { loopback: isLoopbackLiteral(bare) })
  if (route.kind === 'proxy') {
    // Proxy mode: the proxy resolves the name, so a local answer would not be
    // the address the connection uses and pinning it would be a fiction.
    return { url, addresses: [], route }
  }
  if (isIP(bare) !== 0) return { url, addresses: [bare], route }
  if (isLoopbackLiteral(bare)) return { url, addresses: LOOPBACK_PIN_ADDRESSES, route }
  const resolve = options.resolve ?? defaultHostResolver
  const budgetMs = options.timeoutMs ?? OUTBOUND_RESOLUTION_TIMEOUT_MS
  const label = stepLabel(locale, what)
  let addresses: readonly string[]
  try {
    addresses = await withResolutionDeadline(Promise.resolve(resolve(bare)), budgetMs)
  } catch (cause) {
    if (cause instanceof ResolutionDeadlineExceededError) {
      throw new OutboundResolutionUnverifiedError('resolution-timeout', hostT(locale, 'outbound.resolutionTimeout', {
        what: label,
        target: url.host,
        timeoutMs: String(budgetMs),
      }), { cause })
    }
    throw new OutboundResolutionUnverifiedError('resolution-failed', hostT(locale, 'outbound.resolutionFailed', {
      what: label,
      target: url.host,
      reason: (cause instanceof Error ? cause.message : String(cause)).slice(0, 200),
    }), { cause })
  }
  // Shape gate (C3-06 gap ②, 2026-10-04). The seam is TYPED `readonly string[]`
  // but a runtime answer can be anything; a non-list, a non-string entry or a
  // string that is not an IP literal is nothing the pinned transport can dial,
  // so it fails here with its own code instead of as a bare `TypeError` deeper
  // down. Nothing is fetched.
  //
  // The "is it even a list" half comes FIRST: `addresses.length` below is the
  // first thing that would throw on `undefined`/`null`.
  const answer: unknown = addresses
  if (!Array.isArray(answer)) {
    throw new OutboundResolutionUnverifiedError('resolution-malformed', hostT(locale, 'outbound.resolutionMalformed', {
      what: label,
      target: url.host,
      detail: describeResolutionAnswer(answer),
    }))
  }
  if (addresses.length === 0) {
    // An answer with no address leaves nothing to dial.
    throw new OutboundResolutionUnverifiedError('resolution-empty', hostT(locale, 'outbound.resolutionEmpty', {
      what: label,
      target: url.host,
    }))
  }
  const malformedIndex = answer.findIndex((entry: unknown) => !isAddressLiteralEntry(entry))
  if (malformedIndex >= 0) {
    throw new OutboundResolutionUnverifiedError('resolution-malformed', hostT(locale, 'outbound.resolutionMalformed', {
      what: label,
      target: url.host,
      detail: `[${malformedIndex}] ${describeResolutionAnswer(answer[malformedIndex])}`,
    }))
  }
  return { url, addresses, route }
}

/**
 * Upper bound, in DECODED bytes, of a connector JSON document read through
 * {@link readOutboundJson} (AUDIT-2026-12-08 B-7).
 *
 * Discovery documents and token answers come from whatever server a connector
 * definition (or a previous discovery hop) names. `Response.json()` buffers the
 * whole body, and the pinned transport decompresses gzip/deflate/br before the
 * caller sees it, so a small compressed answer could expand into an unbounded
 * allocation. Real RFC 9728/8414 documents and token responses are a few KiB;
 * 1 MiB leaves two orders of magnitude of headroom.
 */
export const OUTBOUND_JSON_MAX_BYTES = 1024 * 1024

/** Thrown when a connector JSON document exceeds {@link OUTBOUND_JSON_MAX_BYTES}. */
export class OutboundResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboundResponseTooLargeError'
  }
}

/**
 * Read a connector response body as JSON with a byte cap on the DECODED stream.
 *
 * Counting happens on the bytes the caller would have buffered (after the
 * transport's decompression), and the stream is cancelled as soon as the cap
 * is crossed, so neither a large body nor a decompression bomb is buffered.
 * @param response - the response from {@link outboundFetch}.
 * @param what - the flow step naming the document in the error.
 * @param locale - locale for the error text.
 * @param maxBytes - cap override (tests).
 * @returns the parsed JSON value.
 * @throws {OutboundResponseTooLargeError} when the decoded body exceeds the cap.
 * @throws {SyntaxError} when the body is not JSON (same as `Response.json()`).
 */
export async function readOutboundJson(
  response: Response,
  what: string,
  locale: HostLocale = DEFAULT_HOST_LOCALE,
  maxBytes: number = OUTBOUND_JSON_MAX_BYTES,
): Promise<unknown> {
  const body = response.body
  if (body === null) return JSON.parse('')
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new OutboundResponseTooLargeError(hostT(locale, 'outbound.bodyTooLarge', {
        what: stepLabel(locale, what),
        maxBytes: String(maxBytes),
        host: (() => { try { return new URL(response.url).host } catch { return '' } })(),
      }))
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Redirect policy every connector-controlled request must use (residual C).
 *
 * `fetch` follows redirects by default, so an endpoint could answer `307` with
 * any `Location` and have the POST body — the OAuth authorization code and the
 * PKCE `code_verifier` included — re-sent there. Requests therefore never
 * follow a redirect: the URL the flow named is the only URL that may receive
 * the payload. This is about WHERE a payload goes, not which networks are
 * reachable, so it survives the 2026-12-08 removal of the address policy.
 */
const OUTBOUND_REDIRECT_POLICY = 'manual' as const

/**
 * Whether a response is a redirect this policy refused to follow. Node's
 * undici returns the real 3xx response for `redirect: 'manual'` (the
 * `opaqueredirect` filtered form of the browser spec has status 0), so both
 * shapes are recognized.
 * @param response - the response to classify.
 * @returns true for a redirect, or for an opaque redirect answer.
 */
function isRedirectResponse(response: Response): boolean {
  if (response.type === 'opaqueredirect') return true
  return response.status >= 300 && response.status < 400
}

/** Human-readable redirect detail for error messages (never echoes the body). */
function describeRedirect(response: Response): string {
  let location = ''
  try {
    location = response.headers.get('location') ?? ''
  } catch {
    location = ''
  }
  const status = response.status === 0 ? 'opaqueredirect' : String(response.status)
  const target = location === '' ? '' : ` -> ${location.slice(0, 200)}`
  return `${status}${target}`
}

/**
 * Marker behind which a value carries the outbound origins it may reach.
 *
 * The MCP transport fence cannot know which connector a live transport belongs
 * to, and the SDK's 401 path follows URLs handed out by the RESOURCE server
 * (`WWW-Authenticate: resource_metadata`, then `authorization_servers[0]`).
 * The only component that knows the policy-checked authorization-server facts
 * is the OAuth provider, so the provider attaches them to itself
 * ({@link attachOutboundOrigins}) and the fence reads them back off the
 * transport's provider slot — `_oauthProvider` when the SDK adapted an OAuth
 * provider, `_authProvider` for the `AuthProvider` face the production
 * construction passes ({@link allowedOutboundOriginsOf}). A `Symbol` keeps
 * this out of the provider's public shape and out of JSON.
 */
export const OUTBOUND_ALLOWED_ORIGINS = Symbol('zeokeel.connectors.outbound.allowed-origins')

/** The origin of one URL, or null when it does not parse. */
export function originOfUrl(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  try {
    return new URL(raw).origin
  } catch {
    return null
  }
}

/**
 * Attach the outbound origins `target` is allowed to reach besides its own.
 *
 * Origins that do not parse are dropped (the caller passes definition- or
 * discovery-supplied spellings); duplicates collapse.
 * @param target - the object to tag (the OAuth provider).
 * @param origins - candidate URLs/origins.
 * @returns the same object, for chaining.
 */
export function attachOutboundOrigins<T extends object>(
  target: T,
  origins: Iterable<string | undefined | null>,
): T {
  const allowed = new Set<string>()
  for (const candidate of origins) {
    const origin = originOfUrl(candidate)
    if (origin !== null) allowed.add(origin)
  }
  Object.defineProperty(target, OUTBOUND_ALLOWED_ORIGINS, { value: allowed, enumerable: false })
  return target
}

/**
 * The origins attached by {@link attachOutboundOrigins}, or null when the value
 * carries none (an unknown/foreign provider): callers then fall back to the
 * general policy instead of pretending to know a scope.
 * @param value - the provider (or anything).
 * @returns the origin set, or null.
 */
export function allowedOutboundOriginsOf(value: unknown): ReadonlySet<string> | null {
  if (typeof value !== 'object' || value === null) return null
  const attached = (value as { [OUTBOUND_ALLOWED_ORIGINS]?: unknown })[OUTBOUND_ALLOWED_ORIGINS]
  return attached instanceof Set ? attached : null
}

/**
 * Fetch a connector-controlled URL with the URL format check AND the redirect
 * fence applied in one place, so no call site can perform one without the
 * other.
 *
 * The request is performed by {@link sendPinned} against the addresses
 * {@link resolveOutboundTarget} resolved (one bounded resolution, no second
 * lookup in the socket stack). `redirect: 'manual'` stays part of the
 * contract even though the pinned transport has no redirect logic: the policy
 * is stated in one place, and a future transport change cannot silently
 * reintroduce following.
 *
 * Every request also carries a deadline (conn-1): `init.signal` can only
 * SHORTEN it (the abort fires when either the caller's signal or the deadline
 * fires), never extend it, so a hung endpoint cannot park the caller's serial
 * lifecycle chain. A breach throws {@link OutboundTimeoutError} — the ordinary
 * failure path, so the caller reports it instead of silently continuing.
 * @param rawUrl - the URL as the remote side supplied it.
 * @param what - the flow step naming the URL in the error (e.g. `OAuth token 端点`).
 * @param init - request options; `redirect` is forced to `manual`.
 * @param options - deadline override (defaults to {@link OUTBOUND_REQUEST_TIMEOUT_MS})
 *   and the locale for this request's error text.
 * @returns the response, which is guaranteed not to be a redirect.
 * @throws {OutboundUrlBlockedError} when the URL fails the format check or the
 *   remote side answered with a redirect.
 * @throws {OutboundTimeoutError} when the request outlived its deadline.
 */
export async function outboundFetch(
  rawUrl: string,
  what: string,
  init: RequestInit = {},
  options: OutboundFetchOptions = {},
): Promise<Response> {
  const locale = options.locale ?? DEFAULT_HOST_LOCALE
  const label = stepLabel(locale, what)
  // Format check + route + bounded resolution in one call; its answer is what
  // the connection dials.
  const target = await resolveOutboundTarget(
    rawUrl,
    what,
    locale,
    options.resolve === undefined ? {} : { resolve: options.resolve },
  )
  const deadlineMs = options.timeoutMs ?? OUTBOUND_REQUEST_TIMEOUT_MS
  // `AbortSignal.timeout` answers a bare RangeError for these; name the option
  // instead so a misconfigured deployment sees what to fix.
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new RangeError(hostT(locale, 'outbound.badDeadline', { timeoutMs: String(deadlineMs) }))
  }
  const deadline = AbortSignal.timeout(deadlineMs)
  const caller = init.signal ?? null
  let response: Response
  try {
    response = await sendPinned(target, {
      ...init,
      redirect: OUTBOUND_REDIRECT_POLICY,
      signal: caller === null ? deadline : AbortSignal.any([caller, deadline]),
    })
  } catch (cause) {
    // A caller abort (user cancel, teardown) is that caller's own outcome and
    // keeps its own error; only the deadline becomes a deadline report.
    if (deadline.aborted && !(caller?.aborted ?? false)) {
      throw new OutboundTimeoutError(hostT(locale, 'outbound.timeout', {
        what: label,
        timeoutMs: String(deadlineMs),
        host: target.url.host,
      }))
    }
    throw cause
  }
  if (isRedirectResponse(response)) {
    throw new OutboundUrlBlockedError(
      hostT(locale, 'outbound.redirect', { what: label, detail: describeRedirect(response), host: target.url.host }),
    )
  }
  return response
}
