/**
 * AUDIT-2026-12-08 C-5：Advisor 总闸开启后每秒轮询 /events。
 *
 * 缺陷形态：每一轮空轮询都 `patch({ eventsLoading: false, eventsError: null })`，
 * 即便值与快照完全相同也换新快照对象并通知订阅者 ⇒ 面板每秒重渲染；窗口隐藏时
 * 也照常轮询。
 *
 * 判据：
 *   1. 空轮询（无事件、状态不变）不通知订阅者、不换快照引用；
 *   2. `document.hidden` 时不再排下一轮；重新可见后立刻补一轮。
 *
 * 判别力：去掉 patch 的判等 ⇒ 第一条红；去掉 schedulePoll 的 hidden 闸 ⇒ 第二条红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// 本包测试环境没有 react；store 只在 hook 里用到它，数据层用例给一个空壳即可。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export const useEffect=()=>{};export const useMemo=()=>{};export const useSyncExternalStore=()=>{}',
      }
    }
    return nextResolve(specifier, context)
  },
})

function installBrowserStubs() {
  const timers = []
  const windowListeners = new Map()
  const documentListeners = new Map()
  const on = (map) => (type, fn) => { map.set(type, [...(map.get(type) ?? []), fn]) }
  const off = (map) => (type, fn) => { map.set(type, (map.get(type) ?? []).filter((f) => f !== fn)) }
  globalThis.window = {
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length },
    clearTimeout: () => {},
    addEventListener: on(windowListeners),
    removeEventListener: off(windowListeners),
  }
  const doc = {
    hidden: false,
    addEventListener: on(documentListeners),
    removeEventListener: off(documentListeners),
  }
  globalThis.document = doc
  globalThis.fetch = async (url) => {
    const path = String(url)
    const body = path.includes('/events')
      ? { events: [], nextCursor: 0, gap: false }
      : path.includes('/instructions') ? { pending: [] } : {}
    return { ok: true, status: 200, json: async () => body }
  }
  const fire = (type) => { for (const fn of documentListeners.get(type) ?? []) fn() }
  return { timers, doc, fire }
}

const t = (key) => key

test('C-5: 空轮询不通知订阅者、不换快照引用', async () => {
  installBrowserStubs()
  const { AdvisorSessionStore } = await import('../src/client/advisor/advisor-store.ts')
  const store = new AdvisorSessionStore('s1', t)
  store.start()
  await store['pollEvents']()
  await new Promise((resolve) => setTimeout(resolve, 0))
  let notifications = 0
  store.subscribe(() => { notifications += 1 })
  const before = store.getSnapshot()
  for (let i = 0; i < 5; i += 1) await store['pollEvents']()
  assert.equal(notifications, 0, '状态未变的轮询不得触发重渲染')
  assert.equal(store.getSnapshot(), before)
  store.stop()
})

test('C-5: 页面隐藏时暂停轮询，重新可见立即补一轮', async () => {
  const { timers, doc, fire } = installBrowserStubs()
  const { AdvisorSessionStore } = await import('../src/client/advisor/advisor-store.ts')
  const store = new AdvisorSessionStore('s2', t)
  store.start()
  await store['pollEvents']()
  doc.hidden = true
  fire('visibilitychange')
  const scheduledBefore = timers.length
  await store['pollEvents']()
  assert.equal(timers.length, scheduledBefore, '隐藏时不得排下一轮轮询')
  doc.hidden = false
  fire('visibilitychange')
  assert.equal(timers.length, scheduledBefore + 1, '重新可见后补一轮')
  assert.equal(timers.at(-1).delay, 0)
  store.stop()
})
