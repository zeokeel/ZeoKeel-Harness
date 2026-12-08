/**
 * AUDIT-2026-12-08 C-8（vendored 侧）：`skillContentChecksum` 的遍历顺序不得依赖
 * `localeCompare`（进程 ICU 默认区域设置）。与企业侧 `computeSkillContentHash`
 * 同步改为码点序；两侧等价性由 enterprise 的 skill-channel-parity.spec.ts 对拍，
 * 旧基准兼容由 capability-center 的 skill-content-hash-order.spec.ts 钉住。
 *
 * 判别力：遍历改回 localeCompare ⇒ 本用例红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skillContentChecksum, syncBuiltinSkills } from '../lib/coi/skills-sync.js'
import { normalizeSkillManifestBytes } from '../lib/skill-manifest.js'

/** 修复前的算法（localeCompare 排序）独立复刻：造"升级前写下的基准"。 */
function legacyChecksum(skillDir) {
  const hash = createHash('sha256')
  const walk = (dir, prefix) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (prefix === '' && entry.name === '.zeokeel') continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\n`)
        walk(join(dir, entry.name), rel)
      } else if (entry.isFile()) {
        hash.update(`F:${rel}:`)
        const bytes = readFileSync(join(dir, entry.name))
        hash.update(rel === 'SKILL.md' ? normalizeSkillManifestBytes(bytes) : bytes)
        hash.update('\n')
      }
    }
  }
  walk(skillDir, '')
  return hash.digest('hex')
}

const NAME = 'memory-consolidate'

function seedPluginSkill(pluginSkills, xVersion) {
  mkdirSync(join(pluginSkills, NAME), { recursive: true })
  writeFileSync(join(pluginSkills, NAME, 'SKILL.md'), `---\nname: ${NAME}\ndescription: bundled\nx-version: ${xVersion}\n---\n# v${xVersion}\n`)
  writeFileSync(join(pluginSkills, NAME, 'a-b.md'), `dash v${xVersion}\n`)
  writeFileSync(join(pluginSkills, NAME, 'aB.md'), `camel v${xVersion}\n`)
}

test('C-8: 修复前（localeCompare 顺序）写下的基准仍认作未修改，随包升版照常 synced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-checksum-legacy-'))
  try {
    const pluginSkills = join(dir, 'plugin-skills')
    const userSkills = join(dir, 'skills')
    seedPluginSkill(pluginSkills, 1)
    syncBuiltinSkills(pluginSkills, userSkills)
    const installed = join(userSkills, NAME)
    const legacy = legacyChecksum(installed)
    assert.notEqual(legacy, skillContentChecksum(installed), 'fixture 必须让两种顺序分叉')
    const provFile = join(installed, '.zeokeel', 'release.json')
    const prov = JSON.parse(readFileSync(provFile, 'utf8'))
    writeFileSync(provFile, JSON.stringify({ ...prov, archiveChecksum: legacy }))

    seedPluginSkill(pluginSkills, 2)
    const entry = syncBuiltinSkills(pluginSkills, userSkills).find((r) => r.name === NAME)
    assert.equal(entry.action, 'synced', '旧基准不得让未改过的随包技能被拒收')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C-8: skillContentChecksum 与 localeCompare 的区域设置行为无关', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-checksum-order-'))
  const original = String.prototype.localeCompare
  try {
    mkdirSync(join(root, 'Scripts'))
    writeFileSync(join(root, 'SKILL.md'), '---\nname: probe\n---\n\nbody\n')
    writeFileSync(join(root, 'a-b.md'), 'dash\n')
    writeFileSync(join(root, 'aB.md'), 'camel\n')
    writeFileSync(join(root, 'Scripts', 'Zeta.mjs'), 'z\n')
    writeFileSync(join(root, 'Scripts', 'alpha.mjs'), 'a\n')
    const before = skillContentChecksum(root)
    String.prototype.localeCompare = function (other) { return original.call(other, this) }
    assert.equal(skillContentChecksum(root), before)
  } finally {
    String.prototype.localeCompare = original
    rmSync(root, { recursive: true, force: true })
  }
})
