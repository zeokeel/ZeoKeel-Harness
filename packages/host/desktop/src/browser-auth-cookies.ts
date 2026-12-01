/**
 * 启动期清理上一代进程遗留的 BrowserAuth cookie（2026-12-01 现场白屏）。
 *
 * 上游 `connection` 的 `dsh-auth-<base64url(sha256(host:port))>` 是 Max-Age 30 天的
 * 持久、host-only cookie，而 Chromium 发送 cookie **不看端口**。桌面每次启动由
 * `port=0` 让 OS 分配新端口 ⇒ authority 变、cookie 名变；旧条目既不会被覆盖，也
 * 永远不会再通过服务端验签（`payload.authority` 不匹配），只剩请求头里的字节。
 * 69 条以上就把 Cookie 头推过 Node 默认 16 KiB 的 `maxHeaderSize`，页面请求被本地
 * 服务以 431 拒绝（空 body），而 431 不触发 `did-fail-load` ⇒ 窗口全白、日志静默。
 *
 * 清理总是删除**当前 origin** 上全部 `dsh-auth-*`：首屏 URL 固定携带本次 launch
 * token，303 换票会在任何页面/API 请求之前重签当前 authority 的 cookie。不按
 * "当前 authority 的名"保留，是因为推导 hash 等于复制上游命名，上游改名后清理会
 * 静默失效；按前缀删与推导方式解耦。登录态不在这里（`$DSH_HOME/session.json`），
 * 删除这些条目不会让用户登出。
 *
 * @module dsh-plugin-desktop/browser-auth-cookies
 */

/** 上游 `connection` 的 BrowserAuth cookie 前缀；名字其余部分是 authority 的哈希。 */
export const BROWSER_AUTH_COOKIE_PREFIX = 'dsh-auth-'

/**
 * 只用到"按 URL 列举 + 按名字删除"的最小 cookie jar。Electron 的
 * `session.cookies`（`Cookies`）结构上满足它，测试可以传纯对象。
 */
export interface BrowserAuthCookieStore {
  /**
   * @param filter - 只填 `url`；Electron 按 URL 匹配 host/path（端口不参与 cookie 匹配）。
   * @returns 该 URL 作用域内的 cookie 列表。
   */
  get(filter: { readonly url: string }): Promise<readonly { readonly name: string }[]>
  /**
   * @param url - 与列举时相同的 origin。
   * @param name - 要删除的 cookie 名。
   */
  remove(url: string, name: string): Promise<void>
}

/** 复制现有日志口径：错误不吞掉原因，但绝不把整个异常对象拼进用户日志。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 删除 `origin` 上所有 `dsh-auth-*`，保留其它 cookie（`dsh-desktop-env` 等）。
 *
 * 单条删除失败只上报并继续；列举失败返回 0，绝不阻断启动。返回实际删除条数，
 * 供调用方/测试断言。
 * @param store - 本次窗口默认 session 的 cookie jar。
 * @param origin - 本次 shell 的 origin（含端口）。
 * @param warn - 非致命失败的逐行上报；缺省丢弃。
 * @returns 实际删除的条数。
 */
export async function clearBrowserAuthCookies(
  store: BrowserAuthCookieStore,
  origin: string,
  warn: (message: string) => void = () => {},
): Promise<number> {
  let cookies: readonly { readonly name: string }[]
  try {
    cookies = await store.get({ url: origin })
  } catch (error) {
    warn(`could not list browser-auth cookies: ${describeError(error)}`)
    return 0
  }
  let removed = 0
  for (const cookie of cookies) {
    if (!cookie.name.startsWith(BROWSER_AUTH_COOKIE_PREFIX)) continue
    try {
      await store.remove(origin, cookie.name)
      removed += 1
    } catch (error) {
      warn(`could not remove a stale browser-auth cookie: ${describeError(error)}`)
    }
  }
  return removed
}
