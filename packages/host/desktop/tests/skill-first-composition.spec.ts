/**
 * Skill-first composition pins (2026-12-07).
 *
 * The routing plugin can only help when the desktop profile actually ships it with
 * the intended defaults, and the model only stops behaving like a coding agent if
 * the deployment persona is replaced. Both facts live in `cordis.patch.yml`, which
 * has no runtime type checking — a later layer can silently replace the whole
 * `system-prompt` config or drop the routing row, and every unit test would stay
 * green because they compose the plugin directly.
 *
 * This file parses the real patch (真 YAML, not a string grep) and pins:
 *  - `system-prompt.personaPrefix` is the business/skill-first persona, not the
 *    upstream `"You are a coding agent …"` sentence;
 *  - `tool-skill.catalogDescriptionMaxLength` is widened so trigger words survive
 *    the upstream catalog truncation;
 *  - the `desktop-skill-routing` row is present with `autoLoad: once` and
 *    `enforce: deny-once` (the two mechanisms this release ships).
 */
import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { describe, expect, it } from 'vitest'

const DESKTOP_PATCH = new URL('../cordis.patch.yml', import.meta.url)

interface PatchEntry {
  id?: unknown
  name?: unknown
  disabled?: unknown
  config?: unknown
  insert?: unknown
}

/** Parse the desktop patch once per test file. */
function readPatch(): { rows: PatchEntry[], inserted: PatchEntry[] } {
  const entries = parseYaml(readFileSync(DESKTOP_PATCH, 'utf8')) as PatchEntry[]
  const rows: PatchEntry[] = []
  const inserted: PatchEntry[] = []
  for (const entry of entries) {
    if (Array.isArray(entry.insert)) {
      for (const candidate of entry.insert) inserted.push(candidate as PatchEntry)
    } else {
      rows.push(entry)
    }
  }
  return { rows, inserted }
}

/** Find one row by id in either the patch rows or the insert list. */
function rowById(rows: readonly PatchEntry[], inserted: readonly PatchEntry[], id: string): PatchEntry | undefined {
  return rows.find(row => row.id === id) ?? inserted.find(row => row.id === id)
}

describe('desktop skill-first composition', () => {
  it('replaces the coding-agent persona with the business skill-first persona', () => {
    const { rows, inserted } = readPatch()
    const row = rowById(rows, inserted, 'system-prompt')
    expect(row).toBeDefined()
    const persona = (row?.config as { personaPrefix?: unknown } | undefined)?.personaPrefix
    expect(typeof persona).toBe('string')
    const text = String(persona)
    expect(text).not.toContain('You are a coding agent')
    expect(text).toContain('企业工作助手')
    // The rule that makes the rest of the release meaningful.
    expect(text).toContain('必须先加载对应技能')
  })

  it('widens the upstream catalog description limit so trigger words survive', () => {
    const { rows, inserted } = readPatch()
    const row = rowById(rows, inserted, 'tool-skill')
    expect(row).toBeDefined()
    const limit = (row?.config as { catalogDescriptionMaxLength?: unknown } | undefined)?.catalogDescriptionMaxLength
    expect(limit).toBe(1000)
  })

  it('ships the routing row with deterministic load and deny defaults', () => {
    const { inserted } = readPatch()
    const row = inserted.find(candidate => candidate.id === 'desktop-skill-routing')
    expect(row).toBeDefined()
    expect(row?.name).toBe('dsh-plugin-desktop/skill-routing')
    const config = row?.config as { autoLoad?: unknown, enforce?: unknown } | undefined
    expect(config?.autoLoad).toBe('once')
    expect(config?.enforce).toBe('deny-once')
  })
})