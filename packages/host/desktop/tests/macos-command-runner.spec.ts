import { describe, expect, it } from 'vitest'
import {
  MacosCommandFailure,
  MacosCommandTimeout,
  createMacosCommandRunner,
  runMacosCommand,
} from '../src/macos-update-install.ts'

// AUDIT-2026-12-08 D-3：命令边界曾是主进程里无超时的 `spawnSync`，`hdiutil attach` 卡死时
// 整个应用永久挂起。这里用真实子进程（POSIX `sh`/`sleep`）验证：不阻塞事件循环、超时会杀进程。
describe.skipIf(process.platform === 'win32')('macOS command runner (D-3)', () => {
  it('does not block the event loop while the command runs', async () => {
    let ticked = false
    const pending = runMacosCommand('sleep', ['0.3'])
    setTimeout(() => { ticked = true }, 20)
    await pending
    expect(ticked).toBe(true)
  })

  it('kills a command that outlives its timeout and reports it as a timeout', async () => {
    const run = createMacosCommandRunner({ sleep: 100 })
    const started = Date.now()
    const failure = await run('sleep', ['30']).catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(MacosCommandTimeout)
    expect(failure).toBeInstanceOf(MacosCommandFailure)
    expect((failure as MacosCommandFailure).status).toBeNull()
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('merges stdout and stderr and keeps the exit status on failure', async () => {
    expect(await runMacosCommand('sh', ['-c', 'printf out; printf err >&2'])).toBe('outerr')
    const failure = await runMacosCommand('sh', ['-c', 'exit 1']).catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(MacosCommandFailure)
    expect(failure).not.toBeInstanceOf(MacosCommandTimeout)
    expect((failure as MacosCommandFailure).status).toBe(1)
  })
})
