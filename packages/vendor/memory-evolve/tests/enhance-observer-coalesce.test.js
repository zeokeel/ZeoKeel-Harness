/**
 * AUDIT-2026-12-08 C-6：两个默认关闭的增强功能（上下文圆环阈值色、会话筛选条）
 * 开启后在 body 子树上挂无节流 MutationObserver；圆环那一个每次回调还要
 * `getComputedStyle` 强制样式重算。流式输出时每次 React 提交都会触发。
 *
 * 判据：同一帧内多次 DOM 变化只做一次扫描（rAF 合并）。用 getComputedStyle /
 * querySelectorAll 的调用次数作计数断言。
 *
 * 判别力：把任一观察器回调改回直接同步扫描 ⇒ 对应用例红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

function installDomStubs() {
  const observers = []
  const frames = []
  const counters = { computedStyle: 0, querySelectorAll: 0, getElementById: 0 }
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe() {}
    disconnect() { this.callback = null }
  }
  globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length }
  globalThis.cancelAnimationFrame = (id) => { frames[id - 1] = null }
  const bar = { querySelector: () => null, remove: () => {} }
  globalThis.document = {
    body: {},
    documentElement: { dataset: {} },
    querySelectorAll: () => { counters.querySelectorAll += 1; return [] },
    querySelector: () => null,
    // 筛选条已存在 ⇒ 观察器走 ensureBadges 分支（最常见的稳态路径）。
    getElementById: () => { counters.getElementById += 1; return bar },
  }
  globalThis.getComputedStyle = () => { counters.computedStyle += 1; return { getPropertyValue: () => '' } }
  globalThis.localStorage = { getItem: () => null, setItem: () => {} }
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ total: 0, groups: [] }) })
  const fireMutations = (count) => {
    for (let i = 0; i < count; i += 1) for (const o of observers) o.callback?.([{ addedNodes: [{}] }])
  }
  const flushFrames = () => {
    const pending = frames.splice(0)
    for (const fn of pending) fn?.()
  }
  return { counters, fireMutations, flushFrames }
}

test('C-6: 圆环阈值色观察器每帧最多扫描一次', async () => {
  const { counters, fireMutations, flushFrames } = installDomStubs()
  const { createContextMeterWarn } = await import('../src/client/context-meter-warn.ts')
  const warn = createContextMeterWarn()
  try {
    warn.setEnabled(true)
    flushFrames()
    counters.computedStyle = 0
    fireMutations(20)
    flushFrames()
    // 一次 apply = 两次 resolveColor。
    assert.ok(counters.computedStyle <= 2, `getComputedStyle 调用 ${counters.computedStyle} 次`)
    assert.ok(counters.computedStyle > 0, '合并后仍要重算一次')
  } finally {
    warn.dispose()
  }
})

test('C-6: 会话筛选条观察器每帧最多扫描一次', async () => {
  const { counters, fireMutations, flushFrames } = installDomStubs()
  const { createSessionFilter } = await import('../src/client/session-filter.ts')
  const filter = createSessionFilter({ barTitle: 'bar', on: 'on', off: 'off', runningLabel: '{count}', ungroupedLabel: 'u' })
  try {
    filter.setEnabled(true)
    // 等首轮 refresh（fetch → ensureBadges）落地，再开始计数。
    await new Promise((resolve) => setTimeout(resolve, 0))
    flushFrames()
    counters.querySelectorAll = 0
    fireMutations(20)
    flushFrames()
    assert.ok(counters.querySelectorAll <= 1, `querySelectorAll 调用 ${counters.querySelectorAll} 次`)
    assert.ok(counters.querySelectorAll > 0, '合并后仍要补一次徽标')
  } finally {
    // dispose 会清掉 5s 轮询定时器，否则失败时进程挂住。
    filter.dispose()
  }
})
