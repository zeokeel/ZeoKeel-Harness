import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installRunTempDir } from '../src/run-temp-dir.ts'

// AUDIT-2026-12-08 D-1：上游插件在系统临时目录里按会话 mkdtemp、只在 dispose 时删；强退/
// 崩溃全部遗留。产品把本进程的临时目录收进 `<homeDir>/tmp/run-<pid>`，启动时回收属主已死的。
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function home(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-run-tmp-'))
  roots.push(root)
  return root
}

describe('installRunTempDir (D-1)', () => {
  it('points TMPDIR at a private per-pid directory under the data root', () => {
    const env: NodeJS.ProcessEnv = {}
    const result = installRunTempDir({ home: home(), pid: 4242, platform: 'linux', env, probe: () => 'alive' })
    expect(result.path.endsWith(join('tmp', 'run-4242'))).toBe(true)
    expect(env.TMPDIR).toBe(result.path)
    expect(env.TEMP).toBeUndefined()
    expect(statSync(result.path).isDirectory()).toBe(true)
    if (process.platform !== 'win32') expect(statSync(result.path).mode & 0o777).toBe(0o700)
  })

  it('sets TEMP/TMP on Windows', () => {
    const env: NodeJS.ProcessEnv = {}
    const result = installRunTempDir({ home: home(), pid: 7, platform: 'win32', env, probe: () => 'alive' })
    expect(env.TEMP).toBe(result.path)
    expect(env.TMP).toBe(result.path)
    expect(env.TMPDIR).toBeUndefined()
  })

  it('reclaims only run-* directories whose owner is provably gone', async () => {
    const root = home()
    const tmp = join(root, 'tmp')
    for (const name of ['run-100', 'run-200', 'run-300', 'notes']) {
      mkdirSync(join(tmp, name), { recursive: true })
      writeFileSync(join(tmp, name, 'objects.pack'), 'x')
    }
    const liveness: Record<number, 'alive' | 'gone' | 'unknown'> = { 100: 'gone', 200: 'alive', 300: 'unknown' }
    const result = installRunTempDir({ home: root, pid: 999, platform: 'linux', env: {}, probe: pid => liveness[pid] ?? 'unknown' })
    expect(await result.reclaimed).toEqual(['run-100'])
    expect(existsSync(join(tmp, 'run-100'))).toBe(false)
    expect(existsSync(join(tmp, 'run-200'))).toBe(true)
    expect(existsSync(join(tmp, 'run-300'))).toBe(true)
    expect(existsSync(join(tmp, 'notes'))).toBe(true)
  })

  it('empties a same-pid leftover from an earlier run that reused the pid', () => {
    const root = home()
    mkdirSync(join(root, 'tmp', 'run-55'), { recursive: true })
    writeFileSync(join(root, 'tmp', 'run-55', 'stale'), 'x')
    const result = installRunTempDir({ home: root, pid: 55, platform: 'linux', env: {}, probe: () => 'alive' })
    expect(existsSync(join(result.path, 'stale'))).toBe(false)
  })
})
