/**
 * 登录后技能自动分发（skill provisioning）—— 宿主侧**后台**插件。
 *
 * 员工登录/恢复会话之后，把服务端**已经按权限过滤**的技能清单与本地技能库对账：
 * 缺失的装上、版本不同的升级；同版本原样跳过。它解决的是"新员工登录后技能库是空
 * 的""管理员发布了新版本但没人点更新"这两类问题 —— 此前员工必须自己进能力中心
 * 逐个点安装/更新，而绝大多数人不会去点。
 *
 * ## 职责边界
 *
 * - 清单与归档都从**本机登录的同一台服务端**取（`Authorization: Bearer <token>`），
 *   市场/组织库两条清单由服务端按 grants 过滤（客户端不再判权限）；内置技能清单是
 *   平台全量（`includeBuiltin` 可关）。
 * - 安装**只走**能力中心自己的安装器（`installSkillArchive`）：校验和、归档条目安全、
 *   per-name 文件锁、provenance 标记全部复用同一条链路 —— 本模块不自己解包/写盘。
 * - `overwrite: false`：目标目录若是**本机自制内容**（或已本地修改、或换渠道），
 *   安装器抛 `LOCAL_CONTENT` 拒绝，本模块**跳过并记日志**，绝不静默整树替换。
 * - 逐技能 try/catch 隔离：一个技能失败不影响后面的技能；整个运行再包一层，任何异常
 *   都不外抛 —— 本插件**绝不**让登录/会话链路看到失败（它只是个后台补货工）。
 *
 * ## 为什么要节流 + 合并并发触发
 *
 * `zeokeel/session-changed` 会在登录、恢复、换账号、换服务端时都发一次；桌面重启后
 * `SessionService.restore()` 也可能在插件 `apply()` 之前就完成（`subscribeSessionChanges`
 * 已经处理了这个"先订阅、必要时补发一次"的顺序问题）。没有节流的话，同一次会话变化
 * 风暴会重复拉三次清单并对每个技能发 HEAD 级下载 —— 服务端与用户带宽都被自己打满。
 * 因此：**同进程**按 `(serverURL, username)` 记上次运行时间（6h，可通过 `throttleMs`
 * 覆盖），窗口内不再跑；同一作用域的并发触发合并到**同一个 in-flight promise**，
 * 不重复发起。状态只在内存里（不落盘）：重启一次重跑是可接受的，语义比"上次跑过"
 * 的持久标记简单得多。
 *
 * ## 配置
 *
 * - `enabled`（默认 true）：总开关。false 时连监听都不注册。
 * - `autoInstall`（默认 true）：自动安装/升级开关。false 时插件装配但**不出网**。
 * - `includeBuiltin`（默认 true）：是否把平台内置技能也纳入对账。
 * - `throttleMs`（默认 6h）：同一 `(serverURL, username)` 的最小运行间隔。
 *
 * 文案与日志只用公开、无客户名的表述；日志统一前缀 `skill provisioning:`。
 *
 * @module @zeokeel/dsh-capability-center/skill-provisioning
 */

import type { Context } from '@deepseek-ai/cordis'
import { assertServerURLAllowed, fetchJSON, gatewayFetch, normalizeServerURL } from '@zeokeel/dsh-gateway-client/auth'
import { hostLocaleFrom, type HostLocale } from '@zeokeel/dsh-host-locale'
import { subscribeSessionChanges } from '@zeokeel/dsh-host-locale/session-events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_ARCHIVE_BYTES } from './archive-util.ts'
import {
  ArchiveInstallRefusal,
  describeArchiveFailure,
  INSTALL_VERSION_FILE,
  installSkillArchive,
  readProvenance,
  resolveSkillsDir,
  validateSkillName,
  type InstallSkillArchiveOptions,
  type SkillInstallResult,
  type SkillProvenanceChannel,
} from './skill-install.ts'

/** Cordis 插件名（loader 诊断用；行 id 由 `cordis.patch.yml` 决定）。 */
export const name = 'skill-provisioning'

/**
 * 本行需要员工会话服务。`apply` 自己不直接读它 —— 会话读取与"恢复完成也可能早于
 * apply"的补发改由 `subscribeSessionChanges` 兜住（本仓唯一实现，见其模块头）。
 * `inject` 仍然声明它：没有会话服务的组合里本行不该假装在工作。
 */
export const inject = ['zeokeelSession']

/** 所有日志行的统一前缀（便于在用户日志里检索）。 */
const LOG_PREFIX = 'skill provisioning:'

/** 同一 `(serverURL, username)` 的缺省最小运行间隔（6 小时）。 */
export const DEFAULT_THROTTLE_MS = 6 * 60 * 60 * 1000

/** 插件配置（字段都可缺省，缺省值见 {@link resolveProvisioningConfig}）。 */
export interface Config {
  /** 总开关。false ⇒ 不注册监听、不出网。 */
  enabled?: boolean
  /** 自动安装/升级开关。false ⇒ 装配后保持静默（不出网）。 */
  autoInstall?: boolean
  /** 是否把平台内置技能纳入对账。 */
  includeBuiltin?: boolean
  /** 同一 `(serverURL, username)` 的最小运行间隔（毫秒）。 */
  throttleMs?: number
}

/** 解析后的配置（缺省值只在这一处收口）。 */
export interface ResolvedConfig {
  enabled: boolean
  autoInstall: boolean
  includeBuiltin: boolean
  throttleMs: number
}

/**
 * 把插件配置补成完整取值。
 *
 * `throttleMs` 只接受非负有限数：负数/NaN/Infinity 是配置错误，退回缺省值而不是让
 * `now - last < NaN` 恒为 false（那会把节流静默关掉，服务端每次会话变化都被打一遍）。
 * @param config - 原始配置。
 * @returns 完整配置。
 */
export function resolveProvisioningConfig(config: Config = {}): ResolvedConfig {
  const throttle = config.throttleMs
  const throttleMs = throttle !== undefined && Number.isFinite(throttle) && throttle >= 0 ? throttle : DEFAULT_THROTTLE_MS
  return {
    enabled: config.enabled ?? true,
    autoInstall: config.autoInstall ?? true,
    includeBuiltin: config.includeBuiltin ?? true,
    throttleMs,
  }
}

/** 一次可用会话的最小结构面（只在本模块内部使用）。 */
export interface ProvisioningSession {
  /** 服务端根地址（已 trim；不带尾斜杠不影响作用域归一）。 */
  serverURL: string
  /** 当前账号（可能为空串：个别登录形态不返回用户名，此时作用域退化为服务端维度）。 */
  username: string
  /** Bearer 令牌。 */
  token: string
}

/** 本模块使用的日志出口（装配时注入 `ctx.logger`，测试注入 `vi.fn()`）。 */
export interface ProvisioningLog {
  info: (message: string) => void
  warn: (message: string) => void
}

/** 分发渠道（清单来源；`shared` 在 provenance 里记作 `org`）。 */
export type ProvisioningChannel = 'market' | 'shared' | 'builtin'

/** 一份技能归档的下载结果（响应头给出真实版本与校验和）。 */
export interface SkillArchiveDownload {
  /** 原始归档字节（zip 或 tar.gz）。 */
  archive: Buffer
  /** 响应头 `X-Skill-Version`（缺失 = 老服务端）。 */
  version: string | undefined
  /** 响应头 `X-Skill-Checksum`（缺失 = 老服务端，安装器按"有就校验"处理）。 */
  checksum: string | undefined
}

/**
 * 一次对账运行的全部依赖（生产由 {@link apply} 接真实现；测试注入假 IO）。
 *
 * 为什么不直接在模块里调 `fetch`/`installSkillArchive`：这条链的判定点是"版本比较 /
 * 失败隔离 / 渠道传参"，把它们与真实网络、真实解包缠在一起就只能靠集成环境验证；
 * 依赖注入让判据落在**行为**上（假 IO 驱动，不需要临时目录与真 zip）。
 */
export interface ProvisioningDependencies {
  /** 当前会话。 */
  session: ProvisioningSession
  /** 解析后的插件配置。 */
  config: ResolvedConfig
  /** 本机技能库根（`resolveSkillsDir()`）。 */
  skillsDir: string
  /** 宿主语言（安装器拒绝文案用；按运行解析，不在模块级冻结）。 */
  locale: HostLocale
  /** 拉一份 JSON 清单（生产：`fetchJSON` + Bearer）。 */
  fetchJson: (path: string) => Promise<unknown>
  /** 下载一份归档（生产：`fetch` + Bearer + 有界读取）。 */
  fetchArchive: (path: string) => Promise<SkillArchiveDownload>
  /** 安装器（生产：`installSkillArchive`）。 */
  install: (options: InstallSkillArchiveOptions) => Promise<SkillInstallResult>
  /** 读一个已安装技能目录的版本（生产：{@link readInstalledSkillVersion}）。 */
  readInstalledVersion: (skillDir: string) => Promise<string | undefined>
  /** 日志出口。 */
  log: ProvisioningLog
}

/** 一次对账的结果（名字清单，供日志与判据使用）。 */
export interface ProvisioningRunResult {
  /** 本次真正安装/升级的技能名。 */
  installed: string[]
  /** 版本相同、无需动作的技能名。 */
  skipped: string[]
  /** 失败（或按策略跳过）的技能名。 */
  failed: string[]
}

/** 清单来源（顺序即处理顺序：市场 → 组织库 → 内置）。 */
interface ManifestSource {
  channel: ProvisioningChannel
  /** 清单路径。 */
  listPath: string
  /** 写进 provenance 的渠道。`shared` 必须记成 `org`（组织库的既有契约）。 */
  installChannel: SkillProvenanceChannel
}

const MANIFEST_SOURCES: readonly ManifestSource[] = [
  { channel: 'market', listPath: '/api/client/v2/marketplace/skills', installChannel: 'market' },
  { channel: 'shared', listPath: '/api/client/v2/shared-skills', installChannel: 'org' },
  { channel: 'builtin', listPath: '/api/client/v2/skills/builtin', installChannel: 'builtin' },
]

/** 清单里的一行（只保留对账需要的字段；其余元数据不消费）。 */
interface ManifestSkill {
  name: string
  version: string | undefined
}

/** 一个待对账条目。 */
interface ProvisioningEntry extends ManifestSkill {
  channel: ProvisioningChannel
  installChannel: SkillProvenanceChannel
}

/**
 * 从清单响应里取技能行。
 *
 * 三份清单的外层形状都是 `{ skills: [...] }`（市场/组织/内置同形，服务端各自实现里
 * 已核对），但本模块**不假设**行内字段齐全：缺 name 的行丢弃，缺 version 的行按
 * "版本未知"处理（仍然安装，版本以归档响应头为准）。韧性优先于严格 —— 一条畸形行
 * 不该让整份清单失效。
 * @param payload - 清单响应体。
 * @returns 收敛后的技能行。
 */
function manifestSkills(payload: unknown): ManifestSkill[] {
  const rows = (payload as { skills?: unknown } | null | undefined)?.skills
  if (!Array.isArray(rows)) return []
  const skills: ManifestSkill[] = []
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const record = row as Record<string, unknown>
    const skillName = typeof record.name === 'string' ? record.name.trim() : ''
    if (skillName === '') continue
    const version = typeof record.version === 'string' && record.version.trim() !== '' ? record.version.trim() : undefined
    skills.push({ name: skillName, version })
  }
  return skills
}

/**
 * 归档下载路径。
 *
 * 三条通路的路径形状不同（服务端路由即契约）：市场与内置按名字取"当前可用的最高
 * 版本"，组织库按 `name/version` 精确取一个版本。名字与版本都过 `encodeURIComponent`：
 * 版本号可能带 `+`（`1.0.0+build`），裸拼进路径会被服务端解释成空格。
 * @param channel - 清单来源。
 * @param skillName - 技能名。
 * @param version - 清单给出的版本（组织库必需）。
 * @returns 以 `/` 开头的路径。
 */
function archivePathFor(channel: ProvisioningChannel, skillName: string, version: string | undefined): string {
  const encodedName = encodeURIComponent(skillName)
  if (channel === 'shared') {
    if (version === undefined) {
      throw new Error(`shared skill ${JSON.stringify(skillName)} has no version in the catalog; cannot build its archive URL`)
    }
    return `/api/client/v2/shared-skills/${encodedName}/${encodeURIComponent(version)}/archive`
  }
  if (channel === 'builtin') return `/api/client/v2/skills/builtin/${encodedName}/archive`
  return `/api/client/v2/marketplace/skills/${encodedName}/archive`
}

/**
 * 一个已安装技能目录的版本：先读 provenance（`.zeokeel/release.json`，安装器写），
 * 读不到再回退旧标记 `.install-version`。两者都没有 = 未安装（或本机自制）。
 *
 * 为什么不只读 provenance：能力中心早期版本与随包插件只写 `.install-version`，
 * 存量用户的技能库还在用旧标记 —— 只认新标记会把"已装且同版本"误判成"缺失"，
 * 每次登录都重新下载一遍。
 * @param skillDir - 技能目录（`<skillsDir>/<name>`）。
 * @returns 版本号，或 undefined（未安装/读不出）。
 */
export async function readInstalledSkillVersion(skillDir: string): Promise<string | undefined> {
  const provenance = await readProvenance(skillDir)
  const fromProvenance = provenance?.version?.trim() ?? ''
  if (fromProvenance !== '') return fromProvenance
  try {
    const marker = (await readFile(join(skillDir, INSTALL_VERSION_FILE), 'utf8')).trim()
    return marker === '' ? undefined : marker
  } catch {
    return undefined
  }
}

/** 把任意异常收敛成一句可记日志的文本。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 对账并安装一个条目。**永不外抛**：任何失败都记 warn 并计入 `failed`，后续条目继续。
 * @param deps - 依赖面。
 * @param entry - 待处理条目。
 * @param result - 累计结果（原地更新）。
 */
async function provisionOne(
  deps: ProvisioningDependencies,
  entry: ProvisioningEntry,
  result: ProvisioningRunResult,
): Promise<void> {
  const { log } = deps
  try {
    // 名字先于一切读写校验：`join(skillsDir, name)` 之前不校验，畸形清单项能把
    // 版本读取引到技能库之外（写侧闸门同时也是运行时闸门，见 skill-install.ts）。
    validateSkillName(entry.name)
    const skillDir = join(deps.skillsDir, entry.name)
    const installedVersion = await deps.readInstalledVersion(skillDir)
    if (entry.version !== undefined && installedVersion === entry.version) {
      result.skipped.push(entry.name)
      return
    }
    const download = await deps.fetchArchive(archivePathFor(entry.channel, entry.name, entry.version))
    // 本模块的兜底上限（生产下载器已按同一上限有界读取；这里防的是注入面/未来调用点）。
    if (download.archive.byteLength > MAX_ARCHIVE_BYTES) {
      throw new ArchiveInstallRefusal(
        'ARCHIVE_TOO_LARGE',
        `archive for ${JSON.stringify(entry.name)} is ${download.archive.byteLength} bytes, above the ${MAX_ARCHIVE_BYTES}-byte limit`,
      )
    }
    const version = download.version ?? entry.version
    await deps.install({
      name: entry.name,
      archive: download.archive,
      checksum: download.checksum,
      version,
      skillsDir: deps.skillsDir,
      channel: entry.installChannel,
      server: deps.session.serverURL,
      // 后台补货**永远**不覆盖本机内容：安装器对"本机自制 / 已本地修改 / 换渠道"
      // 三种形态都会拒绝（`LOCAL_CONTENT`），这里如实跳过而不是替用户做决定。
      overwrite: false,
      locale: deps.locale,
      log: { warn: (message: string) => { log.warn(`${LOG_PREFIX} ${message}`) } },
    })
    result.installed.push(entry.name)
    log.info(`${LOG_PREFIX} installed ${entry.name}${version === undefined ? '' : ` v${version}`} (${entry.channel})`)
  } catch (cause) {
    const failure = describeArchiveFailure(cause)
    result.failed.push(entry.name)
    log.warn(
      `${LOG_PREFIX} skipped ${entry.name} (${entry.channel}, ${failure.code ?? 'INSTALL_FAILED'}): ${failure.message}`,
    )
  }
}

/**
 * 跑一次对账（无节流、无会话订阅 —— 节流与事件接线在 {@link apply} 里）。
 *
 * 串行处理：安装器自己会拿 per-name 锁，但多个技能的并发安装会同时读写同一个技能库
 * 的私有目录（`.skill-tmp`/`.skill-locks`）并争抢磁盘；顺序执行既简单也足够快
 * （每次 6h 至多一遍），而且让日志顺序可读。
 * @param deps - 依赖面。
 * @returns 本次结果。
 */
export async function provisionSkillsOnce(deps: ProvisioningDependencies): Promise<ProvisioningRunResult> {
  const result: ProvisioningRunResult = { installed: [], skipped: [], failed: [] }
  const entries: ProvisioningEntry[] = []
  for (const source of MANIFEST_SOURCES) {
    if (source.channel === 'builtin' && !deps.config.includeBuiltin) continue
    try {
      const payload = await deps.fetchJson(source.listPath)
      for (const skill of manifestSkills(payload)) {
        entries.push({ ...skill, channel: source.channel, installChannel: source.installChannel })
      }
    } catch (cause) {
      // 单个清单不可用不阻断其它渠道：老服务端没有内置技能路由（404）、组织库被关闭
      // 等都属于"这一路没有内容"，不是"本次运行失败"。
      deps.log.warn(`${LOG_PREFIX} manifest unavailable (${source.channel}): ${messageOf(cause)}`)
    }
  }
  // 同名技能可能同时出现在多条渠道（例如内置与市场各发布一份）：先到先得，
  // 后面的不再重复下载/安装 —— 否则第二条会因跨渠道覆盖被安装器拒绝，徒增告警。
  const handled = new Set<string>()
  for (const entry of entries) {
    if (handled.has(entry.name)) continue
    handled.add(entry.name)
    await provisionOne(deps, entry, result)
  }
  return result
}

/**
 * 会话作用域：`serverURL\0username`（服务端去尾斜杠，账号 trim）。
 *
 * 与 `skill-telemetry` 的 `reportScope` 同一口径：`https://h` 与 `https://h/` 必须是
 * 同一个作用域，否则同一账号会被当成两个作用域、节流失效。
 * @param session - 当前会话。
 * @returns 节流/去重用的键。
 */
export function provisioningScope(session: ProvisioningSession): string {
  let server = session.serverURL.trim()
  while (server.endsWith('/')) server = server.slice(0, -1)
  return `${server}\u0000${session.username.trim()}`
}

/**
 * 上次运行时间（进程级，不落盘）。放模块级而不是每个 `ctx` 一个：HMR/组合重载后
 * 同一账号不该在 6h 窗口内被重新打一遍。
 */
const lastRunAt = new Map<string, number>()

/** 在飞的运行（同一作用域合并；见 {@link apply}）。 */
const inFlight = new Map<string, Promise<void>>()

/**
 * **仅供测试**：清空节流与在飞状态。
 *
 * 内存态没有对外读数，"同账号第二次不跑 / 不同账号会跑"只能靠 fetch 调用计数来判；
 * 用例之间共享模块级 Map 会让前一个用例的节流窗口污染后一个。
 */
export function __resetProvisioningStateForTest(): void {
  lastRunAt.clear()
  inFlight.clear()
}

/**
 * 把会话事件载荷收敛成可用会话。缺 serverURL 或 token 一律"未登录"（不猜）。
 * @param value - `zeokeel/session-changed` 的载荷（或探针补发的当前会话）。
 * @returns 可用会话，或 null。
 */
function usableSession(value: unknown): ProvisioningSession | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as { serverURL?: unknown; username?: unknown; token?: unknown }
  const serverURL = typeof record.serverURL === 'string' ? record.serverURL.trim() : ''
  const token = typeof record.token === 'string' ? record.token.trim() : ''
  if (serverURL === '' || token === '') return null
  const username = typeof record.username === 'string' ? record.username.trim() : ''
  return { serverURL, username, token }
}

/** 单份归档下载的超时（避免半开连接把后台任务钉死）。 */
const ARCHIVE_TIMEOUT_MS = 30_000

/**
 * 下载一份技能归档（生产实现）。
 *
 * 与 `skill-routes.ts` 的安装路由同一口径：Bearer 令牌、`assertServerURLAllowed`
 * 防"持久化会话被改写后把令牌发去任意 http 目标"、按 `content-length` 与**流式**
 * 双重上限读取（头可省略/可伪造，不能只信它）。
 * @param session - 当前会话。
 * @param path - 以 `/` 开头的下载路径。
 * @returns 归档字节 + 版本/校验和响应头。
 */
async function downloadSkillArchive(session: ProvisioningSession, path: string): Promise<SkillArchiveDownload> {
  const server = normalizeServerURL(session.serverURL)
  assertServerURLAllowed(server)
  const controller = new AbortController()
  // 计时器覆盖**整个**请求（含响应体读取）：只罩到响应头到达，慢速滴流仍能钉死任务。
  const timer = setTimeout(() => controller.abort(), ARCHIVE_TIMEOUT_MS)
  try {
    const response = await gatewayFetch(`${server}${path}`, {
      headers: { Authorization: `Bearer ${session.token}` },
      signal: controller.signal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`skill archive request failed (HTTP ${response.status})`)
    }
    const declared = response.headers.get('content-length')
    if (declared !== null && Number(declared) > MAX_ARCHIVE_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new ArchiveInstallRefusal(
        'ARCHIVE_TOO_LARGE',
        `skill archive is ${declared} bytes, above the ${MAX_ARCHIVE_BYTES}-byte limit`,
      )
    }
    const archive = await readResponseBodyBounded(response.body)
    return {
      archive,
      version: response.headers.get('x-skill-version') ?? undefined,
      checksum: response.headers.get('x-skill-checksum') ?? undefined,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 有界读取响应体：超过 {@link MAX_ARCHIVE_BYTES} 立即 cancel 并抛错（不整份堆进内存）。
 * @param body - 响应体（可能为 null）。
 * @returns 归档字节。
 */
async function readResponseBodyBounded(body: ReadableStream<Uint8Array> | null): Promise<Buffer> {
  if (body === null) return Buffer.alloc(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > MAX_ARCHIVE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new ArchiveInstallRefusal(
          'ARCHIVE_TOO_LARGE',
          `skill archive exceeds the ${MAX_ARCHIVE_BYTES}-byte limit`,
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
}

/**
 * 一次后台运行（生产依赖接线）。**永不 reject**：所有异常都降级成一条 warn。
 * @param ctx - Host 上下文（只用于 `desktopRuntime.locale` 探测）。
 * @param config - 解析后的配置。
 * @param session - 当前会话。
 * @param log - 日志出口。
 */
async function executeProvisioning(
  ctx: Context,
  config: ResolvedConfig,
  session: ProvisioningSession,
  log: ProvisioningLog,
): Promise<void> {
  try {
    let skillsDir: string
    try {
      skillsDir = resolveSkillsDir()
    } catch (cause) {
      // 数据根不可用（DSH_HOME 指向系统目录等）：不猜、不装，留一条可诊断的 warn。
      log.warn(`${LOG_PREFIX} skills directory unavailable: ${messageOf(cause)}`)
      return
    }
    // 宿主语言按运行解析（`desktopRuntime.locale` → 缺省 zh）：语言可在运行中改变，
    // 禁止模块级冻结（本仓已记录两次同族缺陷）。
    const locale = hostLocaleFrom(ctx.get('desktopRuntime') as { readonly locale?: unknown } | undefined)
    const result = await provisionSkillsOnce({
      session,
      config,
      skillsDir,
      locale,
      fetchJson: path => fetchJSON(session.serverURL, path, { token: session.token, locale }) as Promise<unknown>,
      fetchArchive: path => downloadSkillArchive(session, path),
      install: installSkillArchive,
      readInstalledVersion: readInstalledSkillVersion,
      log,
    })
    log.info(
      `${LOG_PREFIX} run complete for ${session.username === '' ? session.serverURL : session.username}: `
      + `installed=${result.installed.length} skipped=${result.skipped.length} failed=${result.failed.length}`,
    )
  } catch (cause) {
    // 兜底：任何未预期异常都在这里终止（不影响登录/会话链路）。
    log.warn(`${LOG_PREFIX} run failed: ${messageOf(cause)}`)
  }
}

/**
 * 插件入口：订阅会话变化，在会话可用时触发一次后台对账（带节流与并发合并）。
 * @param ctx - Cordis 上下文（`inject` 保证 `zeokeelSession` 在场）。
 * @param config - 插件配置（字段缺省走 {@link resolveProvisioningConfig}）。
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveProvisioningConfig(config)
  const log: ProvisioningLog = {
    info: message => { ctx.logger?.info?.(message) },
    warn: message => { ctx.logger?.warn?.(message) },
  }
  if (!resolved.enabled) {
    log.info(`${LOG_PREFIX} inactive (enabled=false)`)
    return
  }
  if (!resolved.autoInstall) {
    log.info(`${LOG_PREFIX} inactive (autoInstall=false)`)
    return
  }
  log.info(`${LOG_PREFIX} registered (throttleMs=${resolved.throttleMs}, includeBuiltin=${resolved.includeBuiltin})`)

  /** 判断是否该跑，并启动/合并一次运行（返回值可 await，测试与调用方都不必轮询）。 */
  const runForSession = (session: ProvisioningSession): Promise<void> | undefined => {
    const scope = provisioningScope(session)
    const running = inFlight.get(scope)
    if (running !== undefined) return running
    const now = Date.now()
    const previous = lastRunAt.get(scope)
    if (previous !== undefined && now - previous < resolved.throttleMs) return undefined
    // 时间戳在**开始**记录：失败/异常同样进入节流窗口，避免坏服务端把会话事件
    // 放大成重试风暴（"上次成功才记账"会让每次登录都重试一轮）。
    lastRunAt.set(scope, now)
    // `.catch` 是第二道保险：`executeProvisioning` 自己已 catch-all，但 in-flight
    // promise 若将来漏掉一条拒绝路径，不能变成未处理的 rejection（桌面主进程会崩）。
    const task = executeProvisioning(ctx, resolved, session, log)
      .catch((cause: unknown) => { log.warn(`${LOG_PREFIX} run failed: ${messageOf(cause)}`) })
    inFlight.set(scope, task)
    void task.finally(() => { if (inFlight.get(scope) === task) inFlight.delete(scope) })
    return task
  }

  // `subscribeSessionChanges` 是"会话什么时候变"的唯一实现：先订阅，再在服务已恢复
  // 完成时补发一次当前会话 —— 裸 `ctx.on` 会漏掉"restore() 早于 apply()"的那一次。
  subscribeSessionChanges(ctx, (next: unknown) => {
    const session = usableSession(next)
    if (session === null) return
    return runForSession(session)
  })
}