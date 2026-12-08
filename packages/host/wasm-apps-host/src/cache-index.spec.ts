/**
 * AUDIT-2026-12-08 H-2 / H-7 / H-9：内容缓存的计数断言。
 *
 *  - H-2：修前每次 `put` 都递归扫描整个缓存树（readdir + 逐文件 stat）算总量，
 *    1000 条时单次 put 约 82 ms；改为内存维护 total + LRU 索引后，只有**首次**需要
 *    扫一遍，之后 put 的 readdir 次数不随写入次数增长；
 *  - H-7：`conditional` 为比较 ETag 读入整个 body；改为只读 meta；
 *  - H-9：登出清缓存时在途 put 会重新落盘上一用户的内容；改为按代际作废在途写入。
 *
 * 这些都是"做了多少次 IO"的性质，所以 mock `node:fs/promises` 只计数/设闸，
 * 实际读写仍走真实临时目录。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WasmAppsCache, type CacheEntryInput, type CacheScope } from './cache.ts'

const io = vi.hoisted(() => ({
  readdir: 0,
  stat: 0,
  readFiles: [] as string[],
  /** 下一次 mkdir 调用要等的闸（H-9：把 put 卡在 ensureDir 上）。 */
  mkdirGate: null as null | Promise<void>,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const wrapped = {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      io.readdir += 1
      return (actual.readdir as (...a: unknown[]) => unknown)(...args)
    }) as typeof actual.readdir,
    stat: ((...args: Parameters<typeof actual.stat>) => {
      io.stat += 1
      return (actual.stat as (...a: unknown[]) => unknown)(...args)
    }) as typeof actual.stat,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      io.readFiles.push(String(args[0]))
      return (actual.readFile as (...a: unknown[]) => unknown)(...args)
    }) as typeof actual.readFile,
    mkdir: (async (...args: Parameters<typeof actual.mkdir>) => {
      const gate = io.mkdirGate
      if (gate !== null) {
        io.mkdirGate = null
        await gate
      }
      return await actual.mkdir(...args)
    }) as typeof actual.mkdir,
  }
  return { ...wrapped, default: wrapped }
})

const roots: string[] = []
let tick = 1_700_000_000_000

afterEach(async () => {
  io.mkdirGate = null
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  }
})

async function makeCache(maxBytes?: number): Promise<WasmAppsCache> {
  const root = await mkdtemp(join(tmpdir(), 'wasm-apps-cache-index-'))
  roots.push(root)
  return new WasmAppsCache({ root, ...(maxBytes === undefined ? {} : { maxBytes }), now: () => tick++ })
}

const scope: CacheScope = { serverHash: 'server-a', userHash: 'user-a' }

function entry(path: string, body = 'x'.repeat(100)): CacheEntryInput {
  return {
    appId: 'demo',
    version: '1.0.0',
    path,
    body: new TextEncoder().encode(body),
    headers: { ETag: `"${path}"`, 'Content-Type': 'application/javascript' },
    status: 200,
  }
}

describe('H-2 put keeps an in-memory size/LRU index instead of rescanning the tree', () => {
  it('readdir/stat calls do not grow with the number of puts', async () => {
    const cache = await makeCache()
    for (let i = 0; i < 20; i += 1) await cache.put(scope, entry(`/warm-${String(i)}.js`))
    const before = { readdir: io.readdir, stat: io.stat }
    for (let i = 0; i < 50; i += 1) await cache.put(scope, entry(`/hot-${String(i)}.js`))
    expect(io.readdir - before.readdir).toBe(0)
    expect(io.stat - before.stat).toBe(0)
  })

  it('still evicts the least-recently-used record once over capacity', async () => {
    // 每条记录 = 100 B body + 少量 meta；容量放得下约 3 条。
    const cache = await makeCache(600)
    await cache.put(scope, entry('/a.js'))
    await cache.put(scope, entry('/b.js'))
    await cache.put(scope, entry('/c.js'))
    // 命中 /a.js ⇒ 它变成"最近使用"，下一次淘汰应先删 /b.js。
    expect(await cache.get(scope, 'demo', '1.0.0', '/a.js')).not.toBeNull()
    await cache.put(scope, entry('/d.js'))
    expect(await cache.get(scope, 'demo', '1.0.0', '/b.js')).toBeNull()
    expect(await cache.get(scope, 'demo', '1.0.0', '/a.js')).not.toBeNull()
    expect(await cache.get(scope, 'demo', '1.0.0', '/d.js')).not.toBeNull()
  })

  it('an index built from disk survives a fresh instance (existing records count toward capacity)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wasm-apps-cache-index-'))
    roots.push(root)
    const first = new WasmAppsCache({ root, maxBytes: 600, now: () => tick++ })
    await first.put(scope, entry('/a.js'))
    await first.put(scope, entry('/b.js'))
    await first.put(scope, entry('/c.js'))
    const second = new WasmAppsCache({ root, maxBytes: 600, now: () => tick++ })
    await second.put(scope, entry('/d.js'))
    expect(await second.get(scope, 'demo', '1.0.0', '/a.js')).toBeNull()
    expect(await second.get(scope, 'demo', '1.0.0', '/d.js')).not.toBeNull()
  })
})

describe('H-7 conditional reads only the metadata', () => {
  it('a matching If-None-Match never reads the cached body', async () => {
    const cache = await makeCache()
    await cache.put(scope, entry('/app.js'))
    io.readFiles.length = 0
    expect(await cache.conditional(scope, 'demo', '1.0.0', '/app.js', '"/app.js"')).toEqual({ status: 304 })
    expect(io.readFiles.filter(path => path.endsWith('.bin'))).toEqual([])
    expect(io.readFiles.filter(path => path.endsWith('.json'))).toHaveLength(1)
  })

  it('a record whose body vanished is still a miss', async () => {
    const cache = await makeCache()
    await cache.put(scope, entry('/gone.js'))
    await cache.clearApp(scope, 'demo')
    expect(await cache.conditional(scope, 'demo', '1.0.0', '/gone.js', '"/gone.js"')).toBe('miss')
  })
})

describe('H-9 clearing the cache voids in-flight writes', () => {
  it('a put that straddles clearAll() does not resurrect the previous user content', async () => {
    const cache = await makeCache()
    let release!: () => void
    io.mkdirGate = new Promise<void>(resolve => { release = resolve })
    const pending = cache.put(scope, entry('/stale.js'))
    // put 卡在 ensureDir 上：此刻完成一次完整的清空（登出）。
    await new Promise(resolve => setTimeout(resolve, 5))
    await cache.clearAll()
    release()
    await pending
    expect(await cache.get(scope, 'demo', '1.0.0', '/stale.js')).toBeNull()
  })

  it('a put that straddles clearApp() for the same app is voided too', async () => {
    const cache = await makeCache()
    let release!: () => void
    io.mkdirGate = new Promise<void>(resolve => { release = resolve })
    const pending = cache.put(scope, entry('/stale.js'))
    await new Promise(resolve => setTimeout(resolve, 5))
    await cache.clearApp(scope, 'demo')
    release()
    await pending
    expect(await cache.get(scope, 'demo', '1.0.0', '/stale.js')).toBeNull()
  })
})
