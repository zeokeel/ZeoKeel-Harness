import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// AUDIT-2026-12-08 D-7：每行日志曾经都是 existsSync + lstatSync + appendFileSync（打开/关闭
// 一次文件），目录超上限后每写一行还要整目录 readdir + lstat。这里数系统调用作判据。
const counts = vi.hoisted(() => ({ existsSync: 0, lstatSync: 0, readdirSync: 0, appendFileSync: 0, openSync: 0 }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const counted = <K extends keyof typeof counts>(name: K) => ((...args: unknown[]) => {
    counts[name] += 1
    return (actual[name] as (...a: unknown[]) => unknown)(...args)
  }) as unknown as (typeof actual)[K]
  return {
    ...actual,
    default: actual,
    existsSync: counted('existsSync'),
    lstatSync: counted('lstatSync'),
    readdirSync: counted('readdirSync'),
    appendFileSync: counted('appendFileSync'),
    openSync: counted('openSync'),
  }
})

const { LogFileSink } = await import('../src/log-files.ts')

function resetCounts(): void {
  for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] = 0
}

const sinks: InstanceType<typeof LogFileSink>[] = []
afterEach(() => {
  for (const sink of sinks.splice(0)) sink.close()
})

describe('log sink per-line syscalls (D-7)', () => {
  it('keeps the file open instead of re-checking and reopening it on every line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-log-syscalls-'))
    const sink = new LogFileSink(dir, { maxFileBytes: 10 * 1024 * 1024, maxDirectoryBytes: 200 * 1024 * 1024 })
    sinks.push(sink)
    resetCounts()
    for (let index = 0; index < 500; index += 1) sink.write('error', `line ${String(index)}`)
    // 两个文件（全量 + error）各打开一次；首次 rollDate 读一次目录状态。
    expect(counts.existsSync + counts.lstatSync).toBeLessThanOrEqual(10)
    expect(counts.openSync + counts.appendFileSync).toBeLessThanOrEqual(2)
    const text = readFileSync(join(dir, readdirSync(dir).find(name => !name.includes('.error'))!), 'utf8')
    expect(text.split('\n')).toHaveLength(501)
  })

  it('does not rescan the directory on every line while it stays over the cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-log-syscalls-'))
    // 单行就超目录上限：清理删不到上限以下时，旧实现每行都 readdir 整个目录。
    const sink = new LogFileSink(dir, { maxFileBytes: 1024 * 1024, maxDirectoryBytes: 8 })
    sinks.push(sink)
    resetCounts()
    for (let index = 0; index < 200; index += 1) sink.write('info', `over the cap ${String(index)}`)
    expect(counts.readdirSync).toBeLessThanOrEqual(5)
  })
})
