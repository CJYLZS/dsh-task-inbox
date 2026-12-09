/**
 * The cancel vocabulary: the four outcomes a cancel can report.
 *
 * A cancel is the only control operation in the protocol, so the set of
 * outcomes is the part a client branches on; the transport itself is a plain
 * HTTP response and needs no document codec.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CANCEL_OUTCOMES, type InboxCancel } from '../src/cancel.ts'

test('every branch a cancel can land in has a name', () => {
  assert.deepEqual([...CANCEL_OUTCOMES], [
    'cancelled_queued',
    'cancelling_running',
    'already_finished',
    'unknown',
  ])
})

test('a cancel request names a task and optionally why', () => {
  const request: InboxCancel = { target: 'task-1', reason: 'superseded by the user' }
  assert.deepEqual(JSON.parse(JSON.stringify(request)), request)
  const bare: InboxCancel = { target: 'task-1' }
  assert.equal('reason' in bare, false)
})
