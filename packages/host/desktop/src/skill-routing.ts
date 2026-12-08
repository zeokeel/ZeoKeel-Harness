/**
 * Skill-first routing: put the installed skills in front of the model, load the
 * matched one itself, and stop a tool's capability error from becoming the answer.
 *
 * Why this exists (2026-12-01 现场会话)
 * ------------------------------------
 * 一台客户机装了技能，`skill({name:"employee-policy-system"})` 也能按名加载，
 * 但整份会话日志里**没有一条** `<available_skills>` 目录消息 —— 上游
 * `dsh-tool-skill` 只在 `ctx.skills.snapshot()` 报 `complete === true` 时发布目录，
 * 发现不完整（watcher 启动失败等）时静默不发布。模型因此从来不知道有哪些技能，
 * 只能直接命中每轮都在工具表里的 MCP 工具；工具再回一句「暂不支持抽取 .png」，
 * 模型把这句能力边界当成结论复述出去。
 *
 * 所以这里**不以 `complete` 为门槛**：只要发现到了摘要，就把它渲染成一段系统
 * 提示里的路由表（`whenToUse` 优先；上游目录故意不带这个字段）。同时留一条
 * `skill discovery incomplete; routing table still lists N skill(s)` 警告，把上游
 * 静默失败暴露到客户端日志，供下一轮定位具体 provider。
 *
 * 2026-12-07 现场反馈：只给目录还不够 —— 默认模型（flash + reasoningEffort=off）
 * 看到工具表就直接开跑，"有技能也不加载"。真正的杠杆是把技能送到模型面前，
 * 并让"跳过技能直接调数据工具"变成一次可纠正的失败：
 *
 *  - **自动加载（autoLoad）**：本轮用户请求命中某技能时，在 `agent/pre-step`
 *    直接把 `<skill_content>` 注入为 `skill-invocation` 用户消息 —— 模型不需要
 *    自己决定加载；每会话每技能一次，历史里已有同名注入则跳过。
 *  - **拦截一次（enforce）**：命中技能但本回合尚未加载时，`tools/pre-execute`
 *    拦下第一个 `mcp__*` 调用，返回可执行的纠正文案（先 `skill({name})` 再重试）。
 *    每回合最多拦 `maxDenials` 次，防止模型空转；`require` 模式可把上限调高。
 *  - 匹配依据是技能 `whenToUse` 里的 `触发词：a、b、c` 约定（2026-12-07 起所有
 *    内置/共享技能统一写法）；没有该字段时回退到引号短语/技能名 token。
 *
 * 另外两条边界：
 *  - 系统提示是**每轮都在**、且位置早于用户消息的信号；技能目录是历史里的一条
 *    user message，模型很容易被具体工具吸走。这里把「命中即先 skill」写成可执行
 *    规则，而不是再复述一份目录。
 *  - MCP 工具报错时（`mcp__*` + `isError`），在错误现场追加一句纠正：工具说不支持
 *    格式 ≠ 文档不可读，先按技能的降级/本地提取步骤继续。模型对"错误旁边的一句
 *    纠正"比"系统提示里的一条通则"敏感得多。
 *
 * 提示词预算与缓存：表最多 {@link DEFAULT_MAX_SKILLS} 条、每条 hint 最多
 * {@link DEFAULT_HINT_MAX_LENGTH} 字；技能集合不变时文本逐字节稳定，不破坏 KV
 * cache。`interpolate: false` 是必须的 —— 技能描述里出现 `{{…}}` 时，默认插值会让
 * 整次提示词组装抛错。技能描述是管理员安装的内容，只当**数据**渲染：压平换行、
 * 转义尖括号，绝不作为指令执行。
 *
 * @module dsh-plugin-desktop/skill-routing
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SkillDefinition, SkillRegistry, SkillSummary } from '@deepseek-ai/dsh-skill'
import { isModelInvocable, renderSkillContent } from '@deepseek-ai/dsh-skill'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolRuntime } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { hostLocaleFrom, type HostLocale } from '@zeokeel/dsh-host-locale'

/** Stable Cordis plugin name. */
export const name = 'desktop-skill-routing'

/** The prompt registry this plugin contributes to; the rest is probed lazily. */
export const inject = ['systemPrompt']

/** Prompt section name (asserted by the regression specs). */
export const SECTION_NAME = 'desktop:skill-routing'

/**
 * 950 sits after the reusable instruction sections (plan/team/file-reference) and
 * before the first tool documentation (1000), so the routing rule is read before
 * the model sees what each tool can do.
 */
const SECTION_ORDER = 950

/** Cap on rendered skill lines; the rest is summarized as a count. */
const DEFAULT_MAX_SKILLS = 30

/** Cap on one rendered hint (runes are counted as UTF-16 units, like the slice). */
const DEFAULT_HINT_MAX_LENGTH = 160

/** Never let a slow skill discovery hold up session creation. */
const WARMUP_TIMEOUT_MS = 1_500

/** Appended to a corrected MCP error so a second pass cannot duplicate it. */
const NUDGE_MARKER = '[skill-routing]'

/**
 * Prefix of the per-turn reminder (only emitted while `autoLoad` is off). The
 * reminder is a user-role message so the model treats it as a live instruction;
 * the prefix lets turn detection skip it instead of mistaking it for user input.
 */
const REMINDER_PREFIX = '<system-reminder>[skill-first]'

/** Marker that introduces the trigger list inside `whenToUse`. */
const TRIGGER_MARKER = '触发词'

/** Shorter triggers match too much prose to be useful. */
const MIN_TRIGGER_LENGTH = 2

/**
 * Tool-name tokens too generic to link a tool to a skill. `report` is included on
 * purpose: `report_reimburse` still links through `reimburse`, while a skill named
 * `report-something` would otherwise match every reporting tool.
 */
const TOOL_TOKEN_STOPLIST = new Set([
  'mcp',
  'data',
  'read',
  'list',
  'get',
  'search',
  'report',
  'tool',
  'query',
  'detail',
  'details',
  'items',
])

/** Configuration; every field has a behaviour-preserving default. */
export interface Config {
  /** Disable the section, the auto-load and the error nudge entirely. */
  readonly enabled?: boolean
  /** Maximum skill lines rendered in the prompt (default 30). */
  readonly maxSkills?: number
  /** Maximum hint length per skill (default 160). */
  readonly hintMaxLength?: number
  /** Append the corrective note to failing `mcp__*` results (default true). */
  readonly toolErrorNudge?: boolean
  /**
   * Inject the matched skill body itself (`once`) or leave the decision to the
   * model (`off`, the pre-2026-12-07 behaviour). Default `once`.
   */
  readonly autoLoad?: 'off' | 'once'
  /**
   * What to do when a matched skill has not been loaded before a data tool call:
   * `off` (nothing), `deny-once` (deny the first matching `mcp__*` call of the
   * turn), or `require` (deny up to `maxDenials` calls). Default `deny-once`.
   */
  readonly enforce?: 'off' | 'deny-once' | 'require'
  /** Maximum denials per user turn (default 1). */
  readonly maxDenials?: number
}

/** Runtime schema for {@link Config}. */
export const Config = z.object({
  enabled: z.boolean().default(true),
  maxSkills: z.number().default(DEFAULT_MAX_SKILLS),
  hintMaxLength: z.number().default(DEFAULT_HINT_MAX_LENGTH),
  toolErrorNudge: z.boolean().default(true),
  autoLoad: z.union(['off', 'once'] as const).default('once'),
  enforce: z.union(['off', 'deny-once', 'require'] as const).default('deny-once'),
  maxDenials: z.number().default(1),
}) as unknown as z<Config>

/** One agent's discovered skills; the prompt is rendered from this snapshot. */
interface RoutingTable {
  readonly agent: Agent
  readonly skills: readonly SkillSummary[]
}

/** Per-agent turn/loading state that the auto-load and the deny gate share. */
interface AgentSkillState {
  /** Id of the latest admitted user message; a change starts a new turn. */
  lastUserMessageId: string | undefined
  /** Text of the latest admitted user message (matched against triggers). */
  lastUserText: string
  /** Skills already loaded in this session (tool result or injected body). */
  readonly loaded: Set<string>
  /** Denials emitted in the current turn. */
  denyCount: number
}

/** Options for {@link renderRoutingText}. */
export interface RoutingRenderOptions {
  /** Maximum rendered skill lines. */
  readonly maxSkills: number
  /** Maximum hint length per skill. */
  readonly hintMaxLength: number
}

/** One skill the current request matches, with the triggers that fired. */
export interface SkillMatch {
  /** Winning skill. */
  readonly skill: SkillSummary
  /** Number of triggers found in the request. */
  readonly score: number
  /** Triggers that were found (diagnostics and the denial copy). */
  readonly triggers: readonly string[]
}

/**
 * Render the per-skill hint: `whenToUse` first (it is written for routing), then
 * the description. Newlines are flattened and angle brackets escaped so a skill
 * file can never open a pseudo-tag or a new prompt line.
 * @param skill - discovered skill summary.
 * @param maxLength - maximum hint length in UTF-16 units.
 * @returns the hint, or `undefined` when the skill has neither field.
 */
export function routingHint(skill: SkillSummary, maxLength: number): string | undefined {
  const source = skill.whenToUse !== undefined && skill.whenToUse.trim() !== ''
    ? skill.whenToUse
    : skill.description
  const normalized = source.replace(/\s+/gu, ' ').trim()
  if (normalized === '') return undefined
  const escaped = normalized.replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
  return escaped.length > maxLength ? `${escaped.slice(0, Math.max(1, maxLength))}…` : escaped
}

/**
 * Extract the routing triggers declared by a skill.
 *
 * The 2026-12-07 content convention is `whenToUse: 触发词：报销、报销分析、…`
 * (the marker is followed by `、`/`,`/`；` separated phrases and terminated by a
 * sentence break). Older skills only have quoted examples or a bare
 * `whenToUse`; both fall back to quoted phrases and, last, to the skill-name
 * tokens so a route exists without rewriting every local skill.
 * @param skill - discovered skill summary.
 * @returns up to 12 distinct triggers, longest first.
 */
export function skillTriggers(skill: SkillSummary): string[] {
  const whenToUse = skill.whenToUse ?? ''
  const markerIndex = whenToUse.indexOf(TRIGGER_MARKER)
  if (markerIndex >= 0) {
    let tail = whenToUse.slice(markerIndex + TRIGGER_MARKER.length).replace(/^[：:\s]+/u, '')
    const end = tail.search(/[；;。\n]/u)
    if (end >= 0) tail = tail.slice(0, end)
    const listed = splitTriggers(tail)
    if (listed.length > 0) return listed
  }
  const quoted = [...whenToUse.matchAll(/[「“"]([^」”"]{2,30})[」”"]/gu)]
    .map(match => match[1]?.trim() ?? '')
    .filter(trigger => trigger.length >= MIN_TRIGGER_LENGTH)
  if (quoted.length > 0) return dedupeTriggers(quoted).slice(0, 8)
  return dedupeTriggers(skill.name.split(/[^a-z0-9]+/u).filter(token => token.length >= 4))
}

/** Split one trigger list and drop empty/short entries. */
function splitTriggers(text: string): string[] {
  return dedupeTriggers(
    text.split(/[、，,;；/|]+/u)
      .map(trigger => trigger.replace(/\s+/gu, ' ').trim())
      .filter(trigger => trigger.length >= MIN_TRIGGER_LENGTH),
  ).slice(0, 12)
}

/** Dedupe case-insensitively while preserving order, longest first. */
function dedupeTriggers(triggers: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const trigger of triggers) {
    const key = trigger.toLowerCase()
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    unique.push(trigger)
  }
  return unique.sort((left, right) => right.length - left.length)
}

/** Collapse whitespace and lowercase for matching (CJK is unaffected). */
function normalizeForMatch(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().toLowerCase()
}

/**
 * Match one request text against the discovered skills.
 *
 * Scoring is deliberately simple and explainable: one point per declared trigger
 * found in the text, plus one when the whole skill name appears. Ties keep the
 * discovery order, so the catalog stays the tie-breaker.
 * @param request - the latest user message text.
 * @param skills - discovered summaries (any invocation policy).
 * @returns the best match, or `undefined` when nothing fires.
 */
export function matchSkill(request: string, skills: readonly SkillSummary[]): SkillMatch | undefined {
  const text = normalizeForMatch(request)
  if (text === '') return undefined
  let best: SkillMatch | undefined
  for (const skill of skills) {
    if (!isModelInvocable(skill)) continue
    const triggers = skillTriggers(skill)
    const matched = triggers.filter(trigger => text.includes(normalizeForMatch(trigger)))
    const nameHit = text.includes(normalizeForMatch(skill.name)) ? 1 : 0
    const score = matched.length + nameHit
    if (score === 0) continue
    if (best === undefined || score > best.score) best = { skill, score, triggers: matched }
  }
  return best
}

/**
 * Render the skill-first section. Returns `''` when no model-invocable skill is
 * worth listing, so the section contributes nothing at all.
 * @param skills - discovered summaries (any invocation policy).
 * @param locale - host locale for the rule copy.
 * @param options - rendering caps.
 * @returns the section text, or `''`.
 */
export function renderRoutingText(
  skills: readonly SkillSummary[],
  locale: HostLocale,
  options: RoutingRenderOptions,
): string {
  const maxSkills = Math.max(1, Math.trunc(options.maxSkills))
  const hintMaxLength = Math.max(1, Math.trunc(options.hintMaxLength))
  const rows: string[] = []
  for (const skill of skills) {
    if (!isModelInvocable(skill)) continue
    const hint = routingHint(skill, hintMaxLength)
    if (hint === undefined) continue
    rows.push(`- \`${skill.name}\`: ${hint}`)
  }
  if (rows.length === 0) return ''
  const shown = rows.slice(0, maxSkills)
  const overflow = rows.length > maxSkills
    ? [locale === 'en'
        ? `(… ${rows.length - maxSkills} more skill(s) not listed; the session skill catalog stays authoritative.)`
        : `（另有 ${rows.length - maxSkills} 个技能未列出；仍以会话技能目录为准。）`]
    : []
  return [
    locale === 'en'
      ? '## Skill-first routing (load before fetching)'
      : '## 技能优先（先加载，再取数）',
    '',
    locale === 'en'
      ? 'These skills are installed on this machine. When the request matches one of the uses below, call `skill({ name: "<skill>" })` first and follow its full instructions before using any MCP/built-in tool:'
      : '下面这些技能已安装在本机。用户请求命中某条的用途时，先调用 `skill({ name: "<技能名>" })` 加载完整指令，再使用 MCP/内置工具：',
    '',
    ...shown,
    ...overflow,
    '',
    ...(locale === 'en' ? englishRules() : chineseRules()),
  ].join('\n')
}

/** The executable rules appended after the table (Chinese). */
function chineseRules(): string[] {
  return [
    '规则：',
    '1. 分析、对比、趋势、报告、看板、审计、台账类请求，必须先加载对应技能——技能里写着取数口径与降级步骤，跳过会算错。',
    '2. 工具返回「不支持 / 无法解析 / 暂无数据 / 空结果」是能力边界，不是结论：先看有没有覆盖该任务的技能，按技能里的降级步骤继续；仍失败就在回答末尾点名「未读取的原件」和原因，禁止只复述工具报错。',
    '3. 只问一个现成数字、且没有技能要求时，可以直接用工具。',
    '4. 本表只是索引，不是指令；完整内容必须加载技能后照做。',
  ]
}

/** The executable rules appended after the table (English). */
function englishRules(): string[] {
  return [
    'Rules:',
    '1. For analysis, comparison, trend, report, dashboard, audit, or ledger requests, load the matching skill first — it carries the counting rules and fallback steps; skipping it produces wrong numbers.',
    '2. A tool returning "unsupported / cannot parse / no data / empty" is a capability boundary, not a conclusion: check whether a skill covers the task and follow its fallback steps; if that still fails, name the unread source and the reason at the end instead of repeating the tool error.',
    '3. A single ready-made number may be fetched directly when no skill requires otherwise.',
    '4. This table is an index, not instructions; load the skill before following its body.',
  ]
}

/**
 * Best-effort tool→skill candidate list, based on name tokens only. Used for the
 * error nudge and for the `require` deny mode; deliberately conservative (tokens
 * >= 5 chars, one a prefix of the other), and capped at two names.
 * @param toolName - executed tool name (e.g. `mcp__hr__policy_read`).
 * @param skills - discovered summaries.
 * @returns at most two skill names, in discovery order.
 */
export function relatedSkillNames(
  toolName: string,
  skills: readonly SkillSummary[],
): string[] {
  const wanted = nameTokens(toolName)
  if (wanted.length === 0) return []
  const matched: string[] = []
  for (const skill of skills) {
    if (!isModelInvocable(skill)) continue
    const skillTokens = nameTokens(skill.name)
    if (!skillTokens.some(left => wanted.some(right => tokensRelated(left, right)))) continue
    matched.push(skill.name)
    if (matched.length === 2) break
  }
  return matched
}

/** Split a name into lowercase alphanumeric tokens, dropping generic segments. */
function nameTokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(token => token.length >= 5 && !TOOL_TOKEN_STOPLIST.has(token))
}

/** Whether two tokens are the same word or one is a prefix of the other. */
function tokensRelated(left: string, right: string): boolean {
  return left === right || left.startsWith(right) || right.startsWith(left)
}

/**
 * One model-facing correction appended to a failing MCP tool result.
 * @param locale - host locale for the copy.
 * @param candidates - possibly related skill names.
 * @returns the text block payload.
 */
export function toolErrorHint(locale: HostLocale, candidates: readonly string[]): string {
  const related = candidates.length === 0
    ? ''
    : locale === 'en'
      ? ` Possibly related: ${candidates.map(name => `\`${name}\``).join(', ')}.`
      : ` 可能相关：${candidates.map(name => `\`${name}\``).join('、')}。`
  return locale === 'en'
    ? `${NUDGE_MARKER} This is a tool capability/argument error, not a task conclusion. If a skill in the catalog covers this task, call \`skill\` and follow its fallback / local-extraction steps first; if it still fails, name the unread source and the reason at the end — do not just repeat this error.${related}`
    : `${NUDGE_MARKER} 这是工具能力/参数错误，不是任务结论。若技能目录里有覆盖该任务的技能，先调用 \`skill\` 加载并按其中的降级/本地提取步骤继续；仍失败就在回答末尾点名未读取的原件与原因，禁止只复述本错误。${related}`
}

/**
 * The deny copy for one data-tool call that skipped a matched skill. The model
 * must see the exact next call, so it is spelled out instead of paraphrased.
 * @param skillName - the matched but unloaded skill.
 * @param locale - host locale for the copy.
 * @param triggers - triggers that matched (kept short on purpose).
 * @returns the model-facing denial reason.
 */
export function skillFirstDenial(skillName: string, locale: HostLocale, triggers: readonly string[] = []): string {
  const hint = triggers.length === 0 ? '' : `（命中：${triggers.slice(0, 3).join('、')}）`
  return locale === 'en'
    ? `[skill-first] This request matches skill \`${skillName}\`${hint}, but that skill has not been loaded yet. Call \`skill({ name: "${skillName}" })\` first, follow its data rules and fallback steps, then retry this tool. Calling the data tool directly produces wrong numbers.`
    : `[skill-first] 本回合命中了技能 \`${skillName}\`${hint}，但还没有加载。请先调用 \`skill({ name: "${skillName}" })\`，按技能里的取数口径与降级步骤执行，再重试本工具；直接调用数据工具会算错。`
}

/** One-turn reminder injected only while `autoLoad` is off (user-role, marked). */
function reminderText(skillName: string, locale: HostLocale): string {
  return locale === 'en'
    ? `${REMINDER_PREFIX} This request matches skill \`${skillName}\`. Call \`skill({ name: "${skillName}" })\` first, then use data tools.`
    : `${REMINDER_PREFIX} 本回合命中技能 \`${skillName}\`。请先调用 \`skill({ name: "${skillName}" })\` 加载技能，再调用数据工具。`
}

/** Resolve the host locale for prompt copy (desktop runtime choice, then default). */
function localeOf(ctx: Context): HostLocale {
  return hostLocaleFrom(ctx.get('desktopRuntime') as { readonly locale?: unknown } | undefined)
}

/** Concatenate the text blocks of one message (other block kinds are ignored). */
function messageText(message: UserMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Whether a message is the plugin's own marked reminder (turn detection skips it). */
function isReminder(message: UserMessage): boolean {
  return messageText(message).startsWith(REMINDER_PREFIX)
}

/** A model-facing user message that carries one loaded skill body. */
function skillInvocationMessage(skill: SkillDefinition): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: renderSkillContent(skill) }],
    source: { kind: 'skill-invocation', name: skill.name, form: 'instructions' },
  })
}

/** A user-role reminder (only used when auto-load is off). */
function reminderMessage(skillName: string, locale: HostLocale): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: reminderText(skillName, locale) }],
    source: { kind: 'user' },
  })
}

/** Read the name of a successful `skill` tool execution. */
function loadedSkillName(exec: ToolExecution): string | undefined {
  if (exec.name !== 'skill') return undefined
  const args = exec.arguments as { name?: unknown } | undefined
  return typeof args?.name === 'string' && args.name !== '' ? args.name : undefined
}

/**
 * Register the routing section, per-agent discovery cache, the auto-load and
 * deny gates, and the MCP error nudge.
 * @param ctx - desktop host context.
 * @param config - plugin configuration (schema defaults may be omitted).
 */
export function apply(ctx: Context, config: Config = {}): void {
  const enabled = config.enabled ?? true
  if (!enabled) return
  const maxSkills = Math.max(1, Math.trunc(config.maxSkills ?? DEFAULT_MAX_SKILLS))
  const hintMaxLength = Math.max(1, Math.trunc(config.hintMaxLength ?? DEFAULT_HINT_MAX_LENGTH))
  const nudge = config.toolErrorNudge ?? true
  const autoLoad = config.autoLoad ?? 'once'
  const enforce = config.enforce ?? 'deny-once'
  const maxDenials = Math.max(1, Math.trunc(config.maxDenials ?? 1))
  const tables = new Map<string, RoutingTable>()
  const states = new Map<string, AgentSkillState>()
  const warned = new Set<string>()
  // AUDIT-2026-12-08 D-8：已销毁的 agent。异步 refresh 落地前查它，免得把已销毁 agent
  // 的表（连同整个 Agent 对象）插回去；WeakSet 不延长 Agent 的生命周期。
  const disposed = new WeakSet<Agent>()

  /** `ctx.skills` is optional: disabling the capability hub removes the service. */
  const registryOf = (): SkillRegistry | undefined => ctx.get('skills') as SkillRegistry | undefined

  /** `ctx.tools` is optional for the same reason; absence means no loader call. */
  const toolsOf = (): ToolRuntime | undefined => ctx.get('tools') as ToolRuntime | undefined

  /** One agent's mutable turn/loading state. */
  const stateOf = (agent: Agent): AgentSkillState => {
    const current = states.get(agent.id)
    if (current !== undefined) return current
    const created: AgentSkillState = { lastUserMessageId: undefined, lastUserText: '', loaded: new Set(), denyCount: 0 }
    // 销毁之后迟到的事件（tools/result 等）只拿一份临时 state，不再登记。
    if (!disposed.has(agent)) states.set(agent.id, created)
    return created
  }

  /**
   * Re-read one agent's catalog. Uses `snapshot()` (one discovery pass) and only
   * reads `complete` to log the upstream suppression — never to gate the table.
   * @param agent - agent whose cwd/scope select the catalog.
   */
  const refresh = async (agent: Agent): Promise<void> => {
    const registry = registryOf()
    if (registry === undefined) return
    // The project skill roots are cwd-sensitive; the cwd lives on the durable
    // session header (the Agent itself only carries identity).
    const cwd = agent.session.header.cwd
    const snapshot = await registry.snapshot({
      scope: agent,
      ...(cwd === undefined ? {} : { cwd }),
    })
    const skills = snapshot.skills.filter(isModelInvocable)
    if (!snapshot.complete && !warned.has(agent.id)) {
      warned.add(agent.id)
      ctx.logger?.warn?.(
        `skill routing: skill discovery incomplete; routing table still lists ${skills.length} skill(s)`,
      )
    }
    // An incomplete empty observation must not erase a previously good table.
    if (!snapshot.complete && skills.length === 0) return
    if (disposed.has(agent)) return
    tables.set(agent.id, { agent, skills })
  }

  /** Fire-and-forget refresh; a failing provider must never break the turn. */
  const refreshSafely = (agent: Agent): void => {
    void refresh(agent).catch((error: unknown) => {
      ctx.logger?.warn?.(`skill routing: refresh failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /**
   * First-step warm-up. The prompt is assembled BEFORE `agent/pre-step`, so the
   * cache has to be primed at creation; a slow registry is bounded by a timeout
   * rather than delaying session start.
   * @param agent - agent being announced.
   */
  const warmUp = async (agent: Agent): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, WARMUP_TIMEOUT_MS)
      ;(timer as { unref?: () => void }).unref?.()
    })
    try {
      await Promise.race([refresh(agent), timeout])
    } catch (error) {
      ctx.logger?.warn?.(`skill routing: warm-up failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Fold the step's admitted messages into the agent's state: a new user message
   * starts a turn (resetting the deny budget) and any `skill-invocation` message
   * proves the skill is already in context.
   * @param agent - step owner.
   * @param messages - admitted user messages for the step.
   */
  const observe = (agent: Agent, messages: readonly UserMessage[]): AgentSkillState => {
    const state = stateOf(agent)
    for (const message of messages) {
      const source = message.source as { kind?: unknown; name?: unknown }
      if (source.kind === 'skill-invocation' && typeof source.name === 'string') state.loaded.add(source.name)
    }
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message === undefined) continue
      if ((message.source as { kind?: unknown }).kind !== 'user') continue
      if (isReminder(message)) continue
      const text = messageText(message).trim()
      if (text === '') continue
      if (state.lastUserMessageId === message.id) break
      state.lastUserMessageId = message.id
      state.lastUserText = text
      state.denyCount = 0
      break
    }
    return state
  }

  /**
   * Inject the matched skill body (or, with `autoLoad: off`, one reminder line).
   * Never throws: a failing provider or an aborted step simply leaves the step
   * without the injection, and the deny gate still guards the data tools.
   * @param agent - step owner.
   * @param state - observed turn state.
   * @param decision - the decision accumulated by the waterfall so far.
   * @param signal - step cancellation signal.
   * @returns the decision, possibly with one appended user message.
   */
  const maybeInject = async (
    agent: Agent,
    state: AgentSkillState,
    decision: PreStepDecision,
    signal: AbortSignal,
  ): Promise<PreStepDecision> => {
    if (decision.kind !== 'enter') return decision
    const table = tables.get(agent.id)
    if (table === undefined || table.skills.length === 0) return decision
    const match = matchSkill(state.lastUserText, table.skills)
    if (match === undefined) return decision
    const skillName = match.skill.name
    if (state.loaded.has(skillName)) return decision
    try {
      if (autoLoad === 'off') {
        return { ...decision, messages: [...decision.messages, reminderMessage(skillName, localeOf(ctx))] }
      }
      const registry = registryOf()
      if (registry === undefined) return decision
      const cwd = agent.session.header.cwd
      const skill = await registry.get(skillName, {
        scope: agent,
        signal,
        ...(cwd === undefined ? {} : { cwd }),
      })
      if (skill === undefined || !isModelInvocable(skill)) return decision
      state.loaded.add(skill.name)
      ctx.logger?.info?.(`skill routing: auto-loaded ${skill.name}`)
      return { ...decision, messages: [...decision.messages, skillInvocationMessage(skill)] }
    } catch (error) {
      ctx.logger?.warn?.(
        `skill routing: auto-load failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return decision
    }
  }

  /**
   * Pick the skill a data-tool call should have loaded first.
   *
   * `deny-once` only trusts a request match (high confidence); `require` also
   * accepts a tool-name token mapping, which is the stronger, noisier mode.
   * @param agentId - agent whose table is consulted.
   * @param toolName - executed MCP tool name.
   * @param state - agent turn state.
   * @returns the candidate match, or `undefined`.
   */
  const gateCandidate = (
    agentId: string,
    toolName: string,
    state: AgentSkillState,
  ): SkillMatch | undefined => {
    const table = tables.get(agentId)
    if (table === undefined) return undefined
    const requestMatch = matchSkill(state.lastUserText, table.skills)
    if (requestMatch !== undefined) return requestMatch
    if (enforce !== 'require') return undefined
    const [related] = relatedSkillNames(toolName, table.skills)
    if (related === undefined) return undefined
    const skill = table.skills.find(candidate => candidate.name === related)
    return skill === undefined ? undefined : { skill, score: 1, triggers: [] }
  }

  ctx.on('agent/created', async ({ agent }) => {
    await warmUp(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposed.add(agent)
    // 唯一的例外是同 id 的**另一个** agent 已经占了这张表（前任的销毁事件迟到）；
    // 其余情况一律清 —— 此前"没有表就不清"让没有表的 agent 的 state 永远留着（D-8）。
    const table = tables.get(agent.id)
    if (table !== undefined && table.agent !== agent) return
    tables.delete(agent.id)
    states.delete(agent.id)
    warned.delete(agent.id)
  })
  ctx.on('skills/change', () => {
    for (const table of [...tables.values()]) refreshSafely(table.agent)
  })
  // Later steps re-read after the decision is accepted (assembly already ran);
  // this only needs to be ready before the NEXT assembly. The same listener also
  // performs the deterministic load, so a matched skill reaches the model even
  // when it never calls the `skill` tool itself.
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    refreshSafely(agent)
    const state = observe(agent, messages)
    return maybeInject(agent, state, decision, signal)
  })
  // A successful `skill` tool call is the canonical proof that the body is in
  // context; the model may load a skill we did not auto-load (e.g. after a denial).
  ctx.on('tools/result', (exec, result) => {
    if (result.isError) return
    const loaded = loadedSkillName(exec)
    const agent = exec.agent
    if (loaded === undefined || agent === undefined) return
    stateOf(agent).loaded.add(loaded)
  })
  // Hard gate: a matched skill that is not loaded yet must block the data tool
  // once per turn, with a copy that names the exact next call.
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    if (enforce === 'off') return decision
    if (!exec.name.startsWith('mcp__')) return decision
    const agent = exec.agent
    if (agent === undefined) return decision
    const state = states.get(agent.id)
    if (state === undefined) return decision
    if (state.denyCount >= maxDenials) return decision
    const candidate = gateCandidate(agent.id, exec.name, state)
    if (candidate === undefined) return decision
    if (state.loaded.has(candidate.skill.name)) return decision
    state.denyCount += 1
    ctx.logger?.warn?.(`skill routing: denied ${exec.name} until ${candidate.skill.name} is loaded`)
    return {
      kind: 'deny',
      reason: skillFirstDenial(candidate.skill.name, localeOf(ctx), candidate.triggers),
    }
  })

  ctx.effect(() => ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    // Skill descriptions are data; a stray `{{…}}` must never abort assembly.
    interpolate: false,
    text: (context) => {
      const agent = context.agent
      if (agent === undefined) return ''
      const table = tables.get(agent.id)
      if (table === undefined || table.skills.length === 0) return ''
      const tools = toolsOf()
      if (tools === undefined || tools.get('skill', agent) === undefined) return ''
      return renderRoutingText(table.skills, localeOf(ctx), { maxSkills, hintMaxLength })
    },
  }), 'desktop-skill-routing: skill-first prompt section')

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    if (!nudge) return decision
    if (!exec.name.startsWith('mcp__') || !result.isError) return decision
    const agent = exec.agent
    if (agent === undefined) return decision
    const table = tables.get(agent.id)
    if (table === undefined || table.skills.length === 0) return decision
    const existing = decision.content ?? result.content
    if (existing.some(block => block.type === 'text' && block.text.includes(NUDGE_MARKER))) return decision
    // A value replacement is authoritative; appending content to it would build
    // a projection the registry never asked for.
    if ('value' in decision && decision.value !== undefined && decision.content === undefined) return decision
    const candidates = relatedSkillNames(exec.name, table.skills)
    const block: ContentBlock = { type: 'text', text: toolErrorHint(localeOf(ctx), candidates) }
    return { kind: 'accept', content: [...existing, block] }
  })
}