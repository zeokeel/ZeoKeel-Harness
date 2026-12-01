/** 启动期 BrowserAuth cookie 清理的纯单测（2026-12-01 431 白屏）。 */

import { describe, expect, it, vi } from 'vitest'
import {
  BROWSER_AUTH_COOKIE_PREFIX,
  clearBrowserAuthCookies,
  type BrowserAuthCookieStore,
} from '../src/browser-auth-cookies.ts'

const ORIGIN = 'http://127.0.0.1:43120'

interface JarState {
  readonly cookies: readonly { readonly name: string }[]
  readonly getError?: Error
  readonly removeErrors?: ReadonlySet<string>
}

function jar(state: JarState): {
  store: BrowserAuthCookieStore
  removed: string[]
  get: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
} {
  const removed: string[] = []
  const get = vi.fn(async () => {
    if (state.getError !== undefined) throw state.getError
    return state.cookies
  })
  const remove = vi.fn(async (_url: string, name: string) => {
    if (state.removeErrors?.has(name) === true) throw new Error(`cannot remove ${name}`)
    removed.push(name)
  })
  return { store: { get, remove }, removed, get, remove }
}

describe('clearBrowserAuthCookies', () => {
  it('removes every dsh-auth-* cookie for the shell origin and keeps other names', async () => {
    const { store, removed, get, remove } = jar({
      cookies: [
        { name: `${BROWSER_AUTH_COOKIE_PREFIX}older-port` },
        { name: 'dsh-desktop-env' },
        { name: `${BROWSER_AUTH_COOKIE_PREFIX}another-port` },
        { name: 'unrelated' },
      ],
    })

    await expect(clearBrowserAuthCookies(store, ORIGIN)).resolves.toBe(2)

    expect(get).toHaveBeenCalledWith({ url: ORIGIN })
    expect(removed).toEqual([`${BROWSER_AUTH_COOKIE_PREFIX}older-port`, `${BROWSER_AUTH_COOKIE_PREFIX}another-port`])
    expect(remove).toHaveBeenCalledWith(ORIGIN, `${BROWSER_AUTH_COOKIE_PREFIX}older-port`)
  })

  it('returns 0 and reports once when the jar cannot be listed', async () => {
    const { store, get, remove } = jar({ cookies: [], getError: new Error('cookie store unavailable') })
    const warn = vi.fn()

    await expect(clearBrowserAuthCookies(store, ORIGIN, warn)).resolves.toBe(0)

    expect(get).toHaveBeenCalledWith({ url: ORIGIN })
    expect(remove).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not list browser-auth cookies'))
  })

  it('continues after a single remove failure and reports it', async () => {
    const failing = `${BROWSER_AUTH_COOKIE_PREFIX}failing`
    const { store, removed } = jar({
      cookies: [{ name: failing }, { name: `${BROWSER_AUTH_COOKIE_PREFIX}ok` }],
      removeErrors: new Set([failing]),
    })
    const warn = vi.fn()

    await expect(clearBrowserAuthCookies(store, ORIGIN, warn)).resolves.toBe(1)

    expect(removed).toEqual([`${BROWSER_AUTH_COOKIE_PREFIX}ok`])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not remove a stale browser-auth cookie'))
  })

  it('returns 0 when no browser-auth cookie matches', async () => {
    const { store, remove } = jar({ cookies: [{ name: 'dsh-desktop-env' }] })
    await expect(clearBrowserAuthCookies(store, ORIGIN)).resolves.toBe(0)
    expect(remove).not.toHaveBeenCalled()
  })
})
