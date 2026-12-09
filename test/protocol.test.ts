/**
 * The vocabulary both sides of the wire share: task ids, task states, modes,
 * and the truncation marker a finished result carries.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RESULT_STATUSES, TASK_MODES, isFileId, truncateResult } from '../src/protocol.ts'

test('a task id is limited to portable characters and never a traversal', () => {
  for (const id of ['a1', 'task-42', '20261201-152001', 'a.b_c-9']) {
    assert.equal(isFileId(id), true, id)
  }
  for (const id of ['', '../escape', '.hidden', 'has space', 'ends.tmp', 'ends.running', 'a/b', '-leading']) {
    assert.equal(isFileId(id), false, id)
  }
})

test('the task modes are the three behaviours the sandbox knows', () => {
  assert.deepEqual([...TASK_MODES], ['read-only', 'edit', 'full-access'])
})

test('a finished task reports one of two terminal states', () => {
  assert.deepEqual([...RESULT_STATUSES], ['done', 'error'])
})

test('truncation keeps the marker inside the budget it reports on', () => {
  const text = 'x'.repeat(500)
  const cut = truncateResult(text, 120)
  assert.ok(cut.length <= 120, `length ${String(cut.length)}`)
  assert.match(cut, /truncated/u)
  assert.match(cut, /380/u)
})

test('text inside the budget is returned untouched', () => {
  assert.equal(truncateResult('short', 120), 'short')
})
