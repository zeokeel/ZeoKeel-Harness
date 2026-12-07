/**
 * 登录后技能自动分发（skill provisioning）的判据。
 *
 * 三组用例，各自钉一种失败面：
 *
 *  1. **对账逻辑**（`provisionSkillsOnce` + 注入假 IO）：同版本跳过、旧版本升级、
 *     缺失安装、校验和/下载失败只影响当前技能、本机制同名内容（`LOCAL_CONTENT`）
 *     跳过且不中断、超限归档拒收、名字非法的清单项跳过。这里全部用假 fetch/假
 *     readInstalledVersion/假 installer —— 判的是**行为**（发了什么请求、装了谁、
 *     跳了谁），不是实现细节。
 *  2. **真实装配**（`apply` + 桩全局 fetch + 真 `installSkillArchive` + 临时
 *     `DSH_HOME`）：清单 → 下载 → 校验 → 落盘的整条链路真的跑一遍，断言请求带
 *     `Authorization: Bearer <token>`、archive URL 形状正确、provenance 落了渠道与
 *     来源服务端。这条用例保证"注入面之外的生产接线"也被覆盖。
 *  3. **节流 / 并发合并 / 开关 / 错误隔离**（`apply` + 假 ctx）：同一 `(serverURL,
 *     username)` 第二次不再请求（尾斜杠归一）、不同账号会跑、并发触发合并到同一个
 *     in-flight promise、`enabled:false` / `autoInstall:false` 完全不出网、网络错误
 *     不抛到调用方。
 *
 * 用例之间必须重置模块级的节流/在飞 Map（`__resetProvisioningStateForTest`），否则
 * 前一个用例的 6h 窗口会把后一个用例静默打红/绿。
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import AdmZip from 'adm-zip'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { MAX_ARCHIVE_BYTES } from '../src/host/archive-util.ts'
import {
  ArchiveInstallRefusal,
  readProvenance,
  writeProvenance,
  type InstallSkillArchiveOptions,
  type SkillInstallResult,
} from '../src/host/skill-install.ts'
import {
  __resetProvisioningStateForTest,
  apply,
  DEFAULT_THROTTLE_MS,
  provisionSkillsOnce,
  provisioningScope,
  readInstalledSkillVersion,
  resolveProvisioningConfig,
  type Config,
  type ProvisioningDependencies,
  type SkillArchiveDownload,
} from '../src/host/skill-provisioning.ts'

const SERVER = 'https://harness.example'
const TOKEN = 'TOKEN-for-tests'
const USER = 'alice'

const SKILL_MD = '# Provisioned Skill\n\nProvisioned skill body used by the provisioning regression tests.\n'

/** 一份最小的合法技能归档（zip 是打包/上传/下载主路径）。 */
function skillArchive(): Buffer {
  const zip = new AdmZip()
  zip.addFile('SKILL.md', Buffer.from(SKILL_MD, 'utf8'))
  zip.addFile('metadata.yaml', Buffer.from('name: provisioned\nversion: 1.2.3\n', 'utf8'))
  return zip.toBuffer()
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 清单响应体（三条渠道同形：`{ skills: [...] }`）。 */
function catalog(rows: Array<{ name: string, version?: string }>): unknown {
  return {
    skills: rows.map(row => row.version === undefined ? { name: row.name } : { name: row.name, version: row.version }),
  }
}

// ---- 注入面 harness（对账逻辑用例） ----

interface ProvisioningHarness {
  deps: ProvisioningDependencies
  fetchJson: Mock<(path: string) => Promise<unknown>>
  fetchArchive: Mock<(path: string) => Promise<SkillArchiveDownload>>
  install: Mock<(options: InstallSkillArchiveOptions) => Promise<SkillInstallResult>>
  readInstalledVersion: Mock<(skillDir: string) => Promise<string | undefined>>
  info: Mock<(message: string) => void>
  warn: Mock<(message: string) => void>
}

/**
 * 一套全假的依赖面：默认三份空清单、无本地版本、归档/安装只要被调用就失败
 * （fail-loud：用例必须显式摆出它期望的那一次下载/安装）。
 */
function provisioningHarness(overrides: Partial<ProvisioningDependencies> = {}): ProvisioningHarness {
  const fetchJson = vi.fn<(path: string) => Promise<unknown>>()
  fetchJson.mockImplementation(async () => catalog([]))
  const fetchArchive = vi.fn<(path: string) => Promise<SkillArchiveDownload>>()
  fetchArchive.mockImplementation(async (path: string) => {
    throw new Error(`unexpected archive download: ${path}`)
  })
  const install = vi.fn<(options: InstallSkillArchiveOptions) => Promise<SkillInstallResult>>()
  install.mockImplementation(async (options: InstallSkillArchiveOptions) => ({
    name: options.name,
    version: options.version,
    skillsDir: options.skillsDir,
    targetDir: join(options.skillsDir, options.name),
  }))
  const readInstalledVersion = vi.fn<(skillDir: string) => Promise<string | undefined>>()
  readInstalledVersion.mockImplementation(async () => undefined)
  const info = vi.fn<(message: string) => void>()
  const warn = vi.fn<(message: string) => void>()
  const deps: ProvisioningDependencies = {
    session: { serverURL: SERVER, username: USER, token: TOKEN },
    config: resolveProvisioningConfig({}),
    skillsDir: '/tmp/provisioning-skills',
    locale: 'zh',
    fetchJson,
    fetchArchive,
    install,
    readInstalledVersion,
    log: { info, warn },
    ...overrides,
  }
  return { deps, fetchJson, fetchArchive, install, readInstalledVersion, info, warn }
}

/** 按 URL 分派三份清单（用例只声明自己关心的渠道）。 */
function routeManifests(harness: ProvisioningHarness, manifests: {
  market?: unknown
  shared?: unknown
  builtin?: unknown
}): void {
  harness.fetchJson.mockImplementation(async (path: string) => {
    if (path === '/api/client/v2/marketplace/skills') return manifests.market ?? catalog([])
    if (path === '/api/client/v2/shared-skills') return manifests.shared ?? catalog([])
    if (path === '/api/client/v2/skills/builtin') return manifests.builtin ?? catalog([])
    throw new Error(`unexpected catalog path: ${path}`)
  })
}

/** 一个下载结果（默认版本/校验和由用例显式给）。 */
function download(overrides: Partial<SkillArchiveDownload> = {}): SkillArchiveDownload {
  return {
    archive: Buffer.from('fake archive bytes'),
    version: undefined,
    checksum: undefined,
    ...overrides,
  }
}

// ---- 装配面 harness（apply 用例） ----

interface ApplyHarness {
  ctx: Context
  fetchMock: Mock
  info: Mock<(message: string) => void>
  warn: Mock<(message: string) => void>
  /** 触发一次 `zeokeel/session-changed`（返回监听器的返回值：运行 promise 或缺席）。 */
  emit: (session: unknown) => Promise<void> | undefined
}

/**
 * 假 ctx：只给 `logger` / `get('zeokeelSession')` / `on`。
 *
 * `get` 的会话服务刻意让 `isRestored()` 返回 false —— 这样 `apply` 只订阅、不立即
 * 补发一次，用例可以自己控制"会话是什么时候变的"（补发路径由 host-locale 的
 * `session-events.spec.ts` 覆盖）。
 */
function applyHarness(options: { config?: Config, currentSession?: unknown } = {}): ApplyHarness {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const info = vi.fn<(message: string) => void>()
  const warn = vi.fn<(message: string) => void>()
  const sessionService = {
    getSession: () => options.currentSession ?? null,
    isRestored: () => false,
  }
  const ctx = {
    logger: { info, warn, error: vi.fn() },
    get: (serviceName: string) => (serviceName === 'zeokeelSession' ? sessionService : undefined),
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler)
      return () => { handlers.delete(event) }
    },
  } as unknown as Context
  apply(ctx, options.config ?? {})
  return {
    ctx,
    fetchMock,
    info,
    warn,
    emit: (session: unknown) => handlers.get('zeokeel/session-changed')?.(session) as Promise<void> | undefined,
  }
}

/** 一份 JSON 响应（fetchJSON 走 `res.json()`）。 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

let home: string

beforeEach(async () => {
  __resetProvisioningStateForTest()
  home = await mkdtemp(join(tmpdir(), 'zeokeel-skill-provisioning-'))
  // apply 的运行期 skill 库根来自 DSH_HOME；没有临时根时真实装配用例会写到开发机上。
  vi.stubEnv('DSH_HOME', home)
})

afterEach(async () => {
  __resetProvisioningStateForTest()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

describe('配置解析', () => {
  it('缺省值：全开 + 6h 节流', () => {
    expect(resolveProvisioningConfig()).toEqual({
      enabled: true,
      autoInstall: true,
      includeBuiltin: true,
      throttleMs: DEFAULT_THROTTLE_MS,
    })
    expect(DEFAULT_THROTTLE_MS).toBe(6 * 60 * 60 * 1000)
  })

  it('显式配置覆盖缺省；负/非有限 throttleMs 退回缺省（不得静默关掉节流）', () => {
    expect(resolveProvisioningConfig({ enabled: false, autoInstall: false, includeBuiltin: false, throttleMs: 60_000 }))
      .toEqual({ enabled: false, autoInstall: false, includeBuiltin: false, throttleMs: 60_000 })
    expect(resolveProvisioningConfig({ throttleMs: -1 }).throttleMs).toBe(DEFAULT_THROTTLE_MS)
    expect(resolveProvisioningConfig({ throttleMs: Number.NaN }).throttleMs).toBe(DEFAULT_THROTTLE_MS)
    expect(resolveProvisioningConfig({ throttleMs: 0 }).throttleMs).toBe(0)
  })
})

describe('本地版本读取（provenance → .install-version 回退）', () => {
  it('优先读 .zeokeel/release.json 的版本', async () => {
    const skillDir = join(home, 'skills', 'prov-alpha')
    await mkdir(skillDir, { recursive: true })
    await writeProvenance(skillDir, {
      appId: 'prov-alpha',
      version: '2.4.0',
      channel: 'market',
      server: SERVER,
      installedAt: new Date(0).toISOString(),
    })
    await writeFile(join(skillDir, '.install-version'), '1.0.0', 'utf8')
    // provenance 与旧标记同时存在时 provenance 赢（安装器写的是前者）。
    await expect(readInstalledSkillVersion(skillDir)).resolves.toBe('2.4.0')
  })

  it('provenance 缺失时回退 .install-version（存量安装）', async () => {
    const skillDir = join(home, 'skills', 'legacy-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, '.install-version'), ' 3.1.0\n', 'utf8')
    await expect(readInstalledSkillVersion(skillDir)).resolves.toBe('3.1.0')
  })

  it('两者都缺失 / 目录不存在 ⇒ undefined（未安装）', async () => {
    await expect(readInstalledSkillVersion(join(home, 'skills', 'missing'))).resolves.toBeUndefined()
    const emptyDir = join(home, 'skills', 'empty')
    await mkdir(emptyDir, { recursive: true })
    await expect(readInstalledSkillVersion(emptyDir)).resolves.toBeUndefined()
  })
})

describe('清单对账：同版本跳过、旧版本升级、缺失安装', () => {
  it('按三条渠道的 URL 清单对账，只下载缺失/旧版本的技能', async () => {
    const h = provisioningHarness()
    routeManifests(h, {
      market: catalog([
        { name: 'provision-a', version: '1.0.0' },
        { name: 'provision-b', version: '2.0.0' },
      ]),
      shared: catalog([{ name: 'provision-c', version: '3.0.0' }]),
      builtin: catalog([{ name: 'provision-d', version: '4.0.0' }]),
    })
    const installed = new Map([['provision-a', '1.0.0'], ['provision-b', '1.0.0']])
    h.readInstalledVersion.mockImplementation(async (skillDir: string) => installed.get(basename(skillDir)))
    h.fetchArchive.mockImplementation(async (path: string) => download({
      archive: Buffer.from(`archive:${path}`),
      // 市场归档响应头给出的真实版本与清单不同（A11：以响应头为准）。
      version: path.includes('/marketplace/') ? '2.1.0' : undefined,
      checksum: `checksum:${path}`,
    }))

    const result = await provisionSkillsOnce(h.deps)

    // A 同版本 ⇒ 不下载、不安装；B 旧版本 ⇒ 升级；C/D 缺失 ⇒ 安装。
    expect(result.skipped).toEqual(['provision-a'])
    expect(result.installed).toEqual(['provision-b', 'provision-c', 'provision-d'])
    expect(result.failed).toEqual([])
    expect(h.fetchArchive.mock.calls.map(call => call[0])).toEqual([
      '/api/client/v2/marketplace/skills/provision-b/archive',
      '/api/client/v2/shared-skills/provision-c/3.0.0/archive',
      '/api/client/v2/skills/builtin/provision-d/archive',
    ])
    expect(h.fetchJson.mock.calls.map(call => call[0])).toEqual([
      '/api/client/v2/marketplace/skills',
      '/api/client/v2/shared-skills',
      '/api/client/v2/skills/builtin',
    ])

    const installs = h.install.mock.calls.map(call => call[0])
    expect(installs.map(option => ({
      name: option.name,
      channel: option.channel,
      version: option.version,
      checksum: option.checksum,
      server: option.server,
      overwrite: option.overwrite,
    }))).toEqual([
      { name: 'provision-b', channel: 'market', version: '2.1.0', checksum: 'checksum:/api/client/v2/marketplace/skills/provision-b/archive', server: SERVER, overwrite: false },
      { name: 'provision-c', channel: 'org', version: '3.0.0', checksum: 'checksum:/api/client/v2/shared-skills/provision-c/3.0.0/archive', server: SERVER, overwrite: false },
      { name: 'provision-d', channel: 'builtin', version: '4.0.0', checksum: 'checksum:/api/client/v2/skills/builtin/provision-d/archive', server: SERVER, overwrite: false },
    ])
    // 三个都装了：每个技能一条 info（同版本跳过不刷日志）。
    expect(h.info).toHaveBeenCalledTimes(3)
  })

  it('includeBuiltin=false：不拉内置清单、不装内置技能', async () => {
    const h = provisioningHarness({
      config: resolveProvisioningConfig({ includeBuiltin: false }),
    })
    routeManifests(h, {
      market: catalog([{ name: 'provision-a', version: '1.0.0' }]),
      builtin: catalog([{ name: 'provision-d', version: '4.0.0' }]),
    })
    h.fetchArchive.mockImplementation(async () => download({ version: '1.0.0' }))

    const result = await provisionSkillsOnce(h.deps)

    expect(h.fetchJson.mock.calls.map(call => call[0])).toEqual([
      '/api/client/v2/marketplace/skills',
      '/api/client/v2/shared-skills',
    ])
    expect(result.installed).toEqual(['provision-a'])
  })

  it('同名技能出现在多条渠道时只处理第一条（先到先得）', async () => {
    const h = provisioningHarness()
    routeManifests(h, {
      market: catalog([{ name: 'provision-a', version: '1.0.0' }]),
      builtin: catalog([{ name: 'provision-a', version: '9.9.9' }]),
    })
    h.fetchArchive.mockImplementation(async () => download({ version: '1.0.0' }))

    const result = await provisionSkillsOnce(h.deps)

    expect(result.installed).toEqual(['provision-a'])
    expect(h.fetchArchive).toHaveBeenCalledTimes(1)
    expect(h.install).toHaveBeenCalledTimes(1)
    const options = h.install.mock.calls[0]?.[0]
    expect(options.channel).toBe('market')
  })
})

describe('失败隔离：一个技能失败不影响后面的技能', () => {
  it('校验和失败 ⇒ 该技能跳过，后面的继续装', async () => {
    const h = provisioningHarness()
    routeManifests(h, { market: catalog([{ name: 'provision-b', version: '2.0.0' }, { name: 'provision-c', version: '3.0.0' }]) })
    h.fetchArchive.mockImplementation(async () => download({ version: '2.0.0', checksum: 'expected' }))
    h.install.mockImplementation(async (options: InstallSkillArchiveOptions) => {
      if (options.name === 'provision-b') throw new ArchiveInstallRefusal('CHECKSUM_MISMATCH', 'archive checksum mismatch; refused')
      return { name: options.name, version: options.version, skillsDir: options.skillsDir, targetDir: join(options.skillsDir, options.name) }
    })

    const result = await provisionSkillsOnce(h.deps)

    expect(result.failed).toEqual(['provision-b'])
    expect(result.installed).toEqual(['provision-c'])
    // 失败有可检索的 warn（带稳定码与技能名），安装器继续处理下一个。
    const warnings = h.warn.mock.calls.map(call => String(call[0]))
    expect(warnings.some(message => message.startsWith('skill provisioning:') && message.includes('provision-b') && message.includes('CHECKSUM_MISMATCH'))).toBe(true)
  })

  it('下载失败 ⇒ 该技能跳过，后面的继续装', async () => {
    const h = provisioningHarness()
    routeManifests(h, { market: catalog([{ name: 'provision-b', version: '2.0.0' }, { name: 'provision-c', version: '3.0.0' }]) })
    h.fetchArchive.mockImplementation(async (path: string) => {
      if (path.includes('provision-b')) throw new Error('network is down')
      return download({ version: '3.0.0' })
    })

    const result = await provisionSkillsOnce(h.deps)

    expect(result.failed).toEqual(['provision-b'])
    expect(result.installed).toEqual(['provision-c'])
    const warnings = h.warn.mock.calls.map(call => String(call[0]))
    expect(warnings.some(message => message.includes('provision-b') && message.includes('network is down'))).toBe(true)
  })

  it('本机自制同名内容（LOCAL_CONTENT）⇒ 跳过且不中断，绝不覆盖', async () => {
    const h = provisioningHarness()
    routeManifests(h, { market: catalog([{ name: 'provision-local', version: '1.0.0' }, { name: 'provision-ok', version: '1.0.0' }]) })
    h.fetchArchive.mockImplementation(async () => download({ version: '1.0.0' }))
    h.install.mockImplementation(async (options: InstallSkillArchiveOptions) => {
      if (options.name === 'provision-local') {
        throw new ArchiveInstallRefusal('LOCAL_CONTENT', 'a skill named "provision-local" already exists locally but was not installed by the Capability Hub')
      }
      return { name: options.name, version: options.version, skillsDir: options.skillsDir, targetDir: join(options.skillsDir, options.name) }
    })

    const result = await provisionSkillsOnce(h.deps)

    expect(result.failed).toEqual(['provision-local'])
    expect(result.installed).toEqual(['provision-ok'])
    // 后台补货从不请求覆盖：安装器的 overwrite 必须是 false（本机内容由用户自己决定）。
    expect(h.install.mock.calls.every(call => call[0].overwrite === false)).toBe(true)
    const warnings = h.warn.mock.calls.map(call => String(call[0]))
    expect(warnings.some(message => message.includes('provision-local') && message.includes('LOCAL_CONTENT'))).toBe(true)
  })

  it('归档超过 MAX_ARCHIVE_BYTES ⇒ 拒收，不调用安装器', async () => {
    const h = provisioningHarness()
    routeManifests(h, { market: catalog([{ name: 'provision-huge', version: '1.0.0' }, { name: 'provision-ok', version: '1.0.0' }]) })
    h.fetchArchive.mockImplementation(async (path: string) => path.includes('provision-huge')
      ? download({ archive: Buffer.alloc(MAX_ARCHIVE_BYTES + 1), version: '1.0.0' })
      : download({ version: '1.0.0' }))

    const result = await provisionSkillsOnce(h.deps)

    expect(result.failed).toEqual(['provision-huge'])
    expect(result.installed).toEqual(['provision-ok'])
    expect(h.install).toHaveBeenCalledTimes(1)
    const warnings = h.warn.mock.calls.map(call => String(call[0]))
    expect(warnings.some(message => message.includes('provision-huge') && message.includes('ARCHIVE_TOO_LARGE'))).toBe(true)
  })

  it('清单里的非法技能名 ⇒ 跳过（不下载、不抛）', async () => {
    const h = provisioningHarness()
    routeManifests(h, { market: catalog([{ name: '../evil', version: '1.0.0' }, { name: 'UPPER', version: '1.0.0' }]) })

    const result = await provisionSkillsOnce(h.deps)

    expect(result.failed).toEqual(['../evil', 'UPPER'])
    expect(h.fetchArchive).not.toHaveBeenCalled()
    expect(h.install).not.toHaveBeenCalled()
  })

  it('一份清单不可用（老服务端 404/网络失败）⇒ 其它渠道照常处理', async () => {
    const h = provisioningHarness()
    h.fetchJson.mockImplementation(async (path: string) => {
      if (path === '/api/client/v2/marketplace/skills') throw new Error('HTTP 404')
      if (path === '/api/client/v2/shared-skills') return catalog([{ name: 'provision-c', version: '3.0.0' }])
      return catalog([])
    })
    h.fetchArchive.mockImplementation(async () => download({ version: '3.0.0' }))

    const result = await provisionSkillsOnce(h.deps)

    expect(result.installed).toEqual(['provision-c'])
    const warnings = h.warn.mock.calls.map(call => String(call[0]))
    expect(warnings.some(message => message.includes('manifest unavailable (market)'))).toBe(true)
  })
})

describe('真实装配：授权头、archive URL、落盘 provenance', () => {
  it('拉清单与下载归档都带 Bearer；URL 形状正确；真安装后 provenance 记录渠道与服务端', async () => {
    const archive = skillArchive()
    const checksum = sha256(archive)
    const h = applyHarness()
    h.fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/client/v2/marketplace/skills') {
        return jsonResponse(catalog([{ name: 'provision-alpha', version: '1.2.3' }]))
      }
      if (url.pathname === '/api/client/v2/shared-skills' || url.pathname === '/api/client/v2/skills/builtin') {
        return jsonResponse(catalog([]))
      }
      if (url.pathname === '/api/client/v2/marketplace/skills/provision-alpha/archive') {
        return new Response(archive, {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'x-skill-version': '1.2.3',
            'x-skill-checksum': checksum,
          },
        })
      }
      return jsonResponse({ error: 'not found' }, 404)
    })

    await h.emit({ serverURL: SERVER, username: USER, token: TOKEN })

    const calls = h.fetchMock.mock.calls.map(call => ({
      path: new URL(String(call[0])).pathname,
      authorization: new Headers((call[1] as RequestInit | undefined)?.headers).get('authorization'),
    }))
    // 三份清单 + 一次归档下载。
    expect(calls.filter(call => !call.path.endsWith('/archive')).map(call => call.path).sort()).toEqual([
      '/api/client/v2/marketplace/skills',
      '/api/client/v2/shared-skills',
      '/api/client/v2/skills/builtin',
    ])
    const archiveCall = calls.find(call => call.path.endsWith('/archive'))
    expect(archiveCall?.path).toBe('/api/client/v2/marketplace/skills/provision-alpha/archive')
    // 每一次出站请求都必须带当前会话的令牌。
    expect(calls.every(call => call.authorization === `Bearer ${TOKEN}`)).toBe(true)

    // 真安装：技能与 provenance 都落在临时 DSH_HOME 的技能库里。
    const provenance = await readProvenance(join(home, 'skills', 'provision-alpha'))
    expect(provenance).toMatchObject({
      appId: 'provision-alpha',
      version: '1.2.3',
      channel: 'market',
      server: SERVER,
    })
    expect(h.warn).not.toHaveBeenCalled()
  })
})

describe('节流、并发合并与开关（apply 装配）', () => {
  it('同一 (serverURL, username) 第二次不再请求；尾斜杠归一为同一作用域；不同账号会跑', async () => {
    const h = applyHarness()
    h.fetchMock.mockImplementation(async () => jsonResponse(catalog([])))

    await h.emit({ serverURL: SERVER, username: USER, token: TOKEN })
    expect(h.fetchMock).toHaveBeenCalledTimes(3)

    // 同一作用域（尾斜杠不同）⇒ 6h 窗口内不再发请求。
    await h.emit({ serverURL: `${SERVER}/`, username: USER, token: TOKEN })
    expect(h.fetchMock).toHaveBeenCalledTimes(3)

    // 换账号 ⇒ 另一个作用域，照常跑。
    await h.emit({ serverURL: SERVER, username: 'bob', token: TOKEN })
    expect(h.fetchMock).toHaveBeenCalledTimes(6)
  })

  it('并发触发合并到同一个 in-flight promise（不重复拉清单）', async () => {
    const h = applyHarness()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    h.fetchMock.mockImplementation(async () => {
      await gate
      return jsonResponse(catalog([]))
    })

    const first = h.emit({ serverURL: SERVER, username: USER, token: TOKEN })
    const second = h.emit({ serverURL: SERVER, username: USER, token: TOKEN })
    expect(first).toBeDefined()
    expect(second).toBe(first)
    release()
    await first
    // 合并后只跑了一次运行（否则会是 6 次）。
    expect(h.fetchMock).toHaveBeenCalledTimes(3)
  })

  it('会话不可用（缺 token / 缺 serverURL / null）⇒ 不出网', async () => {
    const h = applyHarness()
    h.fetchMock.mockImplementation(async () => jsonResponse(catalog([])))

    await h.emit({ serverURL: SERVER, username: USER })
    await h.emit({ serverURL: '', username: USER, token: TOKEN })
    await h.emit(null)
    await h.emit({ serverURL: SERVER, username: USER, token: '   ' })
    expect(h.fetchMock).not.toHaveBeenCalled()
  })

  it('enabled:false ⇒ 不注册监听、不出网', () => {
    const h = applyHarness({ config: { enabled: false } })
    expect(h.emit({ serverURL: SERVER, username: USER, token: TOKEN })).toBeUndefined()
    expect(h.fetchMock).not.toHaveBeenCalled()
    expect(h.info.mock.calls.map(call => String(call[0])).some(message => message.includes('enabled=false'))).toBe(true)
  })

  it('autoInstall:false ⇒ 不注册监听、不出网', () => {
    const h = applyHarness({ config: { autoInstall: false } })
    expect(h.emit({ serverURL: SERVER, username: USER, token: TOKEN })).toBeUndefined()
    expect(h.fetchMock).not.toHaveBeenCalled()
    expect(h.info.mock.calls.map(call => String(call[0])).some(message => message.includes('autoInstall=false'))).toBe(true)
  })

  it('清单网络错误不抛到调用方（只留 warn）', async () => {
    const h = applyHarness()
    h.fetchMock.mockRejectedValue(new Error('network is down'))

    await expect(h.emit({ serverURL: SERVER, username: USER, token: TOKEN })).resolves.toBeUndefined()
    const warnings = h.warn.mock.calls.map(call => String(call[0]))
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings.every(message => message.startsWith('skill provisioning:'))).toBe(true)
    // 运行本身照常收尾（三条清单各自失败，但整体不算异常）。
    expect(h.info.mock.calls.map(call => String(call[0])).some(message => message.includes('run complete'))).toBe(true)
  })

  it('自定义 throttleMs 生效：窗口内不再跑', async () => {
    const h = applyHarness({ config: { throttleMs: 60_000 } })
    h.fetchMock.mockImplementation(async () => jsonResponse(catalog([])))

    await h.emit({ serverURL: SERVER, username: USER, token: TOKEN })
    expect(h.fetchMock).toHaveBeenCalledTimes(3)
    await h.emit({ serverURL: SERVER, username: USER, token: TOKEN })
    expect(h.fetchMock).toHaveBeenCalledTimes(3)
  })
})

describe('作用域键', () => {
  it('serverURL 去尾斜杠、username trim 后拼 NUL 分隔', () => {
    expect(provisioningScope({ serverURL: `${SERVER}/`, username: ' alice ', token: TOKEN }))
      .toBe(`${SERVER}\u0000alice`)
    expect(provisioningScope({ serverURL: SERVER, username: 'alice', token: TOKEN }))
      .toBe(provisioningScope({ serverURL: `${SERVER}///`, username: 'alice', token: TOKEN }))
    // 不同账号/服务端必须落到不同作用域。
    expect(provisioningScope({ serverURL: SERVER, username: 'bob', token: TOKEN }))
      .not.toBe(provisioningScope({ serverURL: SERVER, username: 'alice', token: TOKEN }))
  })
})