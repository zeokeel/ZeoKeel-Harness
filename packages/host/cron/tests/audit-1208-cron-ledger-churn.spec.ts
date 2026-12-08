/**
 * AUDIT-2026-12-08 C-2 / O-2：cron 账本的写放大。
 *
 * 审计实测：调度器每 30s 用 `setScheduler({ lastTickAt })` 把整份账本深拷贝 + 重写 +
 * fsync 一次，并 bump revision ⇒ 每 30s 一帧 SSE、客户端随即拉 2 次 `/state`；每次执行
 * 还要 4 次全量 mutate，执行记录原样复制 prompt（最多 100 条/任务，prompt 无上限）。
 * 50 任务 × 4 KB prompt 时账本约 20.7 MB，单次 mutate 约 104 ms。
 *
 * 这里钉住修复后的契约（每条在修复前都会红）：
 *  1. 纯 tick（只有 lastTickAt）不写盘、不 bump revision、不通知订阅者；
 *  2. 有错误要清时照常落盘；只读/已封存账本照常拒绝；
 *  3. 一次执行结算 = 一次写（sessionId/prompt 同写落地），记录里只有 digest + 截断摘要；
 *  4. 旧账本里的完整 prompt 副本在加载时压缩；
 *  5. 写失败回滚在浅备份下仍然精确（执行行、nextRunAt 都恢复）；
 *  6. 面板从 job 读完整 prompt；SSE 帧只差 lastTickAt 时客户端不重拉，换账号时重拉。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HostCronLedger } from '../src/host-ledger.ts'
import { HostCronService } from '../src/host-service.ts'
import { executionPromptView, PROMPT_EXCERPT_CHARS, promptDigest } from '../src/jobs.ts'
import type { CronAction, CronEventPayload, CronSnapshot } from '../src/protocol.ts'
import type { CronTransport } from '../src/client/host-api.ts'
import { CronController } from '../src/client/controller.ts'

const T0 = new Date(2026, 11, 8, 9, 0, 0).getTime()
const BIG_PROMPT = 'x'.repeat(4096)

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'c2-cron-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const ledgerPath = (): string => join(home, 'cron', 'ledger.json')

function createAction(id: string, prompt = `prompt-of-${id}`): CronAction {
  return { kind: 'create', id, input: { name: id, cron: '0 9 * * *', action: { kind: 'agent', prompt }, enabled: true } }
}

describe('C-2: lastTickAt 只放内存', () => {
  it('纯 tick 不写盘、不 bump revision、不通知订阅者', () => {
    const ledger = new HostCronLedger({ dshHomeDir: home, now: () => T0 })
    ledger.applyRequest('r1', createAction('job-1'))
    const bytes = readFileSync(ledgerPath(), 'utf8')
    const mtime = statSync(ledgerPath()).mtimeMs
    const revision = ledger.state().revision
    let notified = 0
    ledger.subscribe(() => { notified += 1 })

    for (let tick = 1; tick <= 10; tick += 1) ledger.setScheduler({ lastTickAt: T0 + tick * 30_000, error: undefined })

    expect(ledger.state().revision).toBe(revision)
    expect(notified).toBe(0)
    expect(readFileSync(ledgerPath(), 'utf8')).toBe(bytes)
    expect(statSync(ledgerPath()).mtimeMs).toBe(mtime)
    // 内存里仍然是最新值，并随下一次真实写入落盘。
    expect(ledger.state().scheduler.lastTickAt).toBe(T0 + 10 * 30_000)
    ledger.applyRequest('r2', createAction('job-2'))
    expect((JSON.parse(readFileSync(ledgerPath(), 'utf8')) as { scheduler: { lastTickAt?: number } }).scheduler.lastTickAt)
      .toBe(T0 + 10 * 30_000)
    ledger.dispose()
  })

  it('tick 需要清掉已记录的错误时照常落盘', () => {
    const ledger = new HostCronLedger({ dshHomeDir: home, now: () => T0 })
    ledger.setScheduler({ error: 'disk full' })
    const revision = ledger.state().revision
    ledger.setScheduler({ lastTickAt: T0, error: undefined })
    expect(ledger.state().revision).toBe(revision + 1)
    expect(ledger.state().scheduler.error).toBeUndefined()
    expect(JSON.parse(readFileSync(ledgerPath(), 'utf8')).scheduler.error).toBeUndefined()
    ledger.dispose()
  })

  it('HostCronService：tick 不推 SSE 帧', () => {
    const ledger = new HostCronLedger({ dshHomeDir: home, now: () => T0 })
    const service = new HostCronService({} as never, { ledger, now: () => T0 })
    service.apply('r1', createAction('job-1'))
    let frames = 0
    service.subscribe(() => { frames += 1 })
    ledger.setScheduler({ lastTickAt: T0 + 30_000, error: undefined })
    ledger.setScheduler({ lastTickAt: T0 + 60_000, error: undefined })
    expect(frames).toBe(0)
    service.dispose()
  })
})

describe('C-2: 执行记录不复制 prompt，结算一次写', () => {
  it('settle 同写落地 sessionId 与 prompt digest/摘要', () => {
    const ledger = new HostCronLedger({ dshHomeDir: home, now: () => T0 })
    ledger.applyRequest('r1', createAction('job-1', BIG_PROMPT))
    const opened = ledger.applyRequest('r2', { kind: 'run', jobId: 'job-1' }).run!
    const revision = ledger.state().revision
    ledger.settle('job-1', opened.execution.id, 'succeeded', undefined, { sessionId: 'session-1', prompt: BIG_PROMPT })
    expect(ledger.state().revision).toBe(revision + 1)
    const row = ledger.state().jobs[0]!.executions[0]!
    expect(row).toMatchObject({ sessionId: 'session-1', promptDigest: promptDigest(BIG_PROMPT), result: 'succeeded' })
    expect(row.promptExcerpt).toHaveLength(PROMPT_EXCERPT_CHARS)
    expect('prompt' in row).toBe(false)
    // 磁盘上只有任务本身那一份 prompt。
    expect(readFileSync(ledgerPath(), 'utf8').split(BIG_PROMPT).length - 1).toBe(1)
    ledger.dispose()
  })

  it('旧账本里执行记录的完整 prompt 在加载时压缩', () => {
    const seed = new HostCronLedger({ dshHomeDir: home, now: () => T0 })
    seed.applyRequest('r1', createAction('job-1', BIG_PROMPT))
    seed.dispose()
    const document = JSON.parse(readFileSync(ledgerPath(), 'utf8')) as { jobs: Array<{ executions: unknown[] }> }
    document.jobs[0]!.executions = Array.from({ length: 3 }, (_, index) => ({
      id: `legacy-${String(index)}`, triggeredAt: T0, endedAt: T0, result: 'succeeded', prompt: BIG_PROMPT,
    }))
    writeFileSync(ledgerPath(), JSON.stringify(document))

    const ledger = new HostCronLedger({ dshHomeDir: home, now: () => T0 })
    for (const row of ledger.state().jobs[0]!.executions) {
      expect('prompt' in row).toBe(false)
      expect(row.promptDigest).toBe(promptDigest(BIG_PROMPT))
    }
    ledger.dispose() // flushes the pending compaction
    expect(readFileSync(ledgerPath(), 'utf8').split(BIG_PROMPT).length - 1).toBe(1)
  })

  it('写失败时浅备份仍然把执行行与 nextRunAt 精确回滚', () => {
    const ledger = new HostCronLedger({ dshHomeDir: home, now: () => T0 })
    ledger.applyRequest('r1', createAction('job-1'))
    const opened = ledger.applyRequest('r2', { kind: 'run', jobId: 'job-1' }).run!
    const before = ledger.state()
    unlinkSync(ledgerPath())
    mkdirSync(ledgerPath())
    writeFileSync(join(ledgerPath(), 'keep'), 'x')
    expect(() => { ledger.settle('job-1', opened.execution.id, 'failed', 'boom', { sessionId: 's', prompt: 'p' }) }).toThrow()
    expect(() => { ledger.skipMissedFor('job-1', T0 + 365 * 86_400_000) }).toThrow()
    expect(ledger.state()).toEqual(before)
  })
})

describe('C-2: 面板与 SSE', () => {
  it('prompt 从 job 读取；任务提示词变更后只显示摘要', () => {
    const execution = { promptDigest: promptDigest('hello'), promptExcerpt: 'hello' }
    expect(executionPromptView({ action: { kind: 'agent', prompt: 'hello' } }, execution)).toEqual({ text: 'hello', excerptOnly: false })
    expect(executionPromptView({ action: { kind: 'agent', prompt: 'changed' } }, execution)).toEqual({ text: 'hello', excerptOnly: true })
    expect(executionPromptView({ action: { kind: 'agent', prompt: 'hello' } }, {})).toBeUndefined()
  })

  it('只差 lastTickAt 的帧不重拉 /state；换账号（scope）重拉', async () => {
    const listeners = new Set<(event?: CronEventPayload) => void>()
    let stateCalls = 0
    const snapshot: CronSnapshot = { schemaVersion: 2, revision: 1, jobs: [], scheduler: { timeZone: 'UTC' } }
    const transport: CronTransport = {
      bootstrap: async () => snapshot,
      state: async () => { stateCalls += 1; return snapshot },
      action: async () => snapshot,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    } as CronTransport
    const controller = new CronController({ transport, refetchDebounceMs: 1 })
    controller.start()
    const settle = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 20)) }
    await settle()
    const frame = (lastTickAt: number, scope = 0): void => {
      for (const listener of listeners) listener({ revision: 1, scope, scheduler: { timeZone: 'UTC', lastTickAt } })
    }
    frame(T0)
    await settle()
    const afterFirst = stateCalls
    frame(T0 + 30_000)
    frame(T0 + 60_000)
    await settle()
    expect(stateCalls).toBe(afterFirst)
    frame(T0 + 90_000, 1)
    await settle()
    expect(stateCalls).toBe(afterFirst + 1)
    controller.dispose()
  })
})
