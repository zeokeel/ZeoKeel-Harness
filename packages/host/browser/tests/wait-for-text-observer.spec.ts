/**
 * B-5（AUDIT-2026-12-08）：`text-appear` 的页面侧谓词在页内用 MutationObserver 等待，
 * 而不是让宿主每 50–250 ms 读一次 `innerText`（每次都强制整页排版）。
 *
 * 在 jsdom 里执行**真的会下发到页面**的那段常量源码：`innerText` 用计数 getter 替身
 * （jsdom 本身不实现 innerText），断言等待期间只在 DOM 真的变化后才读，且结果正确。
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { BrowserRuntime } from '../src/runtime.ts'

type JSDOMCtor = new (html: string, options: Record<string, unknown>) => { window: any }
const requireHere = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '__wait_for__.cjs'))
const { JSDOM } = requireHere('jsdom') as { JSDOM: JSDOMCtor }

function pageWithCountingInnerText(): { window: any, reads: () => number } {
  const dom = new JSDOM('<!doctype html><body><p>loading</p></body>', { runScripts: 'outside-only' })
  let count = 0
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get(this: { textContent: string | null }) { count++; return this.textContent ?? '' },
  })
  return { window: dom.window, reads: () => count }
}

function predicate(window: any): (payload: unknown) => unknown {
  return window.eval(`(${BrowserRuntime.waitFunctionDeclaration()})`) as (payload: unknown) => unknown
}

describe('B-5：text-appear 在页内等待（MutationObserver）', () => {
  it('文本稍后出现：一次调用内 resolve true，innerText 只在变化后读', async () => {
    const { window, reads } = pageWithCountingInnerText()
    const run = predicate(window)
    const pending = run({ ...BrowserRuntime.waitPayload({ condition: 'text-appear', text: 'ready' }), waitMs: 2_000 })
    expect(pending).toBeInstanceOf(window.Promise)
    const before = reads()
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    // 300 ms 无 DOM 变化：旧的宿主轮询这里已经读过 2–6 次 innerText。
    expect(reads()).toBe(before)
    window.document.body.innerHTML = '<p>ready</p>'
    await expect(pending).resolves.toBe(true)
    expect(reads() - before).toBeLessThanOrEqual(2)
  })

  it('等待片到期仍未出现 ⇒ false（宿主循环据此复查中止/接管）', async () => {
    const { window } = pageWithCountingInnerText()
    const run = predicate(window)
    await expect(run({ ...BrowserRuntime.waitPayload({ condition: 'text-appear', text: 'ready' }), waitMs: 50 })).resolves.toBe(false)
  })

  it('waitMs=0 保持同步判定（node:vm 用例与旧语义不变）', () => {
    const { window } = pageWithCountingInnerText()
    expect(predicate(window)(BrowserRuntime.waitPayload({ condition: 'text-appear', text: 'loading' }))).toBe(true)
  })
})
