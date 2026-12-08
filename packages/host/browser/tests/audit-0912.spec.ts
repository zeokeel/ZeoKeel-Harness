/**
 * 2026-09-12 P0/P1 修复回归锁（browser 模块）。
 *
 * - **P1-7** `browser_eval(frame>0)` 在目标 frame 的**默认世界**执行——页面
 *   自己的 JS 全局可见（与 frame 0 语义一致）；拿不到默认世界时报 not-found，
 *   **绝不静默退回隔离世界**。
 *
 * 同批的 P0-A / FIX-03 / FIX-06 / P1-5（快照/eval/标题/op log 的值级与键级脱敏）
 * 用例已随 2026-12-08 所有者决策（智能体 = 员工分身，不再做文本脱敏）删除；
 * 探针层不读 `type=password` 的 `el.value` 仍由 tests/snapshot.spec.ts 钉住。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserRuntime } from '../src/runtime.ts'
import { BrowserStore } from '../src/store.ts'
import type { ElectronAdapter, NativeBounds, NativeSession, NativeView } from '../src/electron-adapter.ts'
import type { CdpTransport } from '../src/cdp.ts'

// ------------------------------------------------------------------ mocks

class MockTransport implements CdpTransport {
  attached = false
  commands: Array<{ method: string; params?: Record<string, unknown> }> = []
  handler: (method: string, params?: Record<string, unknown>) => unknown = () => ({})
  private readonly messageListeners: Array<(event: unknown, method: string, params: unknown) => void> = []
  isAttached(): boolean { return this.attached }
  attach(): void { this.attached = true }
  detach(): void { this.attached = false }
  async sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.commands.push({ method, params })
    return this.handler(method, params)
  }
  on(event: 'message', listener: (event: unknown, method: string, params: unknown) => void): unknown {
    if (event === 'message') this.messageListeners.push(listener)
    return this
  }
  removeListener(event: 'message', listener: (event: unknown, method: string, params: unknown) => void): unknown {
    if (event === 'message') {
      const idx = this.messageListeners.indexOf(listener)
      if (idx >= 0) this.messageListeners.splice(idx, 1)
    }
    return this
  }
  /** Deliver one CDP notification through the real CdpSession fan-out. */
  emitNotification(method: string, params: unknown): void {
    for (const listener of [...this.messageListeners]) listener(undefined, method, params)
  }
}

class MockSession implements NativeSession {
  partition = 'persist:agent-browser-test'
  clearStorageData = vi.fn(async () => {})
  clearCache = vi.fn(async () => {})
  setPermissionRequestHandler = vi.fn()
  setPermissionCheckHandler = vi.fn()
  on(): void {}
  removeListener(): void {}
}

class MockView implements NativeView {
  transport = new MockTransport()
  session = new MockSession()
  listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  attached = false
  visible = false
  bounds: NativeBounds = { x: 0, y: 0, width: 0, height: 0 }
  url = ''
  title = ''
  destroyed = false
  partition = 'persist:agent-browser-test'
  loadURL = vi.fn(async (u: string) => { this.url = u; this.emit('did-stop-loading') })
  downloadURL = vi.fn()
  goBack = vi.fn(() => { this.emit('did-finish-load') })
  goForward = vi.fn(() => { this.emit('did-finish-load') })
  reload = vi.fn(() => { this.emit('did-finish-load') })
  capturePage = vi.fn(async () => ({ getSize: () => ({ width: 100, height: 100 }), resize: () => ({}), toJPEG: () => Buffer.from('x') }))
  setWindowOpenHandler = vi.fn()
  attach(_win: unknown, bounds: NativeBounds): void { this.attached = true; this.bounds = bounds }
  setBounds(b: NativeBounds): void { this.bounds = b }
  setVisible(v: boolean): void { this.visible = v }
  detach(): void { this.attached = false }
  moveToTop(): void {}
  destroy(): void { this.destroyed = true }
  emit(event: string, ...args: unknown[]): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) l(...args)
  }
  get webContents(): never {
    return {
      cdp: this.transport,
      loadURL: this.loadURL,
      downloadURL: this.downloadURL,
      goBack: this.goBack,
      goForward: this.goForward,
      reload: this.reload,
      capturePage: this.capturePage,
      getURL: () => this.url,
      getTitle: () => this.title,
      isLoading: () => false,
      on: (e: string, l: (...a: unknown[]) => void) => {
        this.listeners.set(e, [...(this.listeners.get(e) ?? []), l])
      },
      removeListener: (e: string, l: (...a: unknown[]) => void) => {
        this.listeners.set(e, (this.listeners.get(e) ?? []).filter((x) => x !== l))
      },
      session: this.session,
      setWindowOpenHandler: this.setWindowOpenHandler,
      close: () => { this.destroyed = true },
      isDestroyed: () => this.destroyed,
    } as never
  }
}

class MockAdapter implements ElectronAdapter {
  views: MockView[] = []
  overlays: MockView[] = []
  windows: Array<{ visible: boolean; destroyed: boolean }> = []
  partitionSession = new MockSession()
  showSaveDialog = vi.fn(async () => ({ canceled: true }))
  openPath = vi.fn(async () => ({}))
  createView(): NativeView { const v = new MockView(); this.views.push(v); return v }
  createMaskView(): NativeView { const v = new MockView(); this.overlays.push(v); return v }
  createBrowserWindow(): never {
    const w = { visible: false, destroyed: false }
    this.windows.push(w)
    return {
      loadURL: async () => {},
      show: () => { w.visible = true },
      hide: () => { w.visible = false },
      focus: () => {},
      isVisible: () => w.visible,
      isDestroyed: () => w.destroyed,
      close: () => { w.destroyed = true },
      setTitle: () => {},
      getContentSize: () => ({ width: 1100, height: 780 }),
      contentView: { addChildView: () => {}, removeChildView: () => {} },
      onResize: () => () => {},
      onClosed: () => () => {},
      focusPage: () => {},
    } as never
  }
  getSession(): NativeSession { return this.partitionSession }
  lastView(): MockView { return this.views.at(-1)! }
}

function makeRuntime(): {
  runtime: BrowserRuntime
  adapter: MockAdapter
  store: BrowserStore
  dir: string
} {
  const adapter = new MockAdapter()
  const dir = join(process.cwd(), 'tests', `.audit0912-store-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  const store = new BrowserStore({ dir })
  const runtime = new BrowserRuntime(adapter as never, {}, undefined, undefined, { store })
  return { runtime, adapter, store, dir }
}

const opened: Array<{ runtime: BrowserRuntime; dir: string }> = []
afterEach(() => {
  for (const entry of opened.splice(0)) {
    entry.runtime.dispose()
    rmSync(entry.dir, { recursive: true, force: true })
  }
  // Belt: drop any directory left behind by a failed test.
  try {
    for (const name of readdirSync(join(process.cwd(), 'tests'))) {
      if (name.startsWith('.audit0912-store')) rmSync(join(process.cwd(), 'tests', name), { recursive: true, force: true })
    }
  } catch { /* best effort */ }
})

// ------------------------------------------------------------------- P1-7

describe('P1-7 browser_eval(frame>0) 跑目标 frame 的默认世界', () => {
  // R-4 (2026-09-13): `frame: N` 现在是"DOM 位置"。解析索引前 runtime 会先问每个
  // 文档"你有几个 iframe/frame 属主、URL 是什么"（同源子帧必须能和
  // Page.getFrameTree 的子帧一一对上），所以 fixture 的子帧要有 URL、DOM 探针
  // 要回同样的 URL 列表——这正是真实 CDP 上的形状。
  const FRAME_URL = 'https://pay.example/frame'
  const FRAME_TREE = { frameTree: { frame: { id: 'MAIN' }, childFrames: [{ frame: { id: 'IFRAME-1', url: FRAME_URL } }] } }
  const isDomProbe = (expression: unknown): boolean => String(expression ?? '').includes("querySelectorAll('iframe,frame')")
  // 主文档有 1 个 iframe 属主；子帧文档里没有 iframe（真实形状）。
  const domProbeValue = (params: Record<string, unknown> | undefined): string[] => (params?.['contextId'] === undefined ? [FRAME_URL] : [])

  it('frame 1 用默认世界 contextId 求值（页面 JS 全局可见），不建隔离世界', async () => {
    const { runtime, adapter, dir } = makeRuntime()
    opened.push({ runtime, dir })
    await runtime.open('https://a.example')
    const view = adapter.lastView()
    view.transport.handler = (method, params) => {
      if (method === 'Page.getFrameTree') return FRAME_TREE
      if (method === 'Runtime.enable') {
        // 真实 CDP：enable 的响应与"既有 context"通知竞争，通知可能晚一拍。
        setTimeout(() => {
          view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 7, auxData: { frameId: 'MAIN', isDefault: true } } })
          view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 41, auxData: { frameId: 'IFRAME-1', isDefault: false } } })
          view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 42, auxData: { frameId: 'IFRAME-1', isDefault: true } } })
        }, 5)
        return {}
      }
      if (method === 'Runtime.evaluate') {
        if (isDomProbe(params?.expression)) return { result: { value: domProbeValue(params) } }
        return { result: { value: 'FROM-IFRAME-SCRIPT' } }
      }
      return {}
    }

    await expect(runtime.eval(1, 'window.__APP__.token', 1)).resolves.toBe('"FROM-IFRAME-SCRIPT"')
    // 真正求值的那条（带 contextId 的那条），DOM 探针不算。
    const evaluate = view.transport.commands.find((c) => c.method === 'Runtime.evaluate' && c.params?.contextId !== undefined)
    expect(evaluate?.params?.contextId).toBe(42)
    expect(view.transport.commands.map((c) => c.method)).not.toContain('Page.createIsolatedWorld')
  })

  it('B-6（AUDIT-2026-12-08）：只有同进程子帧时 frame:N 不再空等 OOPIF / Runtime 重报', async () => {
    const { runtime, adapter, dir } = makeRuntime()
    opened.push({ runtime, dir })
    await runtime.open('https://a.example')
    const view = adapter.lastView()
    // 真实 Chromium 的形状：第二次 Runtime.enable 不重报既有 context，disable 之后才重报。
    let announced = false
    view.transport.handler = (method, params) => {
      if (method === 'Page.getFrameTree') return FRAME_TREE
      if (method === 'Runtime.disable') { announced = false; return {} }
      if (method === 'Runtime.enable') {
        if (!announced) {
          announced = true
          setTimeout(() => {
            view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 42, auxData: { frameId: 'IFRAME-1', isDefault: true } } })
          }, 5)
        }
        return {}
      }
      if (method === 'Runtime.evaluate') {
        if (isDomProbe(params?.expression)) return { result: { value: domProbeValue(params) } }
        return { result: { value: 'ok' } }
      }
      return {}
    }
    for (const round of ['first', 'second']) {
      const started = Date.now()
      await expect(runtime.eval(1, '1', 1)).resolves.toBe('"ok"')
      // 旧实现：首轮空等 FRAME_CONTEXT_WAIT_MS(500) 等 OOPIF，次轮空等 500 再 disable/enable。
      expect(Date.now() - started, round).toBeLessThan(300)
    }
  })

  it('拿不到默认世界时报 not-found，不静默退回隔离世界', async () => {
    const { runtime, adapter, dir } = makeRuntime()
    opened.push({ runtime, dir })
    await runtime.open('https://a.example')
    const view = adapter.lastView()
    view.transport.handler = (method, params) => {
      if (method === 'Page.getFrameTree') return FRAME_TREE
      if (method === 'Runtime.evaluate') {
        if (isDomProbe(params?.expression)) return { result: { value: domProbeValue(params) } }
        return { result: { value: 'SHOULD-NOT-RUN' } }
      }
      return {}
    }
    const err = await runtime.eval(1, 'window.__APP__', 1).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('not-found')
    expect(view.transport.commands.map((c) => c.method)).not.toContain('Page.createIsolatedWorld')
    // 用户的表达式一次都没执行（只有 DOM 结构探针跑过）。
    expect(view.transport.commands.filter((c) => c.method === 'Runtime.evaluate' && !isDomProbe(c.params?.expression))).toHaveLength(0)
  })

  it('frame 0 依旧不带 contextId（语义不变）', async () => {
    const { runtime, adapter, dir } = makeRuntime()
    opened.push({ runtime, dir })
    await runtime.open('https://a.example')
    const view = adapter.lastView()
    view.transport.handler = (method) => (method === 'Runtime.evaluate' ? { result: { value: 1 } } : {})
    await runtime.eval(1, '1 + 0')
    const evaluate = view.transport.commands.find((c) => c.method === 'Runtime.evaluate')
    expect(evaluate?.params?.contextId).toBeUndefined()
    expect(view.transport.commands.map((c) => c.method)).not.toContain('Page.getFrameTree')
  })

  it('frame 越界仍然报 not-found（并报出真实帧数）', async () => {
    const { runtime, adapter, dir } = makeRuntime()
    opened.push({ runtime, dir })
    await runtime.open('https://a.example')
    const view = adapter.lastView()
    view.transport.handler = (method, params) => {
      if (method === 'Page.getFrameTree') return FRAME_TREE
      if (method === 'Runtime.enable') {
        setTimeout(() => {
          view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 7, auxData: { frameId: 'MAIN', isDefault: true } } })
          view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 42, auxData: { frameId: 'IFRAME-1', isDefault: true } } })
        }, 5)
        return {}
      }
      if (method === 'Runtime.evaluate' && isDomProbe(params?.expression)) return { result: { value: domProbeValue(params) } }
      return {}
    }
    const err = await runtime.eval(1, 'window.__APP__', 9).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('not-found')
    expect((err as Error).message).toContain('does not exist')
  })
})
