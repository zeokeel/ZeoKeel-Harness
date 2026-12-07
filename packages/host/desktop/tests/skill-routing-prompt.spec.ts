/**
 * Skill-routing prompt — the regression this file exists for.
 *
 * The upstream `dsh-tool-skill` consumer publishes its `<available_skills>`
 * catalog only when `ctx.skills.snapshot()` reports `complete === true`
 * (2026-12-01 现场：一份会话从头到尾没有目录消息，但按名 `skill` 加载成功，
 * 于是"装了技能却永远不命中")。Our section must therefore render from the
 * discovered summaries themselves, never from the completeness flag.
 *
 * Both branches are pinned here with the same fixture: `complete: true` and
 * `complete: false` must produce the same section text. Deleting the section
 * registration (or re-introducing a `complete` gate) turns the second case red.
 *
 * Scope note: this is a Host-side prompt section, so the fixture is a real
 * `SystemPrompt` service plus minimal fake `skills` / `tools` services — not a
 * full agent composition.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { SkillCatalogSnapshot, SkillSummary } from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it } from 'vitest'
import * as SkillRouting from '../src/skill-routing.ts'

const SECTION_NAME = 'desktop:skill-routing'

/** Minimal `ctx.tools` stand-in: only the visibility probe for `skill` matters. */
class FakeTools extends Service {
  /** Set false to model a composition where the loader tool is absent. */
  skillVisible = true

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /** @returns the fake definition for `skill`, or `undefined` when hidden. */
  get(name: string): { readonly name: string } | undefined {
    return this.skillVisible && name === 'skill' ? { name } : undefined
  }
}

/** Minimal `ctx.skills` stand-in: returns a fixed catalog and completeness. */
class FakeSkills extends Service {
  skills: SkillSummary[] = []
  complete = true
  snapshotCalls = 0

  constructor(ctx: Context) {
    super(ctx, 'skills')
  }

  /** @returns the fixture summaries. */
  async list(): Promise<SkillSummary[]> {
    return this.skills
  }

  /** @returns the fixture summaries plus the completeness flag under test. */
  async snapshot(): Promise<SkillCatalogSnapshot> {
    this.snapshotCalls += 1
    return { skills: this.skills, complete: this.complete }
  }
}

const salarySkill: SkillSummary = {
  name: 'demo-salary-trend',
  description: '做薪酬趋势看板与薪酬对比报告。',
  whenToUse: '用户问「今年的薪酬分析情况」「25年和26年薪酬对比」时使用。',
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'user-dsh',
  provider: 'filesystem',
}

const reimbursementSkill: SkillSummary = {
  name: 'demo-reimbursement-board',
  description: '做报销趋势、排行与合规初筛。',
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'user-dsh',
  provider: 'filesystem',
}

const disabledSkill: SkillSummary = {
  name: 'demo-hidden-skill',
  description: '只允许用户手动调用。',
  invocation: { modelInvocable: false, userInvocable: true },
  source: 'user-dsh',
  provider: 'filesystem',
}

interface Harness {
  readonly ctx: Context
  readonly skills: FakeSkills
  readonly tools: FakeTools
}

/** Compose the real prompt service plus the two fake registries. */
async function harness(): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(FakeTools)
  await ctx.plugin(FakeSkills)
  await ctx.plugin(SkillRouting, {})
  return {
    ctx,
    skills: ctx.get('skills') as unknown as FakeSkills,
    tools: ctx.get('tools') as unknown as FakeTools,
  }
}

/** One fake agent identity; only `id` and the session cwd are read by the plugin. */
function fakeAgent(id = 'demo-agent'): Agent {
  return { id, session: { header: { cwd: '/tmp/demo-workspace' } } } as unknown as Agent
}

/** Prime the per-agent table through the real `agent/created` event. */
async function createAgent(harnessed: Harness, agent: Agent): Promise<void> {
  await harnessed.ctx.serial('agent/created', { agent, source: 'startup' })
}

/** The routing section text for one agent's prompt assembly. */
async function routingText(harnessed: Harness, agent: Agent): Promise<string> {
  const assembly = await harnessed.ctx.systemPrompt.assemble({ scope: agent, agent } as never)
  return assembly.sections.find(section => section.name === SECTION_NAME)?.text ?? ''
}

describe('skill routing prompt section', () => {
  it('lists name + whenToUse and skips skills the model may not invoke', async () => {
    const harnessed = await harness()
    try {
      harnessed.skills.skills = [salarySkill, reimbursementSkill, disabledSkill]
      const agent = fakeAgent()
      await createAgent(harnessed, agent)

      const text = await routingText(harnessed, agent)

      expect(text).toContain('- `demo-salary-trend`:')
      expect(text).toContain('「今年的薪酬分析情况」')
      expect(text).toContain('- `demo-reimbursement-board`:')
      expect(text).toContain('做报销趋势、排行与合规初筛。')
      expect(text).not.toContain('demo-hidden-skill')
      // The rules are what make this an executable policy, not another catalog.
      expect(text).toContain('不是结论')
    } finally {
      await harnessed.ctx.fiber.dispose()
    }
  })

  it('still renders when the upstream catalog snapshot is incomplete', async () => {
    const harnessed = await harness()
    try {
      harnessed.skills.skills = [salarySkill]
      harnessed.skills.complete = false
      const agent = fakeAgent()
      await createAgent(harnessed, agent)

      const text = await routingText(harnessed, agent)

      expect(harnessed.skills.snapshotCalls).toBeGreaterThan(0)
      expect(text).toContain('- `demo-salary-trend`:')
      expect(text).toContain('今年的薪酬分析情况')
    } finally {
      await harnessed.ctx.fiber.dispose()
    }
  })

  it('does not let a skill description break prompt interpolation', async () => {
    const harnessed = await harness()
    try {
      harnessed.skills.skills = [{
        ...salarySkill,
        whenToUse: '含 {{broken_reference}} 的用途。',
      }]
      const agent = fakeAgent()
      await createAgent(harnessed, agent)

      // `interpolate: false` keeps the literal braces from failing assembly.
      const text = await routingText(harnessed, agent)
      expect(text).toContain('{{broken_reference}}')
    } finally {
      await harnessed.ctx.fiber.dispose()
    }
  })

  it('contributes nothing when the skill loader tool is not visible', async () => {
    const harnessed = await harness()
    try {
      harnessed.skills.skills = [salarySkill]
      harnessed.tools.skillVisible = false
      const agent = fakeAgent()
      await createAgent(harnessed, agent)

      expect(await routingText(harnessed, agent)).toBe('')
    } finally {
      await harnessed.ctx.fiber.dispose()
    }
  })

  it('contributes nothing when disabled by configuration', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(FakeTools)
      await ctx.plugin(FakeSkills)
      await ctx.plugin(SkillRouting, { enabled: false })
      const skills = ctx.get('skills') as unknown as FakeSkills
      skills.skills = [salarySkill]
      const agent = fakeAgent()
      await ctx.serial('agent/created', { agent, source: 'startup' })

      const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent } as never)
      const text = assembly.sections.find(section => section.name === SECTION_NAME)?.text ?? ''
      expect(text).toBe('')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
