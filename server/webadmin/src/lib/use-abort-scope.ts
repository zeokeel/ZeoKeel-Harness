import { useEffect, useMemo, useRef } from 'react'

/**
 * 页面级请求取消（AUDIT-2026-12-08 F-10）。
 *
 * 管理端此前没有任何 AbortController：慢接口（不分页的审批全量、网关文件台账、
 * 用量明细/导出、审计列表）在页面卸载或条件被新输入取代后仍跑完，服务端白算一遍、
 * 浏览器白收一份。序号守卫只保证"旧响应不落状态"，不省任何开销。
 *
 * - `signal()`：挂在页面生命周期上，卸载即取消；
 * - `signal(key)`：同 key 的新请求取消上一发（输入防抖后的重拉、翻页），卸载同样取消。
 *
 * 只按 key 留最近一个控制器（加一个根控制器），数量有界，不会随请求次数增长。
 * StrictMode 的"挂载-卸载-再挂载"会取消第一轮请求；之后的调用拿到新控制器，
 * 不会复用已取消的 signal。
 */
export interface AbortScope {
  signal(key?: string): AbortSignal
}

export function useAbortScope(): AbortScope {
  const state = useRef<{ root: AbortController | null; byKey: Map<string, AbortController> } | null>(null)
  if (state.current === null) state.current = { root: null, byKey: new Map() }

  useEffect(() => {
    const s = state.current!
    return () => {
      s.root?.abort()
      s.root = null
      for (const c of s.byKey.values()) c.abort()
      s.byKey.clear()
    }
  }, [])

  return useMemo<AbortScope>(() => ({
    signal(key?: string): AbortSignal {
      const s = state.current!
      if (key === undefined) {
        if (s.root === null || s.root.signal.aborted) s.root = new AbortController()
        return s.root.signal
      }
      s.byKey.get(key)?.abort()
      const c = new AbortController()
      s.byKey.set(key, c)
      return c.signal
    },
  }), [])
}

/** 被取消的请求不是失败：调用方据此跳过错误横幅/清空等失败处理。 */
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
}
