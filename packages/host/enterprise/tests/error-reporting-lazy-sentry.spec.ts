import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// AUDIT-2026-12-08 D-5：`@sentry/node` 曾在模块顶层静态 import（约 205 个模块、~130 ms），
// 没有启用错误上报的用户每次启动也要付这笔。判据：只导入插件模块、不 init，Node 的 CJS
// 缓存里**不得**出现 `@sentry/node`；拿到有效 DSN 去 init 之后才出现。
const requireFromSrc = createRequire(fileURLToPath(new URL('../src/error-reporting.ts', import.meta.url)))
const sentryEntry = requireFromSrc.resolve('@sentry/node')

describe('error-reporting loads @sentry/node lazily (D-5)', () => {
  it('does not load the SDK on import or for an empty DSN, and loads it for a usable DSN', async () => {
    const reporting = await import('../src/error-reporting.ts')
    expect(requireFromSrc.cache[sentryEntry]).toBeUndefined()
    await reporting.initSentry('', 'test')
    expect(requireFromSrc.cache[sentryEntry]).toBeUndefined()
    const result = await reporting.initSentry('https://key@glitchtip.example.com/1', 'test')
    expect(result).toEqual({ ok: true })
    expect(requireFromSrc.cache[sentryEntry]).toBeDefined()
    await reporting.initSentry('', 'test')
  })
})
