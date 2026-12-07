/**
 * Skill-first enforcement (2026-12-07).
 *
 * The field symptom: the catalog was in the prompt and `skill({name})` worked by
 * name, yet the default model (flash + reasoningEffort=off) called the MCP data
 * tools directly and never loaded a skill. Prompt text alone did not change that.
 *
 * This file pins the three mechanisms added for it:
 *  - trigger matching from `whenToUse: 触发词：…`;
 *  - deterministic auto-load (the matched skill body is injected as a
 *    `skill-invocation` user message, deduped per session);
 *  - one denial per turn when a matched skill is not loaded before an `mcp__*`
 *    call, with a copy that names the exact next call.
 *
 * Negative controls (must turn red when the implementation is removed):
 *  - deleting the `agent/pre-step` injection leaves `messages` unchanged;
 *  - making `tools/pre-execute` always allow leaves `kind === 'allow'`.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { SkillCatalogSnapshot, SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill'
import type { PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it } from 'vitest'
import * as SkillRouting from '../src/skill-routing.ts'

/** Minimal `ctx.tools` stand-in; the `skill` loader is always visible. */
class FakeTools extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /** @returns the fake definition for `skill`, or `undefined` when hidden. */
  get(name: string): { readonly name: string } | undefined {
    return name === 'skill' ? { name } : undefined
  }
}

/** Minimal `ctx.skills` stand-in with summaries plus loadable bodies. */
class FakeSkills extends Service {
  skills: SkillSummary[] = []
  complete = true
  bodies = new Map<string, string>()
  getCalls: string[] = []

  constructor(ctx: Context) {
    super(ctx, 'skills')
  }

  /** @returns the fixture summaries. */
  async list(): Promise<SkillSummary[]> {
    return this.skills
  }

  /** @returns the fixture summaries plus the completeness flag. */
  async snapshot(): Promise<SkillCatalogSnapshot> {
    return { skills: this.skills, complete: this.complete }
  }

  /** @returns one loadable definition, or `undefined` for an unknown name. */
  async get(name: string): Promise<SkillDefinition | undefined> {
    this.getCalls.push(name)
    const summary = this.skills.find(candidate => candidate.name === name)
    if (summary === undefined) return undefined
    return {
      ...summary,
      content: this.bodies.get(name) ?? `# ${name}\n\nskill body for ${name}`,
    } as SkillDefinition
  }
}

const policySkill: SkillSummary = {
  name: 'demo-policy-system',
  description: '制度条文的检索、读取与本地提取。',
  whenToUse: '触发词：制度、政策、年假、报销制度；用户问公司规定时使用。',
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'user-dsh',
  provider: 'filesystem',
}

const salarySkill: SkillSummary = {
  name: 'demo-salary-trend',
  description: '薪酬趋势、对比与调薪台账。',
  whenToUse: '触发词：薪酬、薪酬分析、薪酬对比、涨了多少；用户问薪酬时使用。',
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'user-dsh',
  provider: 'filesystem',
}

/** Fake agent identity; only `id` and the session cwd are read. */
function fakeAgent(id = 'demo-agent'): Agent {
  return { id, session: { header: { cwd: '/tmp/demo' } } } as unknown as Agent
}

/** One admitted user message. */
function userMessage(id: string, text: string): UserMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  } as unknown as UserMessage
}

/** Build the composition and prime one agent's skill table. */
async function harness(agent: Agent, config: Record<string, unknown> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(FakeTools)
  await ctx.plugin(FakeSkills)
  await ctx.plugin(SkillRouting, config)
  const registry = ctx.get('skills') as unknown as FakeSkills
  registry.skills = [policySkill, salarySkill]
  await ctx.serial('agent/created', { agent, source: 'startup' })
  return ctx
}

/** Dispatch the real `agent/pre-step` waterfall with one admitted user batch. */
async function preStep(
  ctx: Context,
  agent: Agent,
  messages: UserMessage[],
): Promise<PreStepDecision> {
  const next = (): Promise<PreStepDecision> => Promise.resolve({ kind: 'enter', messages })
  return await ctx.waterfall('agent/pre-step', {
    agent,
    messages,
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, next) as PreStepDecision
}

/** One fake tool execution; only `name`, `arguments` and `agent` are read. */
function execution(name: string, agent: Agent, args: Record<string, unknown> = {}): ToolExecution {
  return {
    name,
    agent,
    callId: 'call-1',
    arguments: args,
    signal: new AbortController().signal,
  } as unknown as ToolExecution
}

/** Dispatch the real `tools/pre-execute` waterfall. */
async function preExecute(ctx: Context, exec: ToolExecution): Promise<PreToolDecision> {
  return await ctx.waterfall('tools/pre-execute', exec, (): Promise<PreToolDecision> => Promise.resolve({ kind: 'allow' })) as PreToolDecision
}

/** Report one successful tool result (the loaded-skill signal). */
async function toolResult(ctx: Context, exec: ToolExecution, result: ToolExecutionResult): Promise<void> {
  await ctx.serial('tools/result', exec, result)
}

/** A successful result double. */
function okResult(): ToolExecutionResult {
  return { content: [{ type: 'text', text: 'ok' }], isError: false } as unknown as ToolExecutionResult
}

/** Best-effort teardown; older cordis builds expose no public dispose(). */
async function cleanup(ctx: Context): Promise<void> {
  const disposable = ctx as unknown as { dispose?: () => Promise<void> }
  if (typeof disposable.dispose === 'function') await disposable.dispose()
}

describe('skill trigger matching', () => {
  it('parses the 触发词 list and prefers the longest matches', () => {
    expect(SkillRouting.skillTriggers(policySkill)).toEqual([
      '报销制度',
      '制度',
      '政策',
      '年假',
    ])
  })

  it('falls back to quoted examples when no trigger marker exists', () => {
    const legacy: SkillSummary = {
      ...salarySkill,
      whenToUse: '用户问「今年的薪酬分析情况」「25年和26年薪酬对比」时使用。',
    }
    expect(SkillRouting.skillTriggers(legacy)).toEqual([
      '25年和26年薪酬对比',
      '今年的薪酬分析情况',
    ])
  })

  it('picks the skill whose triggers the request contains', () => {
    const match = SkillRouting.matchSkill('帮我做今年的薪酬分析', [policySkill, salarySkill])
    expect(match?.skill.name).toBe('demo-salary-trend')
    expect(match?.score).toBeGreaterThan(0)
  })

  it('returns undefined when nothing matches', () => {
    expect(SkillRouting.matchSkill('今天天气怎么样', [policySkill, salarySkill])).toBeUndefined()
  })
})

describe('skill auto-load', () => {
  it('injects the matched skill body as a skill-invocation message once', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent)
    try {
      const first = await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况怎么样')])
      expect(first.kind).toBe('enter')
      const injected = first.kind === 'enter' ? first.messages.filter(message => (message.source as { kind?: unknown }).kind === 'skill-invocation') : []
      expect(injected).toHaveLength(1)
      expect((injected[0]?.source as { name?: unknown }).name).toBe('demo-salary-trend')
      expect((injected[0]?.content[0] as { text?: string }).text).toContain('demo-salary-trend')

      // Same turn later steps must not inject again (the body stays in context).
      const second = await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况怎么样')])
      const again = second.kind === 'enter' ? second.messages.filter(message => (message.source as { kind?: unknown }).kind === 'skill-invocation') : []
      expect(again).toHaveLength(0)
    } finally {
      await cleanup(ctx)
    }
  })

  it('injects only a reminder when autoLoad is off', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent, { autoLoad: 'off' })
    try {
      const decision = await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况')])
      const messages = decision.kind === 'enter' ? decision.messages : []
      const reminder = messages.find(message => (message.source as { kind?: unknown }).kind === 'user' && message.id !== 'm1')
      expect(reminder).toBeDefined()
      expect((reminder?.content[0] as { text?: string }).text).toContain('<system-reminder>[skill-first]')
      expect(messages.some(message => (message.source as { kind?: unknown }).kind === 'skill-invocation')).toBe(false)
    } finally {
      await cleanup(ctx)
    }
  })
})

describe('skill-first deny gate', () => {
  it('denies the first matching MCP call of a turn and lets the retry through', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent, { autoLoad: 'off' })
    try {
      await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况')])
      const exec = execution('mcp__hr-data__report_reimburse_deadbeef', agent)
      const first = await preExecute(ctx, exec)
      expect(first.kind).toBe('deny')
      expect((first as { reason: string }).reason).toContain('demo-salary-trend')
      expect((first as { reason: string }).reason).toContain('skill({ name: "demo-salary-trend" })')

      // Budget is one per turn: the retry must reach the tool.
      const second = await preExecute(ctx, exec)
      expect(second.kind).toBe('allow')
    } finally {
      await cleanup(ctx)
    }
  })

  it('allows the call once the skill has been loaded through the skill tool', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent, { autoLoad: 'off' })
    try {
      await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况')])
      const exec = execution('mcp__hr-data__report_reimburse_deadbeef', agent)
      await toolResult(ctx, execution('skill', agent, { name: 'demo-salary-trend' }), okResult())
      expect((await preExecute(ctx, exec)).kind).toBe('allow')
    } finally {
      await cleanup(ctx)
    }
  })

  it('resets the denial budget on a new user turn', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent, { autoLoad: 'off' })
    try {
      const exec = execution('mcp__hr-data__report_reimburse_deadbeef', agent)
      await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况')])
      expect((await preExecute(ctx, exec)).kind).toBe('deny')
      expect((await preExecute(ctx, exec)).kind).toBe('allow')

      await preStep(ctx, agent, [userMessage('m2', '再按薪酬趋势看一下')])
      expect((await preExecute(ctx, exec)).kind).toBe('deny')
    } finally {
      await cleanup(ctx)
    }
  })

  it('never denies non-MCP tools, unmatched requests, or with enforce off', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent, { autoLoad: 'off' })
    try {
      await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况')])
      expect((await preExecute(ctx, execution('read', agent))).kind).toBe('allow')
      expect((await preExecute(ctx, execution('mcp__other__thing_deadbeef', agent))).kind).toBe('deny')
    } finally {
      await cleanup(ctx)
    }

    const agent2 = fakeAgent('agent-off')
    const ctxOff = await harness(agent2, { autoLoad: 'off', enforce: 'off' })
    try {
      await preStep(ctxOff, agent2, [userMessage('m1', '今年的薪酬分析情况')])
      expect((await preExecute(ctxOff, execution('mcp__hr-data__report_reimburse_deadbeef', agent2))).kind).toBe('allow')
    } finally {
      await cleanup(ctxOff)
    }
  })

  it('require mode also maps a tool name to its skill', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent, { autoLoad: 'off', enforce: 'require', maxDenials: 3 })
    try {
      // No request match: the tool-name token (`salary` / `trend`) finds the skill.
      await preStep(ctx, agent, [userMessage('m1', '帮我看个数据')])
      const decision = await preExecute(ctx, execution('mcp__hr-data__salary_trend_board_deadbeef', agent))
      expect(decision.kind).toBe('deny')
      expect((decision as { reason: string }).reason).toContain('demo-salary-trend')
    } finally {
      await cleanup(ctx)
    }
  })

  it('does nothing when no skills are installed', async () => {
    const agent = fakeAgent()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(FakeTools)
    await ctx.plugin(FakeSkills)
    await ctx.plugin(SkillRouting, { autoLoad: 'off' })
    try {
      await ctx.serial('agent/created', { agent, source: 'startup' })
      const decision = await preStep(ctx, agent, [userMessage('m1', '今年的薪酬分析情况')])
      expect(decision.kind === 'enter' && decision.messages).toHaveLength(1)
      expect((await preExecute(ctx, execution('mcp__hr-data__report_reimburse_deadbeef', agent))).kind).toBe('allow')
    } finally {
      await cleanup(ctx)
    }
  })
})