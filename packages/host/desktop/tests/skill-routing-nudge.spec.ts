/**
 * MCP error nudge.
 *
 * The field failure this pins: `policy.read` answered "暂不支持抽取 .png 格式的
 * 正文", and the model repeated that capability boundary as the answer. The plug-in
 * appends one corrective note to failing `mcp__*` results only — successful calls,
 * non-MCP tools, and disabled configurations stay untouched.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import * as SkillRouting from '../src/skill-routing.ts'

/** Minimal `ctx.tools` stand-in; the loader is always visible here. */
class FakeTools extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /** @returns a truthy definition for `skill`. */
  get(name: string): { readonly name: string } | undefined {
    return name === 'skill' ? { name } : undefined
  }
}

/** Minimal `ctx.skills` stand-in returning a fixed catalog. */
class FakeSkills extends Service {
  skills: SkillSummary[] = []

  constructor(ctx: Context) {
    super(ctx, 'skills')
  }

  /** @returns the fixture summaries. */
  async list(): Promise<SkillSummary[]> {
    return this.skills
  }

  /** @returns the fixture summaries; completeness stays true here. */
  async snapshot(): Promise<{ skills: SkillSummary[], complete: boolean }> {
    return { skills: this.skills, complete: true }
  }
}

const skills: SkillSummary[] = [
  {
    name: 'demo-policy-system',
    description: '制度条文的检索、读取与本地提取。',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'filesystem',
  },
  {
    name: 'demo-reimbursement-board',
    description: '报销趋势与排行。',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'filesystem',
  },
  {
    name: 'demo-salary-trend',
    description: '薪酬趋势看板。',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'filesystem',
  },
]

/** Fake agent identity; only the id and session cwd are read. */
function fakeAgent(): Agent {
  return { id: 'demo-agent', session: { header: { cwd: '/tmp/demo' } } } as unknown as Agent
}

/** Build the composition and prime one agent's skill table. */
async function harness(agent: Agent, config: Record<string, unknown> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(FakeTools)
  await ctx.plugin(FakeSkills)
  await ctx.plugin(SkillRouting, config)
  const registry = ctx.get('skills') as unknown as FakeSkills
  registry.skills = skills
  await ctx.serial('agent/created', { agent, source: 'startup' })
  return ctx
}

/** One fake tool execution; only `name` and `agent` are read by the plug-in. */
function execution(name: string, agent: Agent): ToolExecution {
  return {
    name,
    agent,
    callId: 'call-1',
    arguments: {},
    signal: new AbortController().signal,
  } as unknown as ToolExecution
}

/** One fake tool result. */
function failedResult(isError = true): ToolExecutionResult {
  return {
    content: [{ type: 'text', text: '执行失败：暂不支持抽取 .png 格式的正文（支持 PDF/docx/txt/md）' }],
    isError,
  } as unknown as ToolExecutionResult
}

/** Default post-execute decision: accept the registry's projection. */
function accept(): Promise<PostToolDecision> {
  return Promise.resolve({ kind: 'accept' })
}

/** Dispatch the real waterfall and return its decision. */
async function runPostExecute(
  ctx: Context,
  exec: ToolExecution,
  result: ToolExecutionResult,
): Promise<PostToolDecision> {
  return await ctx.waterfall('tools/post-execute', exec, result, accept)
}

/** Concatenated text of an accepted content projection. */
function textOf(decision: PostToolDecision): string {
  if (decision.kind !== 'accept') return ''
  return (decision.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
}

describe('MCP error nudge', () => {
  it('appends one corrective note and names the likely skill', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent)
    try {
      const decision = await runPostExecute(ctx, execution('mcp__demo__policy_read', agent), failedResult())
      const text = textOf(decision)
      expect(text).toContain('执行失败')
      expect(text).toContain('[skill-routing]')
      expect(text).toContain('不是任务结论')
      expect(text).toContain('demo-policy-system')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('is idempotent when the same correction is already present', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent)
    try {
      const first = await runPostExecute(ctx, execution('mcp__demo__policy_read', agent), failedResult())
      const alreadyCorrected = {
        kind: 'accept' as const,
        content: first.kind === 'accept' ? first.content : [],
      }
      const decision = await ctx.waterfall(
        'tools/post-execute',
        execution('mcp__demo__policy_read', agent),
        failedResult(),
        () => Promise.resolve(alreadyCorrected as PostToolDecision),
      )
      expect(textOf(decision).match(/\[skill-routing\]/gu)).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves successful results and non-MCP tools untouched', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent)
    try {
      expect(textOf(await runPostExecute(ctx, execution('mcp__demo__policy_read', agent), failedResult(false)))).toBe('')
      expect(textOf(await runPostExecute(ctx, execution('bash', agent), failedResult()))).toBe('')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves everything untouched when the nudge is disabled', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent, { toolErrorNudge: false })
    try {
      expect(textOf(await runPostExecute(ctx, execution('mcp__demo__policy_read', agent), failedResult()))).toBe('')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not name a candidate when the names do not line up', async () => {
    const agent = fakeAgent()
    const ctx = await harness(agent)
    try {
      const decision = await runPostExecute(ctx, execution('mcp__demo__me_compensation', agent), failedResult())
      const text = textOf(decision)
      expect(text).toContain('[skill-routing]')
      expect(text).not.toContain('可能相关')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
