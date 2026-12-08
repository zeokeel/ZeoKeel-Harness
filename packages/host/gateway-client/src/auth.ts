import { loadElectronModule } from './electron.ts'
import type { Session } from './config.ts'
import { DEFAULT_HOST_LOCALE, hostCopy, type HostLocale } from '@zeokeel/dsh-host-locale'

export type AuthErrorKind = 'invalid_credentials' | 'auth_expired' | 'network' | 'server_error'

/**
 * "这个 401 **就是**令牌无效/缺令牌"的码集合（R21-A2-01，客户端一半）。
 *
 * 服务端（`serverauth`）在 401 上共用三个码，语义并不相同：
 *  - `AUTH_REQUIRED`（没带令牌）、`AUTH_FAILED`（令牌无效/已过期/被吊销）—— 只有这两个
 *    是"重新登录能解决"；
 *  - `AUDITOR_NOT_ALLOWED`（审计账号不可登录客户端）—— **账号类型被拒**，凭据本身没问题
 *    （登录面由 `login()` 单独分流给"请用管理后台"的文案）。
 *
 * 为什么必须按码分流：`AuthError('auth_expired')` 在 auth-gate 的 13 处调用点会
 * `ctx.zeokeelSession.clearIfCurrent(该次请求用的令牌)`（R22-V1-N3：只在"当前会话仍是
 * 发起这次请求时那一个"时才清），而 `clear()` 会**删掉磁盘上的 `$DSH_HOME/session.json`**
 * —— 把"账号/动作被禁"或"服务端读不了认证存储（500）"误判成"令牌无效"，等于一次存储
 * 抖动、或一次不该发生的 401，就把全体在线员工登出并抹掉本机令牌（LDAP/OIDC 还要重走
 * IdP）。服务端那一半（存储故障回 500）见 R21-A2-01 的 FIX-2 泳道。
 */
const AUTH_EXPIRED_CODES: readonly string[] = ['AUTH_REQUIRED', 'AUTH_FAILED']

/**
 * 服务端"先改密"守卫的稳定错误码（`serverauth/handler.go` 对
 * `password_must_change` 用户白名单外的一切接口回 `403 {error:{code}}`）。
 *
 * 它**必须**在客户端被当成契约而不是一句文案：`fetchJSON` 会把它放进
 * `ApiError.code`，auth-gate 的代理层按码回 403 + 可操作路径（此前被压成
 * `502 {"error":"gateway error: …"}` ⇒ 码丢了、面板只剩一句被包了一层的文本，
 * 任何"把用户送回改密页"的分支都无从下手）。R15B-02，2026-09-25。
 */
export const PASSWORD_CHANGE_REQUIRED_CODE = 'PASSWORD_CHANGE_REQUIRED'

/**
 * 该错误是不是"服务端要求先改密"。
 *
 * 判据只看码（不看 message）：服务端文案是中文散文、可随时改，而码是稳定契约
 * —— 与 `AccountSection` 从"嗅探中文原文"改为"读稳定码"是同一口径。
 * @param cause - 任意被捕获的值。
 * @returns true 表示必须先改密再重试。
 */
export function isPasswordChangeRequired(cause: unknown): boolean {
  return cause instanceof ApiError && cause.code === PASSWORD_CHANGE_REQUIRED_CODE
}

/**
 * 「先改密」应答里给界面的动作名（R15B-02）。
 *
 * 与 `code` 一样是**跨端契约**：面板/账号页据此把用户送到改密页，而不是各写各的
 * 文案匹配。客户端已有的那条路径是 `/change-password`（auth-gate 的精确路由，
 * 也是索引渲染在 `mustChangePassword` 时给出的页面）。
 */
export const PASSWORD_CHANGE_REQUIRED_ACTION = 'change-password'

/**
 * User-facing message per auth failure kind (shown by the login page).
 *
 * 这些消息**用户可见**: 登录页把 `AuthError.message` 原样渲染出来, 所以按宿主
 * 语言取文案。语言由调用方**按请求**解析后传入(见 auth-gate.ts 的 hostLocale);
 * 缺省中文 = 历史行为(account-card 等不发语言的调用方行为不变)。
 * @param kind - 认证失败类别。
 * @param locale - 宿主语言。
 * @returns 该语言的用户可见文案。
 */
export function authErrorMessage(kind: AuthErrorKind, locale: HostLocale = DEFAULT_HOST_LOCALE): string {
  switch (kind) {
    case 'invalid_credentials':
      return hostCopy(locale, '账号或密码错误', 'Incorrect username or password')
    case 'auth_expired':
      return hostCopy(locale, '登录已过期，请重新登录', 'Your session has expired. Please sign in again.')
    case 'network':
      return hostCopy(locale, '网络错误，请检查网络连接', 'Network error — check your connection')
    case 'server_error':
      return hostCopy(locale, '服务端错误，请稍后重试', 'Server error — please try again later')
  }
}

export class AuthError extends Error {
  constructor(
    public kind: AuthErrorKind,
    message?: string,
    locale: HostLocale = DEFAULT_HOST_LOCALE,
  ) {
    super(message ?? authErrorMessage(kind, locale))
    this.name = 'AuthError'
  }
}

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    /** 服务端原始 HTTP 状态码(2026-09-02 归属权:上传错误转发须透传,
     *  否则 VERSION_EXISTS=409 / APP_LOCKED=403 / NOT_FOUND=404 被压平成 422)。 */
    public status?: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * Normalize a user-entered server URL: trim whitespace and strip one or more
 * trailing slashes so `https://host/` and `https://host` behave identically.
 * The login page brands/methods probes and every gateway request go through
 * here — a trailing slash must never produce `//api/...` path segments.
 */
export function normalizeServerURL(input: string): string {
  let s = input.trim()
  // Strip trailing slashes (multiple, per user requests). Done with a plain
  // loop rather than regex so no backslash escapes are involved.
  while (s.length > 0 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

async function electronSessionFetch(): Promise<typeof fetch | null> {
  const mod = await loadElectronModule()
  const f = mod?.session?.defaultSession?.fetch
  return typeof f === 'function' ? (f as typeof fetch) : null
}

export async function gatewayFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const sessionFetch = await electronSessionFetch()
  const url = typeof input === 'string' ? input : input.toString()
  if (sessionFetch) return sessionFetch(url, init)
  return fetch(input, init)
}

/**
 * Re-check that a server URL is allowed on every use (not only at login):
 * https, or http restricted to loopback hosts. Prevents a persisted session
 * from steering credentials or tokens at an arbitrary http:// target later.
 */
export function assertServerURLAllowed(serverURL: string): void {
  let parsed: URL
  try {
    parsed = new URL(serverURL)
  } catch {
    throw new AuthError('server_error', 'invalid server url')
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new AuthError('server_error', 'server must use https (http only for localhost)')
  }
}

/**
 * 服务端登录类响应里的用户字段（`Session` 的可选部分）。
 *
 * 密码登录（`/auth/login`）与扫码登录（`qr/poll` 的 `done`）返回的是**同一套**
 * 字段；形状在这里只声明一次，`sessionFromLoginPayload()` 是唯一的构造点。
 */
export interface LoginPayloadUser {
  username?: string
  role?: string
  source?: string
  password_changeable?: boolean
  /** 服务端 users.display_name；扫码登录的 RBAC 姓名也走这个字段。 */
  display_name?: string
}

/**
 * 服务端登录类响应的共享形状：`token` + `user` + `must_change_password`。
 *
 * 扫码 `done` 的 `user` 是必给语义（设计文档 §4.3），但类型上仍可选：这个接口
 * 描述的是**线上载荷**，客户端必须自己校验缺字段，而不是假设服务端一定给。
 */
export interface LoginPayload {
  token?: string
  user?: LoginPayloadUser
  must_change_password?: boolean
}

/**
 * 用服务端登录载荷构造会话（**唯一**实现）。
 *
 * 为什么必须共享：密码登录与扫码登录各拼一份 `Session` 会漂移。最容易漏的是
 * `must_change_password` —— 管理员重置密码后，服务端会对白名单外的每个接口回
 * 403，客户端漏掉这个标记就会跳过强制改密页，用户进应用后处处失败却看不出原因。
 *
 * @param serverURL - 服务端地址（尾部斜杠会被归一）。
 * @param data - 服务端响应（`token` + `user` + `must_change_password`）。
 * @param username - 显式账号。密码登录传用户输入（保持历史行为：服务端回显的
 *   `user.username` 可能只是规范化后的值）；扫码登录没有输入账号，缺省取载荷里的
 *   `user.username`。
 * @returns 已建立的会话。
 */
export function sessionFromLoginPayload(
  serverURL: string, data: LoginPayload, username?: string, provider?: string,
): Session {
  const server = normalizeServerURL(serverURL)
  if (!data.token) throw new AuthError('server_error', 'missing token in response')
  const resolved = username ?? data.user?.username
  if (resolved === undefined || resolved === '') throw new AuthError('server_error', 'missing username in response')
  const sess: Session = { serverURL: server, username: resolved, token: data.token }
  if (data.user?.role) sess.role = data.user.role
  // 0057: 来源/可改密标志(客户端判断改密入口); 强制改密标记驱动登录后拦截。
  // exactOptionalPropertyTypes: 仅在值存在时赋值, 不写 undefined。
  if (data.user?.source !== undefined) sess.source = data.user.source
  if (data.user?.password_changeable !== undefined) sess.passwordChangeable = data.user.password_changeable
  if (data.must_change_password === true) sess.mustChangePassword = true
  const displayName = data.user?.display_name?.trim() ?? ''
  if (displayName !== '') sess.displayName = displayName
  if (provider !== undefined && provider !== '') sess.provider = provider
  return sess
}

/**
 * 扫码登录 `done` → 会话（`qr/poll` 宿主路由的入口）。
 *
 * 参数按服务端 `done` 响应的三个字段拆开，调用方不需要（也不允许）自己拼
 * `{ token, user, must_change_password }` 以外的形状。`token` 只在这里被消费，
 * 绝不进 URL / 日志 / 页面（设计文档 §4.3）。
 * @param serverURL - 服务端地址。
 * @param token - 服务端签发的一次性登录令牌（只在首个 done 响应里出现）。
 * @param user - 服务端返回的用户信息。
 * @param mustChangePassword - 服务端要求先改密。
 * @param username - 缺省账号（正常路径不需要：`done.user.username` 必给）。
 * @returns 已建立的会话。
 */
export function loginWithToken(
  serverURL: string,
  token: string,
  user?: LoginPayloadUser,
  mustChangePassword?: boolean,
  username?: string,
  provider?: string,
): Session {
  return sessionFromLoginPayload(serverURL, {
    token,
    ...(user === undefined ? {} : { user }),
    ...(mustChangePassword === undefined ? {} : { must_change_password: mustChangePassword }),
  }, username, provider)
}

/**
 * 登录网关。`locale` 只影响**本地生成**的用户可见文案(账号或密码错误等);
 * 服务端下发的消息原样透出(服务端文案不在 i18n 范围内)。
 * @param serverURL - 服务端地址(尾部斜杠会被归一)。
 * @param username - 账号。
 * @param password - 密码。
 * @param locale - 宿主语言(调用方按请求解析)。
 * @returns 已建立的会话。
 */
export async function login(
  serverURL: string, username: string, password: string, locale: HostLocale = DEFAULT_HOST_LOCALE,
): Promise<Session> {
  const server = normalizeServerURL(serverURL)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    assertServerURLAllowed(server)
    const res = await gatewayFetch(`${server}/api/client/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: controller.signal,
    })
    if (res.status === 401) {
      // v3b: 审计账号拒绝登录客户端(AUDITOR_NOT_ALLOWED)——给出明确提示。
      const body = await res.json().catch(() => null) as { error?: { code?: string } } | null
      if (body?.error?.code === 'AUDITOR_NOT_ALLOWED') {
        throw new AuthError('server_error', hostCopy(
          locale,
          '审计账号不可登录客户端,请使用管理后台',
          'Audit accounts cannot sign in to the desktop client. Please use the admin console.',
        ))
      }
      throw new AuthError('invalid_credentials', undefined, locale)
    }
    if (!res.ok) throw new AuthError('server_error', `HTTP ${res.status}`)
    // 会话构造与扫码登录共用 sessionFromLoginPayload()（见其注释：两份会漂移）。
    // 账号取**用户输入**（传第三参），服务端回显的 username 不覆盖它。
    return sessionFromLoginPayload(server, (await res.json()) as LoginPayload, username, 'local')
  } catch (e) {
    if (e instanceof AuthError) throw e
    if (controller.signal.aborted) throw new AuthError('network', 'timeout')
    throw new AuthError('network', e instanceof Error ? e.message : 'network error')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 0057 员工自助改密(本地认证用户): 成功后服务端吊销该用户全部令牌(含当前),
 * 调用方必须清除本地会话并让用户重新登录。
 * 失败时抛出携带服务端中文消息的错误(原密码错误/外部用户/长度不足等)。
 */
export async function changePassword(
  serverURL: string,
  token: string,
  oldPassword: string,
  newPassword: string,
): Promise<void> {
  const server = normalizeServerURL(serverURL)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    assertServerURLAllowed(server)
    const res = await gatewayFetch(`${server}/api/client/v2/auth/password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ old_password: oldPassword, new_password: newPassword }),
      signal: controller.signal,
    })
    if (res.ok) return
    const data = await res.json().catch(() => null) as { error?: { message?: string } } | null
    const message = data?.error?.message ?? `HTTP ${res.status}`
    if (res.status === 401 || res.status === 403) throw new AuthError('invalid_credentials', message)
    throw new ApiError(`HTTP_${res.status}`, message)
  } catch (e) {
    if (e instanceof AuthError || e instanceof ApiError) throw e
    if (controller.signal.aborted) throw new AuthError('network', 'timeout')
    throw new AuthError('network', e instanceof Error ? e.message : 'network error')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 网关 JSON 响应体的上限（AUDIT-2026-12-08 D-9）。bootstrap/目录是这里最大的响应，
 * 现网在百 KB 量级；16 MiB 只用来挡住异常/恶意的无界 body。
 */
export const MAX_GATEWAY_JSON_BYTES = 16 * 1024 * 1024

/** 响应体超过 {@link MAX_GATEWAY_JSON_BYTES}。 */
class ResponseTooLarge extends Error {}

/**
 * 带上限、受取消信号约束地读完响应体。
 *
 * 显式与 `signal` 赛跑而不是只依赖 fetch 自己把 abort 传进 body 流：替身/某些实现的
 * body 流并不感知请求的 signal，那样慢 body 仍会无限挂起。
 */
async function readBoundedJSON(
  res: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<{ readonly data: any, readonly parseFailed: boolean }> {
  const declared = Number(res.headers?.get?.('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) throw new ResponseTooLarge()
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => { reject(signal.reason ?? new Error('aborted')) }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  aborted.catch(() => undefined)
  try {
    const body = res.body as ReadableStream<Uint8Array> | null | undefined
    // 不带可读流的 Response 形态（部分 fetch 实现/替身只给 json()）：仍受同一超时约束。
    if (body === null || body === undefined || typeof body.getReader !== 'function') {
      try {
        return { data: await Promise.race([res.json(), aborted]), parseFailed: false }
      } catch (cause) {
        if (signal.aborted) throw cause
        return { data: null, parseFailed: true }
      }
    }
    const text = await readStream(body, aborted, maxBytes)
    try {
      return { data: JSON.parse(text), parseFailed: false }
    } catch {
      return { data: null, parseFailed: true }
    }
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

async function readStream(body: ReadableStream<Uint8Array>, aborted: Promise<never>, maxBytes: number): Promise<string> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted])
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new ResponseTooLarge()
      chunks.push(value)
    }
  } catch (cause) {
    await reader.cancel().catch(() => undefined)
    throw cause
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

export async function fetchJSON(
  serverURL: string,
  path: string,
  opts: { token?: string; method?: string; body?: unknown; timeoutMs?: number; locale?: HostLocale } = {},
): Promise<any> {
  const server = normalizeServerURL(serverURL)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15000)
  let res: Response
  try {
    assertServerURLAllowed(server)
    res = await gatewayFetch(`${server}${path}`, {
      method: opts.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    if (e instanceof AuthError) throw e
    if (controller.signal.aborted) throw new AuthError('network', 'timeout')
    throw new AuthError('network', e instanceof Error ? e.message : 'network error')
  }

  // D-9：读 body 也在同一个超时预算里（此前头一到就 clearTimeout，慢 body 无限挂起），
  // 并且有大小上限。
  let data: any = null
  let parseFailed = false
  try {
    ({ data, parseFailed } = await readBoundedJSON(res, controller.signal, MAX_GATEWAY_JSON_BYTES))
  } catch (e) {
    if (e instanceof ResponseTooLarge) {
      throw new ApiError('RESPONSE_TOO_LARGE', `response exceeds ${String(MAX_GATEWAY_JSON_BYTES)} bytes`, res.status)
    }
    if (controller.signal.aborted) throw new AuthError('network', 'timeout')
    throw new AuthError('network', e instanceof Error ? e.message : 'network error')
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    const env = data?.error
    const code = (env?.code as string) ?? `HTTP_${res.status}`
    const message = (env?.message as string) ?? `HTTP ${res.status}`
    // R21-A2-01：只有 **401 + "令牌无效"形状** 才算 `auth_expired`（= 清会话 + 删
    // 本机令牌）。两条都必须判：
    //  - 状态码必须是 401：服务端存储故障会回 500（FIX-2 定义），旧实现只看码，
    //    于是一个带 `AUTH_FAILED`/`AUTH_REQUIRED` 码的 5xx 也会把用户登出；
    //  - 码必须是 `AUTH_REQUIRED`/`AUTH_FAILED`（或服务端没给码的老形态
    //    `HTTP_401`）：`AUDITOR_NOT_ALLOWED` 这类 401 的凭据是好的，登出无意义
    //    且会连带删掉本机令牌 —— 按普通 `ApiError` 上报即可。
    const tokenInvalid = res.status === 401 && (code === 'HTTP_401' || AUTH_EXPIRED_CODES.includes(code))
    if (tokenInvalid) {
      throw new AuthError('auth_expired', message)
    }
    throw new ApiError(code, message, res.status)
  }
  // 防御: 期望 JSON 的 API 却返回了 HTML(如误指向门户首页/SPA 或代理劫持)。
  // 早失败给出明确提示,而不是把 HTML 当 JSON 解析失败成含糊的 UPSTREAM。
  // 这两条**用户可见**(经 auth-gate 的 { error } 回到能力中心面板),故按宿主语言取;
  // `opts.locale` 由调用方按请求解析后传入,缺省中文 = 历史行为。
  if (parseFailed && res.status !== 204) {
    const ct = res.headers.get('content-type') ?? ''
    const locale = opts.locale ?? DEFAULT_HOST_LOCALE
    if (ct.includes('text/html')) {
      throw new ApiError('NOT_JSON', hostCopy(
        locale,
        '服务端返回了 HTML 页面而非 JSON,请确认地址指向 API 服务根,而非门户/SPA 页面',
        'The server returned an HTML page instead of JSON; make sure the address points at the API root, not a portal/SPA page',
      ))
    }
    throw new ApiError('UPSTREAM', hostCopy(locale, '网关响应不是合法 JSON', 'The gateway response is not valid JSON'))
  }
  return data
}
