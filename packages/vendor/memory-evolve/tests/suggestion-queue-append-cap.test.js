/**
 * AUDIT-2026-12-08 C-9：`SuggestionQueue.append` 每追加一条都整文件读 + 原子重写
 * （临时文件 + rename），累计 O(n²)，且队列没有上限（`enqueueSuggestion` 同样无上限）。
 *
 * 判据：
 *   1. 未到上限时 append 原位追加（文件 inode 不变 = 没有整份重写）；
 *   2. append 与 enqueueSuggestion 都受 SUGGESTIONS_MAX 约束，超出时淘汰最旧的。
 *
 * 判别力：append 改回 read+push+write ⇒ 第一条红；去掉任一处上限 ⇒ 第二条红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SuggestionQueue, SUGGESTIONS_MAX } from '../lib/store.js'
import { enqueueSuggestion } from '../lib/review.js'

function tempQueue() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-suggest-cap-'))
  return { dir, queue: new SuggestionQueue(join(dir, 'SUGGESTIONS.jsonl')) }
}

test('C-9: append 原位追加，不整份重写', () => {
  const { dir, queue } = tempQueue()
  try {
    queue.append({ time: 't0', target: 'user', content: 'c0', reason: 'r', cwd: null })
    const inode = statSync(queue.file).ino
    for (let i = 1; i <= 10; i += 1) {
      const outcome = queue.append({ time: `t${i}`, target: 'user', content: `c${i}`, reason: 'r', cwd: null })
      assert.equal(outcome.queued, i + 1)
    }
    assert.equal(statSync(queue.file).ino, inode, 'inode 变化说明走了临时文件 + rename 的整份重写')
    assert.deepEqual(queue.read().map((entry) => entry.content), Array.from({ length: 11 }, (_, i) => `c${i}`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C-9: append 与 enqueueSuggestion 都有上限，淘汰最旧的', () => {
  assert.ok(Number.isInteger(SUGGESTIONS_MAX) && SUGGESTIONS_MAX > 0)
  const { dir, queue } = tempQueue()
  try {
    for (let i = 0; i < SUGGESTIONS_MAX + 5; i += 1) {
      queue.append({ time: `t${i}`, target: 'user', content: `A${String(i).padStart(5, '0')}`, reason: 'r', cwd: null })
    }
    let entries = queue.read()
    assert.equal(entries.length, SUGGESTIONS_MAX)
    assert.equal(entries[0].content, 'A00005', '超出上限时淘汰最旧的条目')

    const outcome = enqueueSuggestion(queue, 'memory', 'B-new-suggestion', 'r', undefined)
    entries = queue.read()
    assert.equal(entries.length, SUGGESTIONS_MAX)
    assert.equal(outcome.queued, SUGGESTIONS_MAX)
    assert.equal(entries.at(-1).content, 'B-new-suggestion')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
