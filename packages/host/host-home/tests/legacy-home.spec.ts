/**
 * 旧产品数据目录回落（`~/.picoaide-harness`）的判据。
 *
 * 背景（2026-12-03，数据根兼容）：产品在 v2.11 之前以 PicoAide Harness 之名发布，
 * 默认数据根是 `~/.picoaide-harness`；改名后默认值改成 `~/.zeokeel-harness`。
 * 直接换目录 = 已装用户升级后会话/登录态"凭空消失"（数据还在旧目录，只是没人读）。
 *
 * 语义边界（每条都有用例钉住）：
 *  - **只对官方默认目录生效**；渠道目录（`productDir` 非官方）一律不回落（跨租户面）；
 *  - 目标目录已有内容 = 用户已经在用新目录，绝不换根；目标为空 = 还没开始用，可回落；
 *  - 显式 configured / DSH_HOME 永远最高优先，回落不插队；
 *  - 只回落不迁移：解析过程不得创建/复制/删除任何路径；
 *  - 回落结果仍要过 `isSafeDshHome` 闸门。
 *
 * 两部分：假 probe（纯分支矩阵，无 I/O）+ 真 fs（mkdtemp 集成，覆盖默认探测器）。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DSH_HOME_ENV,
  LEGACY_PRODUCT_DSH_HOME_DIR,
  PRODUCT_DSH_HOME_DIR,
  applyInstallDshHome,
  dshHomeSafe,
  resolveDshHome,
  type DshHomeDirectoryState,
  type DshHomeProbe,
} from '../src/index.ts'

/** 官方数据根与旧数据根都挂在同一个（假）home 下。 */
const HOME = '/home/user'
const TARGET = join(HOME, PRODUCT_DSH_HOME_DIR)
const LEGACY = join(HOME, LEGACY_PRODUCT_DSH_HOME_DIR)

/** 按路径返回预设状态；未声明的路径一律 `'absent'`。 */
function probeFrom(states: Readonly<Record<string, DshHomeDirectoryState>>): DshHomeProbe {
  return path => states[path] ?? 'absent'
}

/** 断言"这条路径不该被探测"（回落门关闭时连读旧目录都不做）。 */
const mustNotProbe: DshHomeProbe = path => {
  throw new Error(`probe must not run for ${path}`)
}

describe('LEGACY_PRODUCT_DSH_HOME_DIR', () => {
  it('is the pre-rebrand product home directory (single source for the fallback target)', () => {
    expect(LEGACY_PRODUCT_DSH_HOME_DIR).toBe('.picoaide-harness')
  })
})

describe('resolveDshHome 旧目录回落矩阵（官方数据根）', () => {
  it('uses the legacy home when only the legacy directory has content', () => {
    // 典型升级路径：旧安装留下数据，新目录还没建出来。
    expect(resolveDshHome(undefined, {}, HOME, PRODUCT_DSH_HOME_DIR, {
      probe: probeFrom({ [LEGACY]: 'present' }),
    })).toBe(LEGACY)
  })

  it('uses the product home when only it has content', () => {
    // 全新安装（旧目录不存在）：行为与回落机制引入前逐字节相同。
    expect(resolveDshHome(undefined, {}, HOME, PRODUCT_DSH_HOME_DIR, {
      probe: probeFrom({ [TARGET]: 'present' }),
    })).toBe(TARGET)
  })

  it('prefers the product home when both directories have content', () => {
    // 用户已经在新目录里工作过：旧目录再有内容也不能把数据根换走
    // （否则第二次启动就变成"我昨天的会话去哪了"）。
    expect(resolveDshHome(undefined, {}, HOME, PRODUCT_DSH_HOME_DIR, {
      probe: probeFrom({ [TARGET]: 'present', [LEGACY]: 'present' }),
    })).toBe(TARGET)
  })

  it('falls back to the legacy home when the product home exists but is empty', () => {
    // 安装器/首次启动会预创建空目录；空 != 已使用，仍应延续旧数据。
    expect(resolveDshHome(undefined, {}, HOME, PRODUCT_DSH_HOME_DIR, {
      probe: probeFrom({ [TARGET]: 'empty', [LEGACY]: 'present' }),
    })).toBe(LEGACY)
  })

  it('keeps the product home when the legacy directory is empty or missing', () => {
    for (const legacyState of ['empty', 'absent'] as const) {
      expect(resolveDshHome(undefined, {}, HOME, PRODUCT_DSH_HOME_DIR, {
        probe: probeFrom({ [TARGET]: 'absent', [LEGACY]: legacyState }),
      })).toBe(TARGET)
    }
    expect(resolveDshHome(undefined, {}, HOME, PRODUCT_DSH_HOME_DIR, {
      probe: probeFrom({ [TARGET]: 'empty' }),
    })).toBe(TARGET)
  })
})

describe('resolveDshHome 显式覆盖优先于回落', () => {
  it('never probes or falls back when a configured path is given', () => {
    expect(resolveDshHome('/configured', {}, HOME, PRODUCT_DSH_HOME_DIR, { probe: mustNotProbe })).toBe('/configured')
  })

  it('never probes or falls back when DSH_HOME is set', () => {
    expect(resolveDshHome(undefined, { [DSH_HOME_ENV]: '/custom/home' }, HOME, PRODUCT_DSH_HOME_DIR, {
      probe: mustNotProbe,
    })).toBe('/custom/home')
  })

  it('treats a blank DSH_HOME as unset and still allows the fallback', () => {
    // 与既有契约一致：空白 DSH_HOME 视为未设置；未设置就该走回落判定。
    expect(resolveDshHome(undefined, { [DSH_HOME_ENV]: '   ' }, HOME, PRODUCT_DSH_HOME_DIR, {
      probe: probeFrom({ [LEGACY]: 'present' }),
    })).toBe(LEGACY)
  })

  it('still expands a tilde in configured/DSH_HOME paths (unchanged contract)', () => {
    expect(resolveDshHome('~/cfg', {}, HOME, PRODUCT_DSH_HOME_DIR, { probe: mustNotProbe }))
      .toBe(join(HOME, 'cfg'))
    expect(resolveDshHome(undefined, { [DSH_HOME_ENV]: '~/data' }, HOME, PRODUCT_DSH_HOME_DIR, { probe: mustNotProbe }))
      .toBe(join(HOME, 'data'))
  })
})

describe('resolveDshHome 渠道目录：一律不回落', () => {
  const CHANNEL_DIR = '.acme-harness'
  const CHANNEL_TARGET = join(HOME, CHANNEL_DIR)

  it('does not even probe for a channel data root (never redirected to legacy)', () => {
    // 渠道客户端碰别的产品/渠道的数据目录是跨租户泄漏面 —— 非官方目录既不回落
    // 也不探测（读本身也会成为信息面）。
    expect(resolveDshHome(undefined, {}, HOME, CHANNEL_DIR, { probe: mustNotProbe })).toBe(CHANNEL_TARGET)
  })

  it('keeps the channel data root even when the legacy directory has content', () => {
    expect(resolveDshHome(undefined, {}, HOME, CHANNEL_DIR, {
      probe: probeFrom({ [CHANNEL_TARGET]: 'absent', [LEGACY]: 'present' }),
    })).toBe(CHANNEL_TARGET)
  })

  it('explicit DSH_HOME still wins over a channel data root', () => {
    expect(resolveDshHome(undefined, { [DSH_HOME_ENV]: '/custom/home' }, HOME, CHANNEL_DIR, {
      probe: mustNotProbe,
    })).toBe('/custom/home')
  })
})

describe('dshHomeSafe / applyInstallDshHome 透传探测 seam', () => {
  it('dshHomeSafe resolves the legacy home for the official default', () => {
    expect(dshHomeSafe({ env: {}, home: HOME, probe: probeFrom({ [LEGACY]: 'present' }) })).toBe(LEGACY)
  })

  it('dshHomeSafe does not fall back for a channel data root', () => {
    expect(dshHomeSafe({ env: {}, home: HOME, productDir: '.acme-harness', probe: mustNotProbe }))
      .toBe(join(HOME, '.acme-harness'))
  })

  it('still refuses a fallback result that lands in a system directory', () => {
    // 回落的只是"默认值层"，不绕过数据根闸门：home 落在 /etc 下时回落也救不了。
    expect(() => dshHomeSafe({ env: {}, home: '/etc', probe: probeFrom({ '/etc/.picoaide-harness': 'present' }) }))
      .toThrow(/unsafe DSH_HOME/u)
  })

  it('applyInstallDshHome writes the fallback legacy home back into DSH_HOME', () => {
    const env: Record<string, string | undefined> = {}
    const resolved = applyInstallDshHome({ env, home: HOME, probe: probeFrom({ [LEGACY]: 'present' }) })
    expect(resolved).toBe(LEGACY)
    expect(env[DSH_HOME_ENV]).toBe(LEGACY)
  })

  it('keeps the first resolved root on later calls (written env wins, no re-probe)', () => {
    // start() / 致命恢复 / --export-diagnostics 会多次调用 applyInstallDshHome；
    // 第一次写回 DSH_HOME 之后必须锁定同一个根（磁盘状态变化也不许中途换目录）。
    const env: Record<string, string | undefined> = {}
    applyInstallDshHome({ env, home: HOME, probe: probeFrom({ [LEGACY]: 'present' }) })
    expect(applyInstallDshHome({ env, home: HOME, probe: mustNotProbe })).toBe(LEGACY)
  })

  it('applyInstallDshHome does not fall back for a channel data root', () => {
    const env: Record<string, string | undefined> = {}
    expect(applyInstallDshHome({ env, home: HOME, productDir: '.acme-harness', probe: mustNotProbe }))
      .toBe(join(HOME, '.acme-harness'))
    expect(env[DSH_HOME_ENV]).toBe(join(HOME, '.acme-harness'))
  })
})

describe('真磁盘集成（mkdtemp + 默认探测器）', () => {
  const homes: string[] = []

  function makeHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'dsh-home-legacy-'))
    homes.push(home)
    return home
  }

  /** 建一个非空目录（旧/新数据根都按"有内容"判定）。 */
  function populate(path: string): void {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'session.json'), '{}')
  }

  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  it('resolves the product default on a machine with no legacy install', () => {
    const home = makeHome()
    expect(resolveDshHome(undefined, {}, home)).toBe(join(home, PRODUCT_DSH_HOME_DIR))
  })

  it('falls back to a populated legacy directory on upgrade', () => {
    const home = makeHome()
    populate(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    expect(resolveDshHome(undefined, {}, home)).toBe(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
  })

  it('prefers the populated product directory when both carry data', () => {
    const home = makeHome()
    populate(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    populate(join(home, PRODUCT_DSH_HOME_DIR))
    expect(resolveDshHome(undefined, {}, home)).toBe(join(home, PRODUCT_DSH_HOME_DIR))
  })

  it('falls back when the product directory exists but is empty', () => {
    const home = makeHome()
    mkdirSync(join(home, PRODUCT_DSH_HOME_DIR))
    populate(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    expect(resolveDshHome(undefined, {}, home)).toBe(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
  })

  it('treats an empty legacy directory as no legacy install', () => {
    const home = makeHome()
    mkdirSync(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    expect(resolveDshHome(undefined, {}, home)).toBe(join(home, PRODUCT_DSH_HOME_DIR))
  })

  it('treats a legacy *file* as absent (never a data root)', () => {
    const home = makeHome()
    writeFileSync(join(home, LEGACY_PRODUCT_DSH_HOME_DIR), 'not a directory')
    expect(resolveDshHome(undefined, {}, home)).toBe(join(home, PRODUCT_DSH_HOME_DIR))
  })

  it('treats an unreadable legacy location as absent (stat throws ENOTDIR)', () => {
    // 父级是文件时 stat 抛 ENOTDIR：默认探测器必须把"判不清"归为不存在，
    // 而不是把整个启动带崩（回落是便利，不是必须成功的迁移）。
    const home = makeHome()
    const blocker = join(home, 'blocker')
    writeFileSync(blocker, 'x')
    expect(resolveDshHome(undefined, {}, blocker)).toBe(join(blocker, PRODUCT_DSH_HOME_DIR))
  })

  it('counts a legacy directory holding only an empty subdirectory as content', () => {
    // "有内容"= 至少一个目录项（哪怕那一项是空目录）：说明旧客户端已经用它
    // 建过结构，仍然应当延续。
    const home = makeHome()
    mkdirSync(join(home, LEGACY_PRODUCT_DSH_HOME_DIR, 'nested'), { recursive: true })
    expect(resolveDshHome(undefined, {}, home)).toBe(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
  })

  it('only falls back — resolution never creates, copies or deletes paths', () => {
    const home = makeHome()
    populate(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    const before = readdirSync(home).sort()
    resolveDshHome(undefined, {}, home)
    expect(readdirSync(home).sort()).toEqual(before)
    expect(existsSync(join(home, PRODUCT_DSH_HOME_DIR))).toBe(false)
  })

  it('applyInstallDshHome exposes the legacy root to downstream consumers via DSH_HOME', () => {
    const home = makeHome()
    populate(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    const env: Record<string, string | undefined> = {}
    expect(applyInstallDshHome({ env, home })).toBe(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    expect(env[DSH_HOME_ENV]).toBe(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    // 下游消费者（同一 env 映射）看到的是同一个根。
    expect(dshHomeSafe({ env, home })).toBe(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
  })

  it('a channel data root is never redirected, even when a legacy install exists', () => {
    const home = makeHome()
    populate(join(home, LEGACY_PRODUCT_DSH_HOME_DIR))
    expect(applyInstallDshHome({ env: {}, home, productDir: '.acme-harness' })).toBe(join(home, '.acme-harness'))
  })
})