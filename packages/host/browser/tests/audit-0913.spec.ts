/**
 * 2026-09-13 R-4 回归锁（browser 模块）：`frame: N` 与 DOM 一一对应，OOPIF（含其
 * 同进程子帧）纳入索引，对不上就 fail-loud。真机证据：
 * `tests/probes/frame-index-probe.mjs`；本文件把同样的性质钉成无需 Electron 的回归用例。
 *
 * 同批的 R-1（出口统一脱敏）/ R-2 / R-3（值级擦除）/ R-4 凭据活性窗口用例已随
 * 2026-12-08 所有者决策（智能体 = 员工分身，不再做文本脱敏与凭据窗口）删除。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserRuntime } from '../src/runtime.ts'
import { BrowserStore } from '../src/store.ts'
import { applyBrowserTools } from '../src/tools.ts'
import { orderFramesByDom, isFrameOrderProblem, type FrameCandidate } from '../src/frames.ts'
import type { ElectronAdapter, NativeBounds, NativeSession, NativeView } from '../src/electron-adapter.ts'
import type { CdpTransport } from '../src/cdp.ts'

// ------------------------------------------------------------------ mocks

class MockTransport implements CdpTransport {
  attached = false
  commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = []
  handler: (method: string, params?: Record<string, unknown>, sessionId?: string) => unknown = () => ({})
  private readonly messageListeners: Array<(event: unknown, method: string, params: unknown, sessionId?: string) => void> = []
  isAttached(): boolean { return this.attached }
  attach(): void { this.attached = true }
  detach(): void { this.attached = false }
  async sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    this.commands.push({ method, ...(params === undefined ? {} : { params }), ...(sessionId === undefined ? {} : { sessionId }) })
    return this.handler(method, params, sessionId)
  }
  on(event: 'message', listener: (event: unknown, method: string, params: unknown, sessionId?: string) => void): unknown {
    if (event === 'message') this.messageListeners.push(listener)
    return this
  }
  removeListener(event: 'message', listener: (event: unknown, method: string, params: unknown, sessionId?: string) => void): unknown {
    if (event === 'message') {
      const idx = this.messageListeners.indexOf(listener)
      if (idx >= 0) this.messageListeners.splice(idx, 1)
    }
    return this
  }
  emitNotification(method: string, params: unknown, sessionId?: string): void {
    for (const listener of [...this.messageListeners]) listener(undefined, method, params, sessionId)
  }
  of(method: string): Array<{ params?: Record<string, unknown>; sessionId?: string }> {
    return this.commands.filter((command) => command.method === method)
  }
}

class MockSession implements NativeSession {
  partition = 'persist:agent-browser-r3'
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
  partition = 'persist:agent-browser-r3'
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
      on: (e: string, l: (...a: unknown[]) => void) => { this.listeners.set(e, [...(this.listeners.get(e) ?? []), l]) },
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
  partitionSession = new MockSession()
  showSaveDialog = vi.fn(async () => ({ canceled: true }))
  openPath = vi.fn(async () => ({}))
  createView(): NativeView { const v = new MockView(); this.views.push(v); return v }
  createMaskView(): NativeView { const v = new MockView(); this.overlays.push(v); return v }
  createBrowserWindow(): never {
    return {
      loadURL: async () => {}, show: () => {}, hide: () => {}, focus: () => {}, isVisible: () => false, isDestroyed: () => false,
      close: () => {}, setTitle: () => {}, getContentSize: () => ({ width: 1100, height: 780 }),
      contentView: { addChildView: () => {}, removeChildView: () => {} }, onResize: () => () => {}, onClosed: () => () => {}, focusPage: () => {},
    } as never
  }
  getSession(): NativeSession { return this.partitionSession }
  lastView(): MockView { return this.views.at(-1)! }
}

interface Harness {
  runtime: BrowserRuntime
  adapter: MockAdapter
  store: BrowserStore
  dir: string
  tools: Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>
  call: (name: string, args?: Record<string, unknown>) => Promise<never>
}

const exec = { signal: new AbortController().signal, agent: undefined }

function makeHarness(credentials?: (id: string) => Promise<{ username?: string; password?: string } | null>, options: Record<string, unknown> = {}): Harness {
  const adapter = new MockAdapter()
  const dir = join(process.cwd(), 'tests', `.audit0913-store-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  const store = new BrowserStore({ dir })
  const runtime = new BrowserRuntime(adapter as never, { downloadDir: join(dir, 'downloads'), ...options }, credentials as never, undefined, { store })
  const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  applyBrowserTools({
    tools: { register: (definition: { name: string }) => { tools.set(definition.name, definition as never); return () => {} } },
    systemPrompt: { section: () => () => {} },
    attachments: { saveImages: async () => [] },
  } as never, runtime)
  return {
    runtime,
    adapter,
    store,
    dir,
    tools,
    call: async (name, args = {}) => await tools.get(name)!.execute(args, exec) as never,
  }
}

const opened: Array<{ runtime: BrowserRuntime; dir: string }> = []
function track(h: Harness): Harness {
  opened.push({ runtime: h.runtime, dir: h.dir })
  return h
}
afterEach(() => {
  for (const entry of opened.splice(0)) {
    entry.runtime.dispose()
    rmSync(entry.dir, { recursive: true, force: true })
  }
})

// -------------------------------------------------------------------- R-4

const FRAME_URL = 'https://pay.example/frame'
const OOPIF_URL = 'https://pay.example/oopif'

/** A page that mixes a cross-origin (OOPIF) iframe with a same-process one,
 *  with the OOPIF FIRST in the DOM — the shape that made the old index
 *  silently point `frame: 1` at the second iframe. */
function mixedFrameTransport(view: MockView): void {
  view.transport.handler = (method, params, sessionId) => {
    if (method === 'Page.getFrameTree') {
      if (sessionId === 'OOPIF') return { frameTree: { frame: { id: 'OOPIF-FRAME', parentId: 'MAIN', url: OOPIF_URL } } }
      return { frameTree: { frame: { id: 'MAIN', url: 'https://app.example/' }, childFrames: [{ frame: { id: 'IFRAME-1', parentId: 'MAIN', url: FRAME_URL } }] } }
    }
    if (method === 'Target.setAutoAttach') {
      setTimeout(() => {
        view.transport.emitNotification('Target.attachedToTarget', { sessionId: 'OOPIF', targetInfo: { type: 'iframe', url: OOPIF_URL } })
      }, 5)
      return {}
    }
    if (method === 'Runtime.enable') {
      setTimeout(() => {
        view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 7, auxData: { frameId: 'MAIN', isDefault: true } } })
        view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 42, auxData: { frameId: 'IFRAME-1', isDefault: true } } })
      }, 5)
      return {}
    }
    if (method === 'Runtime.evaluate') {
      const expression = String(params?.['expression'] ?? '')
      if (expression.includes("querySelectorAll('iframe,frame')")) {
        // Main document: OOPIF first, same-process second. Child document: none.
        return { result: { value: sessionId === 'OOPIF' || params?.['contextId'] === 42 ? [] : [OOPIF_URL, FRAME_URL] } }
      }
      return { result: { value: sessionId === 'OOPIF' ? 'OOPIF-VALUE' : params?.['contextId'] === 42 ? 'IFRAME-VALUE' : 'MAIN-VALUE' } }
    }
    return {}
  }
}

describe('R-4 frame 索引与 DOM 一一对应', () => {
  it('OOPIF 先出现时 frame:1 命中跨源帧（走 flat session），frame:2 命中同源子帧', async () => {
    const h = track(makeHarness())
    await h.runtime.open('https://app.example/')
    const view = h.adapter.lastView()
    mixedFrameTransport(view)
    await expect(h.runtime.eval(1, 'window.__X__', 1)).resolves.toBe('"OOPIF-VALUE"')
    await expect(h.runtime.eval(1, 'window.__X__', 2)).resolves.toBe('"IFRAME-VALUE"')
    const oopifEval = view.transport.of('Runtime.evaluate').find((command) => command.sessionId === 'OOPIF')
    expect(oopifEval).toBeDefined()
    expect(oopifEval?.params?.['contextId']).toBeUndefined()
    const sameProcess = view.transport.of('Runtime.evaluate').find((command) => command.sessionId === undefined && command.params?.['contextId'] === 42)
    expect(sameProcess).toBeDefined()
  })

  it('帧数一一对应：越界报真实帧数（0..2）', async () => {
    const h = track(makeHarness())
    await h.runtime.open('https://app.example/')
    mixedFrameTransport(h.adapter.lastView())
    const err = await h.runtime.eval(1, 'window.__X__', 3).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('not-found')
    expect((err as Error).message).toContain('3 frames: 0-2')
  })

  it('无法一一对应时 fail-loud（不静默指向邻帧）', async () => {
    const h = track(makeHarness())
    await h.runtime.open('https://app.example/')
    const view = h.adapter.lastView()
    // DOM 有 2 个帧属主，CDP 只给 1 个同源子帧且没有可用的 OOPIF → 拒绝
    view.transport.handler = (method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' }, childFrames: [{ frame: { id: 'IFRAME-1', url: FRAME_URL } }] } }
      if (method === 'Runtime.enable') {
        setTimeout(() => view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 42, auxData: { frameId: 'IFRAME-1', isDefault: true } } }), 5)
        return {}
      }
      if (method === 'Runtime.evaluate' && String(params?.['expression'] ?? '').includes("querySelectorAll('iframe,frame')")) {
        return { result: { value: params?.['contextId'] === 42 ? [] : [OOPIF_URL, FRAME_URL] } }
      }
      return {}
    }
    const err = await h.runtime.eval(1, 'window.__X__', 1).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('not-found')
    expect((err as Error).message).toContain('frame index is not reliable')
    expect(view.transport.of('Runtime.evaluate').some((command) => String(command.params?.['expression'] ?? '').includes('__X__'))).toBe(false)
  })

  it('没有 iframe 的页面：frame 0 不变，且不装 auto-attach', async () => {
    const h = track(makeHarness())
    await h.runtime.open('https://app.example/')
    const view = h.adapter.lastView()
    view.transport.handler = (method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' } } }
      if (method === 'Runtime.evaluate') return { result: { value: String(params?.['expression'] ?? '').includes("querySelectorAll('iframe,frame')") ? [] : 1 } }
      return {}
    }
    await expect(h.runtime.eval(1, '1 + 0')).resolves.toBe('1')
    expect(view.transport.of('Page.getFrameTree')).toHaveLength(0)
    expect(view.transport.of('Target.setAutoAttach')).toHaveLength(0)
    const err = await h.runtime.eval(1, '1 + 0', 1).catch((e: unknown) => e)
    expect((err as Error).message).toContain('1 frames: 0-0')
    expect(view.transport.of('Target.setAutoAttach')).toHaveLength(0)
  })

  it('orderFramesByDom：DOM 顺序映射、重定向后的强制配对、歧义即拒绝', () => {
    const a: FrameCandidate = { frameId: 'A', url: 'https://x/a' }
    const b: FrameCandidate = { frameId: 'B', url: 'about:srcdoc' }
    const ordered = orderFramesByDom(['https://x/a', 'about:srcdoc'], [b, a])
    expect(isFrameOrderProblem(ordered)).toBe(false)
    expect((ordered as FrameCandidate[]).map((f) => f.frameId)).toEqual(['A', 'B'])

    // 帧属主 src 是重定向前的地址，CDP 报的是落地地址 → 唯一剩余对由排除法确定
    const redirected = orderFramesByDom(['https://x/redir', 'about:srcdoc'], [b, { frameId: 'R', url: 'https://x/final' }])
    expect(isFrameOrderProblem(redirected)).toBe(false)
    expect((redirected as FrameCandidate[]).map((f) => f.frameId)).toEqual(['R', 'B'])

    // 两个都无法配对 → 歧义，拒绝
    const ambiguous = orderFramesByDom(['https://x/r1', 'https://x/r2'], [{ frameId: 'R1', url: 'https://x/f' }, { frameId: 'R2', url: 'https://x/f' }])
    expect(isFrameOrderProblem(ambiguous)).toBe(true)
    expect((ambiguous as { reason: string }).reason).toContain('cannot pair')
    // 数量不一致 → 拒绝
    expect(isFrameOrderProblem(orderFramesByDom(['https://x/a'], []))).toBe(true)
  })
})

// -------------------------------------------------------------------- R-4
// 第四轮（2026-09-13）：凭据活性窗口 + 文本出口推广 + 嵌套 OOPIF + 短口令残留误伤。

const DEEP_URL = 'https://pay.example/deep'

/** A page whose cross-origin (out-of-process) iframe has a SAME-PROCESS child.
 *  The child's execution context exists only in the OOPIF session — the shape
 *  that made the whole frame index refuse (R-3 verdict, `bm-v5-result.json`). */
function nestedFrameTransport(view: MockView): void {
  view.transport.handler = (method, params, sessionId) => {
    if (method === 'Page.getFrameTree') {
      if (sessionId === 'OOPIF') {
        return {
          frameTree: {
            frame: { id: 'OOPIF-FRAME', parentId: 'MAIN', url: OOPIF_URL },
            childFrames: [{ frame: { id: 'DEEP', parentId: 'OOPIF-FRAME', url: DEEP_URL } }],
          },
        }
      }
      return { frameTree: { frame: { id: 'MAIN', url: 'https://app.example/' }, childFrames: [{ frame: { id: 'IFRAME-1', parentId: 'MAIN', url: FRAME_URL } }] } }
    }
    if (method === 'Target.setAutoAttach') {
      if (sessionId === undefined) {
        setTimeout(() => view.transport.emitNotification('Target.attachedToTarget', { sessionId: 'OOPIF', targetInfo: { type: 'iframe', url: OOPIF_URL } }), 5)
      }
      return {}
    }
    if (method === 'Runtime.enable') {
      if (sessionId === undefined) {
        setTimeout(() => view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 42, auxData: { frameId: 'IFRAME-1', isDefault: true } } }), 5)
      } else {
        setTimeout(() => {
          // The DEEP frame's context belongs to the OOPIF session; the same
          // frame id announced by the page session is cross-session noise that
          // a session-blind lookup would happily use.
          view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 99, auxData: { frameId: 'DEEP', isDefault: true } } })
          view.transport.emitNotification('Runtime.executionContextCreated', { context: { id: 77, auxData: { frameId: 'DEEP', isDefault: true } } }, sessionId)
        }, 5)
      }
      return {}
    }
    if (method === 'Runtime.evaluate') {
      const expression = String(params?.['expression'] ?? '')
      const owners = expression.includes("querySelectorAll('iframe,frame')")
      const world = sessionId === 'OOPIF' ? (params?.['contextId'] === 77 ? 'deep' : 'oopif') : (params?.['contextId'] === 42 ? 'iframe' : 'main')
      if (owners) {
        return { result: { value: world === 'oopif' ? [DEEP_URL] : world === 'main' ? [OOPIF_URL, FRAME_URL] : [] } }
      }
      return { result: { value: world.toUpperCase() } }
    }
    return {}
  }
}

describe('R-4 嵌套 OOPIF：同进程子帧回到所属 session 的 contextId', () => {
  it('frame:N 按 DOM 顺序一一对应（不再整页拒绝），越界仍 fail-loud', async () => {
    const h = track(makeHarness())
    await h.runtime.open('https://app.example/')
    const view = h.adapter.lastView()
    nestedFrameTransport(view)
    await expect(h.runtime.eval(1, 'window.__X__', 1)).resolves.toBe('"OOPIF"')
    await expect(h.runtime.eval(1, 'window.__X__', 2)).resolves.toBe('"DEEP"')
    await expect(h.runtime.eval(1, 'window.__X__', 3)).resolves.toBe('"IFRAME"')
    const err = await h.runtime.eval(1, 'window.__X__', 9).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('not-found')
    expect((err as Error).message).toContain('4 frames: 0-3')
  })

  it('子帧求值确实带着 OOPIF session + 该 session 的 contextId（不是父文档默认世界）', async () => {
    const h = track(makeHarness())
    await h.runtime.open('https://app.example/')
    const view = h.adapter.lastView()
    nestedFrameTransport(view)
    await h.runtime.eval(1, 'window.__X__', 2)
    const deep = view.transport.of('Runtime.evaluate').find((command) => String(command.params?.['expression'] ?? '').includes('__X__'))
    expect(deep?.sessionId).toBe('OOPIF')
    expect(deep?.params?.['contextId']).toBe(77)
    // 拿不到默认世界时仍然 fail-loud（不退回隔离世界、不用错 session）
    const h2 = track(makeHarness())
    await h2.runtime.open('https://app.example/')
    const view2 = h2.adapter.lastView()
    nestedFrameTransport(view2)
    view2.transport.handler = (method, params, sessionId) => {
      if (method === 'Runtime.enable') return {}
      if (method === 'Page.getFrameTree') {
        if (sessionId === 'OOPIF') return { frameTree: { frame: { id: 'OOPIF-FRAME', parentId: 'MAIN', url: OOPIF_URL }, childFrames: [{ frame: { id: 'DEEP', parentId: 'OOPIF-FRAME', url: DEEP_URL } }] } }
        return { frameTree: { frame: { id: 'MAIN' }, childFrames: [{ frame: { id: 'IFRAME-1', parentId: 'MAIN', url: FRAME_URL } }] } }
      }
      if (method === 'Target.setAutoAttach') {
        if (sessionId === undefined) setTimeout(() => view2.transport.emitNotification('Target.attachedToTarget', { sessionId: 'OOPIF', targetInfo: { type: 'iframe', url: OOPIF_URL } }), 5)
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const world = sessionId === 'OOPIF' ? (params?.['contextId'] === 77 ? 'deep' : 'oopif') : (params?.['contextId'] === 42 ? 'iframe' : 'main')
        return { result: { value: String(params?.['expression'] ?? '').includes("querySelectorAll('iframe,frame')") ? (world === 'oopif' ? [DEEP_URL] : world === 'main' ? [OOPIF_URL, FRAME_URL] : []) : world } }
      }
      return {}
    }
    // 只有跨 session 的噪声 context（或什么都没有）时，绝不用它去求值：整页
    // fail-loud 而不是把模型指到父文档。
    const err = await h2.runtime.eval(1, 'window.__X__', 2).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('not-found')
    expect((err as Error).message).toMatch(/has no default JavaScript world|frame index is not reliable/u)
    expect(view2.transport.of('Runtime.evaluate').every((command) => command.params?.['contextId'] !== 99)).toBe(true)
  })
})
