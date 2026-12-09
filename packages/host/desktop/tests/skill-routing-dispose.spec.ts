/**
 * AUDIT-2026-12-08 D-8：agent 销毁后的残留。
 *
 * 1. 销毁时只有"表存在且属于这个 agent"才清，于是没有表的 agent（目录不完整且为空、
 *    预热还没跑完）的 states 永远留着；
 * 2. 在途的异步 refresh 在销毁之后落地，会把已销毁 agent 的表（连同整个 Agent 对象）
 *    重新插回去 —— 系统提示继续按它渲染，内存也放不掉。
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { SkillCatalogSnapshot, SkillSummary } from '@deepseek-ai/dsh-skill'
import type { PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it } from 'vitest'
import * as SkillRouting from '../src/skill-routing.ts'

class FakeTools extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  get(name: string): { readonly name: string } | undefined {
    return name === 'skill' ? { name } : undefined
  }
}

/** 目录替身：`gate` 非空时 snapshot 挂起到它 resolve（模拟慢目录）。 */
class FakeSkills extends Service {
  skills: SkillSummary[] = []
  complete = true
  gate: Promise<void> | undefined

  constructor(ctx: Context) {
    super(ctx, 'skills')
  }

  async list(): Promise<SkillSummary[]> {
    return this.skills
  }

  async snapshot(): Promise<SkillCatalogSnapshot> {
    const skills = this.skills
    const complete = this.complete
    if (this.gate !== undefined) await this.gate
    return { skills, complete }
  }

  async get(): Promise<undefined> {
    return undefined
  }
}

const salarySkill: SkillSummary = {
  name: 'demo-salary-trend',
  description: '薪酬趋势、对比与调薪台账。',
  whenToUse: '触发词：薪酬、薪酬分析；用户问薪酬时使用。',
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'user-dsh',
  provider: 'filesystem',
}

function fakeAgent(id = 'demo-agent'): Agent {
  return { id, session: { header: { cwd: '/tmp/demo' } } } as unknown as Agent
}

function userMessage(id: string, text: string): UserMessage {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } as unknown as UserMessage
}

async function compose(): Promise<{ ctx: Context, skills: FakeSkills }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(FakeTools)
  await ctx.plugin(FakeSkills)
  await ctx.plugin(SkillRouting, { autoLoad: 'off' })
  return { ctx, skills: ctx.get('skills') as unknown as FakeSkills }
}

async function routingText(ctx: Context, agent: Agent): Promise<string> {
  const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent } as never)
  return assembly.sections.find(section => section.name === 'desktop:skill-routing')?.text ?? ''
}

function execution(name: string, agent: Agent, args: Record<string, unknown> = {}): ToolExecution {
  return { name, agent, callId: 'call-1', arguments: args, signal: new AbortController().signal } as unknown as ToolExecution
}

describe('skill routing teardown (D-8)', () => {
  it('does not resurrect a disposed agent\'s table from an in-flight refresh', async () => {
    const { ctx, skills } = await compose()
    try {
      skills.skills = [salarySkill]
      let release!: () => void
      skills.gate = new Promise<void>((resolve) => { release = resolve })
      const agent = fakeAgent()
      const created = ctx.serial('agent/created', { agent, source: 'startup' })
      await ctx.serial('agent/disposed', { agent })
      release()
      await created
      expect(await routingText(ctx, agent)).toBe('')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('drops the turn state of an agent that never had a table', async () => {
    const { ctx, skills } = await compose()
    try {
      // 目录不完整且为空 ⇒ 这个 agent 没有表，但 tools/result 已经给它建了 state。
      skills.skills = []
      skills.complete = false
      const first = fakeAgent('reused-id')
      await ctx.serial('agent/created', { agent: first, source: 'startup' })
      await ctx.serial('tools/result', execution('skill', first, { name: 'demo-salary-trend' }), {
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      } as unknown as ToolExecutionResult)
      await ctx.serial('agent/disposed', { agent: first })

      // 同 id 的新 agent：上一位"已加载"的残留不能让技能优先闸门放行。
      skills.skills = [salarySkill]
      skills.complete = true
      const second = fakeAgent('reused-id')
      await ctx.serial('agent/created', { agent: second, source: 'startup' })
      const messages = [userMessage('m1', '帮我做薪酬分析')]
      await ctx.waterfall('agent/pre-step', {
        agent: second, messages, turn: 1, step: 1, signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter', messages }))
      const decision = await ctx.waterfall(
        'tools/pre-execute',
        execution('mcp__hr__query', second),
        (): Promise<PreToolDecision> => Promise.resolve({ kind: 'allow' }),
      ) as PreToolDecision
      expect(decision.kind).toBe('deny')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
