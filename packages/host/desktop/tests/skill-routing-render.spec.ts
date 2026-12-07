/**
 * Pure rendering for the skill-routing section.
 *
 * The prompt text is model-facing but built from admin-controlled skill files, so
 * the two properties that matter here are (a) `whenToUse` wins over the marketing
 * description and (b) a skill file can never inject structure (newlines, tags) or
 * blow the prompt budget.
 */
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import { describe, expect, it } from 'vitest'
import { relatedSkillNames, renderRoutingText, routingHint } from '../src/skill-routing.ts'

/** Minimal model-invocable skill fixture. */
function skill(overrides: Partial<SkillSummary> & Pick<SkillSummary, 'name'>): SkillSummary {
  return {
    description: '做某件事。',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'filesystem',
    ...overrides,
  }
}

const options = { maxSkills: 30, hintMaxLength: 160 }

describe('routingHint', () => {
  it('prefers whenToUse over the description', () => {
    const hint = routingHint(skill({
      name: 'demo-salary',
      description: '实现细节描述。',
      whenToUse: '用户问「今年的薪酬分析情况」时使用。',
    }), 160)
    expect(hint).toBe('用户问「今年的薪酬分析情况」时使用。')
  })

  it('falls back to the description and flattens newlines', () => {
    const hint = routingHint(skill({ name: 'demo-policy', description: '第一行\n第二行\t结尾' }), 160)
    expect(hint).toBe('第一行 第二行 结尾')
  })

  it('escapes angle brackets so a skill body cannot open a pseudo-tag', () => {
    const hint = routingHint(skill({ name: 'demo-xss', description: '<script>nope</script>' }), 160)
    expect(hint).not.toContain('<script>')
    expect(hint).toContain('&lt;script&gt;')
  })

  it('truncates to the configured budget', () => {
    const hint = routingHint(skill({ name: 'demo-long', description: 'a'.repeat(500) }), 10)
    expect(hint).toBe(`${'a'.repeat(10)}…`)
  })

  it('returns undefined when neither field carries text', () => {
    expect(routingHint(skill({ name: 'demo-empty', description: '   ' }), 160)).toBeUndefined()
  })
})

describe('renderRoutingText', () => {
  it('renders one line per model-invocable skill and drops the rest', () => {
    const text = renderRoutingText([
      skill({ name: 'demo-salary', whenToUse: '问薪酬趋势时使用。' }),
      skill({ name: 'demo-hidden', invocation: { modelInvocable: false, userInvocable: true } }),
    ], 'zh', options)
    expect(text).toContain('- `demo-salary`: 问薪酬趋势时使用。')
    expect(text).not.toContain('demo-hidden')
    expect(text).toContain('技能优先')
    expect(text).toContain('不是结论')
  })

  it('renders English copy on the en locale', () => {
    const text = renderRoutingText([skill({ name: 'demo-salary' })], 'en', options)
    expect(text).toContain('Skill-first routing')
    expect(text).toContain('not a conclusion')
    expect(text).not.toContain('技能优先')
  })

  it('caps the table and reports the hidden count', () => {
    const skills = Array.from({ length: 5 }, (_, index) => skill({ name: `demo-skill-${index}` }))
    const text = renderRoutingText(skills, 'zh', { maxSkills: 2, hintMaxLength: 160 })
    expect(text).toContain('- `demo-skill-0`:')
    expect(text).toContain('- `demo-skill-1`:')
    expect(text).not.toContain('- `demo-skill-2`:')
    expect(text).toContain('另有 3 个技能未列出')
  })

  it('contributes nothing for an empty or non-invocable catalog', () => {
    expect(renderRoutingText([], 'zh', options)).toBe('')
    expect(renderRoutingText([
      skill({ name: 'demo-hidden', invocation: { modelInvocable: false, userInvocable: true } }),
    ], 'zh', options)).toBe('')
  })
})

describe('relatedSkillNames', () => {
  const skills = [
    skill({ name: 'demo-policy-system' }),
    skill({ name: 'demo-reimbursement-board' }),
    skill({ name: 'demo-salary-trend' }),
  ]

  it('links policy.read to the policy skill through the name token', () => {
    expect(relatedSkillNames('mcp__demo__policy_read', skills)).toEqual(['demo-policy-system'])
  })

  it('links report_reimburse to the reimbursement skill (prefix match)', () => {
    expect(relatedSkillNames('mcp__demo__report_reimburse', skills)).toEqual(['demo-reimbursement-board'])
  })

  it('does not invent a candidate for an unrelated tool', () => {
    expect(relatedSkillNames('mcp__demo__me_compensation', skills)).toEqual([])
    expect(relatedSkillNames('bash', skills)).toEqual([])
  })

  it('ignores skills the model may not invoke', () => {
    const hidden = [skill({
      name: 'demo-policy-system',
      invocation: { modelInvocable: false, userInvocable: true },
    })]
    expect(relatedSkillNames('mcp__demo__policy_read', hidden)).toEqual([])
  })
})
