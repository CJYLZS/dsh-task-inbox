/**
 * The queue is the reason two tasks cannot interleave their instructions: it is
 * strictly serial and refuses a duplicate identity.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TaskQueue } from '../src/queue.ts'
import type { InboxTask } from '../src/protocol.ts'

/**
 * Build one task with a distinguishing id.
 * @param id - task id.
 * @returns a minimal parsed task.
 */
function task(id: string): InboxTask {
  return { id, cwd: '/work', sessionId: '', mode: 'read-only', timeoutSec: 60, body: 'do it' }
}

test('tasks leave in the order they arrived', () => {
  const queue = new TaskQueue()
  queue.enqueue(task('first'))
  queue.enqueue(task('second'))
  assert.equal(queue.size, 2)
  assert.equal(queue.dequeue()?.id, 'first')
  assert.equal(queue.dequeue()?.id, 'second')
  assert.equal(queue.dequeue(), undefined)
})

test('a duplicate id is refused rather than queued twice', () => {
  const queue = new TaskQueue()
  assert.equal(queue.enqueue(task('a')), true)
  assert.equal(queue.enqueue(task('a')), false)
  assert.equal(queue.size, 1)
})

test('an id can be queued again once it has been taken', () => {
  const queue = new TaskQueue()
  queue.enqueue(task('a'))
  queue.dequeue()
  assert.equal(queue.enqueue(task('a')), true)
})

test('clearing drops everything and leaves the queue usable', () => {
  const queue = new TaskQueue()
  queue.enqueue(task('a'))
  queue.clear()
  assert.equal(queue.size, 0)
  assert.equal(queue.has('a'), false)
  assert.equal(queue.enqueue(task('a')), true)
})

test('a waiting task can be taken out by identity, for the cancel channel', () => {
  const queue = new TaskQueue()
  queue.enqueue(task('first'))
  queue.enqueue(task('second'))
  assert.equal(queue.remove('first')?.id, 'first')
  assert.equal(queue.has('first'), false)
  assert.deepEqual(queue.waitingIds(), ['second'])
  assert.deepEqual(queue.dequeue()?.id, 'second')
})

test('removing a task that is not waiting reports nothing', () => {
  const queue = new TaskQueue()
  queue.enqueue(task('first'))
  assert.equal(queue.remove('second'), undefined)
  assert.deepEqual(queue.waitingIds(), ['first'])
})

test('a task removed for cancellation can be queued again', () => {
  const queue = new TaskQueue()
  queue.enqueue(task('a'))
  queue.remove('a')
  assert.equal(queue.enqueue(task('a')), true)
})
