import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserRuntime } from '../src/runtime.ts'
import { BrowserStore } from '../src/store.ts'
import type { NativeSession } from '../src/electron-adapter.ts'

/**
 * 2026-12-08 所有者决策回归锁：智能体 = 员工分身，浏览器插件不再做任何文本脱敏。
 *
 *  - P1 性能缺陷：旧的 `stripSensitiveText` 在标题更新路径上对 `'a:'` 重复串是
 *    O(n²)（每个 `:` 都触发一次向后扫描）。64 KiB 标题必须原样保存、原样返回，
 *    且标题更新路径不做二次方工作（< 50 ms）。
 *  - 带 `?token=` 的 URL 原样进历史（不再掩码成 `token=****`）。
 */

/** Title the mock page reports (set per test). */
let pageTitle = ''

class MockView {
  partition = ''
  url = 'about:blank'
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
      loadURL: async (url: string) => { this.url = url },
      getURL: () => this.url,
      getTitle: () => pageTitle,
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
      setWindowOpenHandler: () => {},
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
const runtimes: BrowserRuntime[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeRuntime(): { runtime: BrowserRuntime, adapter: MockAdapter, store: BrowserStore } {
  const dir = join(process.cwd(), 'tests', `.verbatim-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  dirs.push(dir)
  const adapter = new MockAdapter()
  const store = new BrowserStore({ dir })
  const runtime = new BrowserRuntime(adapter as never, {}, undefined, 'persist:test-part', { store })
  runtimes.push(runtime)
  return { runtime, adapter, store }
}

describe('2026-12-08：标题 / URL 原样透传（智能体 = 员工分身）', () => {
  it('64 KiB 的 `a:` 重复标题原样保存与返回，标题更新路径无二次方开销', async () => {
    const { runtime, adapter, store } = makeRuntime()
    pageTitle = 'short'
    await runtime.open('https://a.example/')
    const view = adapter.createdViews.at(-1)!
    const titleUpdated = view.listeners.get('page-title-updated')?.[0]
    expect(titleUpdated, 'page-title-updated 必须注册（标题更新路径）').toBeTypeOf('function')

    pageTitle = 'a:'.repeat(32 * 1024)
    expect(pageTitle.length).toBe(64 * 1024)
    const started = performance.now()
    titleUpdated!()
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(50)
    expect(runtime.tabState(1).title).toBe(pageTitle)

    // 落库路径（history 写入）同样原样。
    const entry = store.addHistory({ time: Date.now(), url: 'https://a.example/', title: pageTitle, actor: 'ai', group: '' })
    expect(entry.title).toBe(pageTitle)
  })

  it('带 `?token=abc` 的 URL 原样记入历史', async () => {
    const { runtime } = makeRuntime()
    pageTitle = 'Callback'
    await runtime.open('https://a.example/')
    const url = 'https://a.example/callback?token=abc'
    await runtime.navigate(1, url)
    const recorded = runtime.history({ q: 'callback' })
    expect(recorded[0]?.url).toBe(url)
    expect(recorded[0]?.title).toBe('Callback')
    expect(runtime.tabState(1).url).toBe(url)
  })
})
