import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserRuntime } from '../src/runtime.ts'
import { BrowserError } from '../src/errors.ts'
import { BrowserStore } from '../src/store.ts'
import { classifyNavigation } from '../src/guard.ts'
import type { NativeSession } from '../src/electron-adapter.ts'

/**
 * 模型可达的导航入口对**本机 / 内网主机**的口径（2026-12-08 仓库所有者决策）。
 *
 * 2026-09-21 三/四轮审计曾让 `browser_navigate` / `window.open` / `browser_download` /
 * `will-navigate` / `will-redirect` / `will-frame-navigate` 一律拒本机目标（含 shell
 * origin）。2026-12-08 定案：智能体是员工的分身，员工能访问的它都能访问 ⇒ 本机、私网、
 * 内网主机与公网一样放行。宿主控制面的保护留在它自己那一层：标签分区里没有
 * `dsh-auth-*`（audit-0921-credential-isolation.spec.ts）+ 回环写面的持有性证明
 * （loopback.ts）。仍然拒的只有：
 *  - 非 web / 危险 scheme（`javascript:`、`chrome:`、`file:` …，见 guard.classifyNavigation）；
 *  - Node 解析不出的绝对 URL（读不出 scheme 就无法证明它在允许集里）；
 *  - `browser_eval` 在途时页面自发的顶层导航（window.location 不可 shim 的兜底）。
 */

/** 捕获 `setWindowOpenHandler` 装上的那个回调（window.open / target=_blank 的唯一闸门）。 */
let capturedWindowOpen: ((details: { url: string }) => { action: string }) | undefined

class MockView {
  partition = ''
  session: MockSession | undefined
  /** 视图上注册的事件监听器（本用例要直接触发 will-navigate / will-redirect）。 */
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  attach(): void {}
  setBounds(): void {}
  setVisible(): void {}
  detach(): void {}
  moveToTop(): void {}
  destroy(): void {}
  moveAbove(): void {}
  get webContents(): never {
    return {
      cdp: { isAttached: () => false, attach: () => {}, detach: () => {}, sendCommand: async () => ({}), on: () => {}, removeListener: () => {} },
      loadURL: async () => {},
      getURL: () => 'about:blank',
      getTitle: () => 'mock',
      setZoomFactor: () => {},
      getZoomFactor: () => 1,
      downloadURL: () => {},
      focus: () => {},
      insertCSS: async () => '',
      removeInsertedCSS: async () => {},
      openDevTools: () => {},
      isDevToolsOpened: () => false,
      closeDevTools: () => {},
      setWindowOpenHandler2: () => {},
      executeJavaScript: async () => undefined,
      capturePage: async () => { throw new Error('unused') },
      setAudioMuted: () => {},
      isAudioMuted: () => false,
      isLoading: () => false,
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = this.listeners.get(event) ?? []
        list.push(listener)
        this.listeners.set(event, list)
      },
      removeListener: () => {},
      session: this.session ?? new MockSession(),
      setWindowOpenHandler: (cb: (details: { url: string }) => { action: string }) => { capturedWindowOpen = cb },
      close: () => {},
      isDestroyed: () => false,
    } as never
  }
}

class MockSession {
  clearStorageData = async (): Promise<void> => {}
  clearCache = async (): Promise<void> => {}
  setPermissionRequestHandler = (): void => {}
  setPermissionCheckHandler = (): void => {}
  on(): void {}
  removeListener(): void {}
}

class MockAdapter {
  readonly partitionSession = new MockSession()
  readonly createdViews: MockView[] = []
  createView(): never {
    const view = new MockView()
    view.session = this.partitionSession
    this.createdViews.push(view)
    return view as never
  }
  createMaskView(): never {
    const view = new MockView()
    view.session = this.partitionSession
    return view as never
  }
  createBrowserWindow(): never {
    return {
      loadURL: async () => {},
      show: () => {}, hide: () => {}, focus: () => {},
      isVisible: () => false, isDestroyed: () => false, close: () => {},
      setTitle: () => {},
      getContentSize: () => ({ width: 1100, height: 780 }),
      contentView: { addChildView: () => {}, removeChildView: () => {} },
      onResize: () => () => {}, onClosed: () => () => {}, focusPage: () => {},
    } as never
  }
  getSession(): NativeSession { return this.partitionSession }
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const SHELL = 'http://127.0.0.1:45678'

function makeRuntime(withShellOrigin = true): { runtime: BrowserRuntime, adapter: MockAdapter } {
  const dir = join(process.cwd(), 'tests', `.shell-origin-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  dirs.push(dir)
  const adapter = new MockAdapter()
  const runtime = new BrowserRuntime(adapter as never, {}, undefined, 'persist:test-part', {
    store: new BrowserStore({ dir }),
  })
  if (withShellOrigin) runtime.setShellOrigin(SHELL)
  return { runtime, adapter }
}

async function navigateOutcome(runtime: BrowserRuntime, url: string): Promise<string> {
  return await runtime.navigate(1, url).then(
    () => 'resolved',
    (err: unknown) => (err instanceof BrowserError ? err.code : String(err)),
  )
}

describe('本机 / 内网目标与公网同等放行（2026-12-08 智能体 = 员工分身）', () => {
  it('browser_navigate 到 localhost / 私网 / 内网主机 / shell origin 不再 navigation-blocked', async () => {
    const { runtime } = makeRuntime()
    for (const url of [
      'http://127.0.0.1:5173/',
      'http://localhost:3000/app',
      'http://[::1]:8080/',
      'http://10.0.0.8/wiki',
      'http://192.168.1.20:8443/',
      'http://intranet.example.internal/',
      `${SHELL}/browser-shell`,
    ]) {
      expect(await navigateOutcome(runtime, url), url).not.toBe('navigation-blocked')
    }
    await runtime.dispose()
  })

  it('window.open 到本机目标照常开新标签（不记 denied）', async () => {
    const { runtime } = makeRuntime()
    capturedWindowOpen = undefined
    await runtime.open('https://a.example')
    expect(capturedWindowOpen, '建 tab 时必须装 setWindowOpenHandler').toBeTypeOf('function')
    const before = runtime.listTabs().length
    capturedWindowOpen!({ url: 'http://127.0.0.1:5173/dashboard' })
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(runtime.listTabs().length).toBe(before + 1)
    expect(runtime.opLog.some(op => /window\.open denied/u.test(op.summary))).toBe(false)
    await runtime.dispose()
  })

  it('browser_download 到本机目标不被拒', async () => {
    const { runtime } = makeRuntime()
    await runtime.open('https://a.example')
    await expect(runtime.downloadUrl('http://127.0.0.1:5173/export.csv')).resolves.toBeUndefined()
    await runtime.dispose()
  })

  it('页面自发导航 / 服务端重定向到本机不被取消，且不再注册 will-frame-navigate 闸门', async () => {
    const { runtime, adapter } = makeRuntime()
    await runtime.open('https://a.example')
    const view = adapter.createdViews.at(-1)!
    for (const event of ['will-navigate', 'will-redirect']) {
      const state = { prevented: false }
      const handler = view.listeners.get(event)?.[0]
      expect(handler, `${event} 闸门（eval 在途兜底）必须仍在`).toBeTypeOf('function')
      handler!({ preventDefault: () => { state.prevented = true } }, 'http://127.0.0.1:5173/')
      expect(state.prevented, event).toBe(false)
    }
    expect(view.listeners.get('will-frame-navigate')).toBeUndefined()
    await runtime.dispose()
  })

  it('仍然拒：非 web scheme 与解析不出的绝对 URL（scheme 判定的前提）', async () => {
    const { runtime } = makeRuntime()
    for (const raw of [
      'javascript:alert(1)',
      'chrome://settings',
      'file:///etc/hosts',
      'http://[::ffff:0177.0.0.1]:8080/',
    ]) {
      expect(await navigateOutcome(runtime, raw), JSON.stringify(raw)).toBe('navigation-blocked')
    }
    expect(classifyNavigation('http://127.0.0.1:5173/')).toBe('allow')
    expect(classifyNavigation('https://example.com/')).toBe('allow')
    await runtime.dispose()
  })

  it('browser_eval 执行期间，页面自己发起的顶层导航一律被拒（window.location 不可 shim 的兜底）', async () => {
    // 2026-10-23 batch1-fix 审计 P0-1：真实 Chromium 里 `window.location` 与
    // `location.href/assign/replace/reload` 是 own + non-configurable
    // （[LegacyUnforgeable]），页面侧 shim 拿不到它们。因此 eval 期间的兜底只能是
    // 宿主导航闸：只要有一次 eval 在途，顶层导航（含重定向）就不许发生。
    const { runtime, adapter } = makeRuntime(false)
    await runtime.open('https://a.example')
    const view = adapter.createdViews.at(-1)
    expect(view, '应能拿到刚创建的标签视图').toBeDefined()
    const fire = (event: string, url: string): boolean => {
      const state = { prevented: false }
      const handler = view!.listeners.get(event)?.[0]
      expect(handler, `标签视图必须注册 ${event} 闸门`).toBeTypeOf('function')
      handler!({ preventDefault: () => { state.prevented = true } }, url)
      return state.prevented
    }
    const internal = runtime as unknown as { evalInFlight: Map<number, number> }
    expect(fire('will-navigate', 'https://other.example/next')).toBe(false)
    internal.evalInFlight.set(runtime.currentTabId()!, 1)
    try {
      expect(fire('will-navigate', 'https://other.example/next')).toBe(true)
      expect(fire('will-redirect', 'https://other.example/next')).toBe(true)
    } finally {
      internal.evalInFlight.clear()
    }
    expect(fire('will-navigate', 'https://other.example/next')).toBe(false)
    await runtime.dispose()
  })
})
