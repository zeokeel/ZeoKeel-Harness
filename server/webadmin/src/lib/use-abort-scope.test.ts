import { describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { isAbortError, useAbortScope } from './use-abort-scope'

// AUDIT-2026-12-08 F-10：慢接口必须能在卸载 / 被新请求取代时取消。
describe('useAbortScope（F-10 请求取消）', () => {
  it('卸载时取消根 signal 与所有 keyed signal', () => {
    const { result, unmount } = renderHook(() => useAbortScope())
    const root = result.current.signal()
    const keyed = result.current.signal('list')
    expect(root.aborted).toBe(false)
    expect(keyed.aborted).toBe(false)
    unmount()
    expect(root.aborted).toBe(true)
    expect(keyed.aborted).toBe(true)
  })

  it('同 key 的新请求取消上一发，不同 key 互不影响', () => {
    const { result } = renderHook(() => useAbortScope())
    const a1 = result.current.signal('a')
    const b1 = result.current.signal('b')
    const a2 = result.current.signal('a')
    expect(a1.aborted).toBe(true)
    expect(a2.aborted).toBe(false)
    expect(b1.aborted).toBe(false)
  })

  it('根 signal 在同一生命周期内复用；scope 对象跨渲染稳定（可进依赖数组）', () => {
    const { result, rerender } = renderHook(() => useAbortScope())
    const first = result.current
    expect(first.signal()).toBe(first.signal())
    rerender()
    expect(result.current).toBe(first)
  })

  it('isAbortError 只认 AbortError', () => {
    expect(isAbortError(new DOMException('x', 'AbortError'))).toBe(true)
    expect(isAbortError(new Error('boom'))).toBe(false)
    expect(isAbortError(null)).toBe(false)
  })
})
