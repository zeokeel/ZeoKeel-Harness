/**
 * AUDIT-2026-12-08 C-8：技能内容哈希的目录遍历顺序用 `localeCompare`（依赖进程
 * ICU 默认区域设置）⇒ 区域设置一变，同一棵树算出另一个哈希，所有"大小写/标点
 * 排序随区域而变"的技能批量误判「已本地修改」。
 *
 * 判据：
 *   1. 哈希与 `localeCompare` 的行为无关（把它换成反序，哈希不变）；
 *   2. 旧版（按 localeCompare 排序）写下的基准仍被认作"未修改"，升级不批量判脏。
 *
 * 判别力：遍历改回 localeCompare ⇒ ①红；去掉 isInstalledSkillDirty 的旧基准兼容 ⇒ ②红。
 * 随包同步侧（vendored `skillContentChecksum`）同步改动，两侧等价性仍由
 * `packages/host/enterprise/tests/skill-channel-parity.spec.ts` 对拍。
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeSkillContentHash, isInstalledSkillDirty } from '../src/host/skill-install.ts'

const originalLocaleCompare = String.prototype.localeCompare

afterEach(() => {
  String.prototype.localeCompare = originalLocaleCompare
})

async function buildTree(dir: string): Promise<void> {
  await mkdir(join(dir, 'Scripts'), { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\nname: probe\n---\n\nbody\n')
  await writeFile(join(dir, 'a-b.md'), 'dash\n')
  await writeFile(join(dir, 'aB.md'), 'camel\n')
  await writeFile(join(dir, '.hidden'), 'dot\n')
  await writeFile(join(dir, 'Scripts', 'Zeta.mjs'), 'z\n')
  await writeFile(join(dir, 'Scripts', 'alpha.mjs'), 'a\n')
}

/** 旧算法（localeCompare 排序）的独立复刻：用来造"升级前写下的基准"。 */
function legacyHash(skillDir: string): string {
  const hash = createHash('sha256')
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (prefix === '' && entry.name === '.zeokeel') continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\n`)
        walk(join(dir, entry.name), rel)
      } else if (entry.isFile()) {
        hash.update(`F:${rel}:`)
        hash.update(readFileSync(join(dir, entry.name)))
        hash.update('\n')
      }
    }
  }
  walk(skillDir, '')
  return hash.digest('hex')
}

describe('技能内容哈希的遍历顺序（C-8）', () => {
  it('与 localeCompare 的区域设置行为无关', async () => {
    const root = await mkdtemp(join(tmpdir(), 'zeokeel-hash-order-'))
    try {
      await buildTree(root)
      const before = await computeSkillContentHash(root)
      // 模拟区域设置变化：排序规则整体反过来。
      String.prototype.localeCompare = function (this: string, other: string): number {
        return originalLocaleCompare.call(other, this)
      }
      expect(await computeSkillContentHash(root)).toBe(before)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('旧版按 localeCompare 写下的基准不被判为已修改；真改了内容仍判脏', async () => {
    const root = await mkdtemp(join(tmpdir(), 'zeokeel-hash-order-'))
    try {
      await buildTree(root)
      const legacy = legacyHash(root)
      expect(legacy, 'fixture 必须让两种顺序分叉，否则本用例无判别力').not.toBe(await computeSkillContentHash(root))
      const prov = { appId: 'probe', version: '1', channel: 'market', installedAt: '', archiveChecksum: legacy }
      expect(await isInstalledSkillDirty(root, prov)).toBe(false)
      await writeFile(join(root, 'aB.md'), 'camel EDITED\n')
      expect(await isInstalledSkillDirty(root, prov)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
