/**
 * AUDIT-2026-12-08 P1-2 / C-1：模型经 cron_create 建的任务，权限不得高于调用方会话
 * 当前的权限预设。
 *
 * 事故形状：会话跑在「需审批」预设下，模型（或被提示注入的页面内容）调用
 * `cron_create({ permission: '<完全访问预设>', enabled: true })` 再 `cron_run`，Host
 * 就新开一个完全访问、免审批的会话无人值守执行。产品口径（所有者 2026-12-08）：
 * agent 是员工分身，可以建定时任务、可以启用和立即触发（不额外加审批），但任务
 * 的权限上限是**创建它的会话此刻的预设**；未指定时继承该预设，而不是部署默认。
 *
 * 判据：预设名由部署配置，本身无序；按预设打包的两个旋钮（沙箱模式 × 审批策略）
 * 做偏序比较——两个旋钮都不更宽才算「不高于」。`auto` 带有旋钮之外的审阅器，只与
 * 自身相等；服务没有 `resolve` 时只认同名。
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { HostCronLedger } from '../src/host-ledger.ts'
import { HostCronService } from '../src/host-service.ts'
import type { CronPermissionPresets } from '../src/host-executor.ts'
import { registerCronTools } from '../src/tools.ts'
import { CALLER_EXEC, DEFAULT_BUNDLES, fakePresets } from './helpers/presets.ts'

const ROSTER = ['read-only', 'workspace-write', 'danger-full-access']

function harness(presets: CronPermissionPresets | undefined): {
  create: (args: Record<string, unknown>, exec?: unknown) => Promise<{ id: string }>
  permissionOf: (id: string) => string | undefined
  jobCount: () => number
  dispose: () => void
} {
  const home = mkdtempSync(join(tmpdir(), 'zeokeel-cron-p12-'))
  const tools = new Map<string, ToolDefinition>()
  const ctx = {
    get: () => undefined,
    tools: { register: (definition: ToolDefinition) => { tools.set(definition.name, definition); return () => {} } },
  } as unknown as Context
  const service = new HostCronService({} as never, {
    ledger: new HostCronLedger({ dshHomeDir: home }),
    now: () => 1_800_000_000_000,
  })
  registerCronTools(ctx, service, { permissionPresets: () => presets })
  return {
    create: async (args, exec = CALLER_EXEC) =>
      await tools.get('cron_create')!.execute({ name: 'job', cron: '0 9 * * *', prompt: 'p', ...args }, exec as never) as { id: string },
    permissionOf: id => service.listVisibleJobs().find(job => job.id === id)?.action.permission,
    jobCount: () => service.listVisibleJobs().length,
    dispose: () => {
      service.dispose()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

describe('P1-2: cron_create 权限不高于调用方会话预设', () => {
  it('需审批会话指定完全访问预设 ⇒ 拒绝，且不落任务', async () => {
    const h = harness(fakePresets(ROSTER, 'workspace-write', DEFAULT_BUNDLES))
    try {
      await expect(h.create({ permission: 'danger-full-access', enabled: true }))
        .rejects.toThrow('高于当前会话的预设 workspace-write')
      expect(h.jobCount()).toBe(0)
    } finally { h.dispose() }
  })

  it('指定不高于当前的预设 ⇒ 按指定钉住', async () => {
    const h = harness(fakePresets(ROSTER, 'workspace-write', DEFAULT_BUNDLES))
    try {
      expect(h.permissionOf((await h.create({ permission: 'read-only' })).id)).toBe('read-only')
      expect(h.permissionOf((await h.create({ permission: 'workspace-write' })).id)).toBe('workspace-write')
    } finally { h.dispose() }
  })

  it('未指定 ⇒ 继承调用方当前预设（不是部署默认）', async () => {
    const h = harness(fakePresets(ROSTER, 'read-only', DEFAULT_BUNDLES))
    try {
      expect(h.permissionOf((await h.create({})).id)).toBe('read-only')
    } finally { h.dispose() }
  })

  it('完全访问会话可以指定任何不更宽的预设，并可直接启用', async () => {
    const h = harness(fakePresets(ROSTER, 'danger-full-access', DEFAULT_BUNDLES))
    try {
      expect(h.permissionOf((await h.create({ permission: 'workspace-write', enabled: true })).id)).toBe('workspace-write')
    } finally { h.dispose() }
  })

  it('旋钮偏序：沙箱更窄但审批更宽也算更高', async () => {
    const bundles = { ...DEFAULT_BUNDLES, 'ro-yolo': { sandbox: 'read-only', approval: 'never' } }
    const h = harness(fakePresets([...ROSTER, 'ro-yolo'], 'workspace-write', bundles))
    try {
      await expect(h.create({ permission: 'ro-yolo' })).rejects.toThrow('高于当前会话的预设')
    } finally { h.dispose() }
  })

  it('调用方预设无法确定（无会话 / custom）⇒ fail-closed', async () => {
    const h = harness(fakePresets(ROSTER, 'custom', DEFAULT_BUNDLES))
    try {
      await expect(h.create({})).rejects.toThrow('无法确定当前会话的权限预设（当前：custom）')
      await expect(h.create({}, {})).rejects.toThrow('无法确定当前会话的权限预设（当前：-）')
      expect(h.jobCount()).toBe(0)
    } finally { h.dispose() }
  })

  it('服务没有 resolve ⇒ 只能指定与当前会话相同的预设', async () => {
    const h = harness(fakePresets(ROSTER, 'danger-full-access'))
    try {
      await expect(h.create({ permission: 'read-only' })).rejects.toThrow('高于当前会话的预设')
      expect(h.permissionOf((await h.create({ permission: 'danger-full-access' })).id)).toBe('danger-full-access')
    } finally { h.dispose() }
  })

  it('auto 只与自身相等', async () => {
    const bundles = { ...DEFAULT_BUNDLES, auto: { sandbox: 'danger-full-access', approval: 'ask' } }
    const h = harness(fakePresets([...ROSTER, 'auto'], 'danger-full-access', bundles))
    try {
      await expect(h.create({ permission: 'auto' })).rejects.toThrow('高于当前会话的预设')
    } finally { h.dispose() }
  })

  it('未组合预设服务 ⇒ 不能指定 permission，未指定时照常创建（无预设可提权）', async () => {
    const h = harness(undefined)
    try {
      await expect(h.create({ permission: 'danger-full-access' })).rejects.toThrow('权限预设服务不可用')
      expect(h.permissionOf((await h.create({})).id)).toBeUndefined()
    } finally { h.dispose() }
  })
})
