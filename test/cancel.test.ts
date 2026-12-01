/**
 * The cancel channel: one request in, one acknowledgement out.
 *
 * A cancel is the only request that changes what the worker does, which is why
 * it is a channel of its own rather than a third query kind. The refusal paths
 * matter as much as the happy one: an upstream that gets silence waits forever.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatCancelAck, parseCancel, type CancelAck } from '../src/cancel.ts'
import { splitFrontmatter } from '../src/protocol.ts'

/**
 * Read one acknowledgement back into fields and body.
 * @param text - complete acknowledgement contents.
 * @returns its frontmatter fields and parsed JSON body.
 */
function ackOf(text: string): { fields: ReadonlyMap<string, string>; body: unknown } {
  const block = splitFrontmatter(text, 'ack')
  assert.equal('ok' in block, false, 'acknowledgement must carry frontmatter')
  if ('ok' in block) throw new Error(block.error)
  return { fields: block.fields, body: JSON.parse(block.body) }
}

test('a request names the task to abandon and why', () => {
  const parsed = parseCancel('c-1', '---\ntarget: "20261201-152001"\nreason: "superseded by user"\n---\n')
  assert.deepEqual(parsed, {
    ok: true,
    cancel: { id: 'c-1', target: '20261201-152001', reason: 'superseded by user' },
  })
})

test('the reason is optional', () => {
  const parsed = parseCancel('c-1', '---\ntarget: "t-1"\n---\n')
  assert.equal(parsed.ok, true)
  assert.equal(parsed.ok ? parsed.cancel.reason : undefined, '')
})

test('a frontmatter id that contradicts the file name is refused', () => {
  const parsed = parseCancel('c-1', '---\ncancel_id: "c-2"\ntarget: "t-1"\n---\n')
  assert.equal(parsed.ok, false)
  assert.match(parsed.ok ? '' : parsed.error, /does not match file name/u)
})

test('a missing target is refused by name', () => {
  const parsed = parseCancel('c-1', '---\nreason: "why"\n---\n')
  assert.equal(parsed.ok, false)
  assert.match(parsed.ok ? '' : parsed.error, /target is required/u)
})

test('a target that cannot be a file id is refused', () => {
  const parsed = parseCancel('c-1', '---\ntarget: "../escape"\n---\n')
  assert.equal(parsed.ok, false)
  assert.match(parsed.ok ? '' : parsed.error, /must be a task id/u)
})

test('an id that would collide with an acknowledgement is refused', () => {
  const parsed = parseCancel('ack-c-1', '---\ntarget: "t-1"\n---\n')
  assert.equal(parsed.ok, false)
  assert.match(parsed.ok ? '' : parsed.error, /must not start with "ack-"/u)
})

test('a file without frontmatter is refused', () => {
  const parsed = parseCancel('c-1', 'cancel this please\n')
  assert.equal(parsed.ok, false)
  assert.match(parsed.ok ? '' : parsed.error, /must start with a YAML frontmatter block/u)
})

test('an acknowledgement carries the outcome and the patience it expects', () => {
  const ack: CancelAck = {
    cancelId: 'c-1',
    target: 't-1',
    ok: true,
    outcome: 'cancelled_queued',
    worstCaseMs: 1150,
  }
  const { fields, body } = ackOf(formatCancelAck(ack))
  assert.equal(fields.get('cancel_id'), 'c-1')
  assert.equal(fields.get('target'), 't-1')
  assert.equal(fields.get('ok'), 'true')
  assert.equal(fields.get('worst_case_ms'), '1150')
  assert.equal(fields.has('error'), false)
  assert.deepEqual(body, { outcome: 'cancelled_queued' })
})

test('a refusal is acknowledged too, with its reason', () => {
  const ack: CancelAck = {
    cancelId: 'c-1',
    target: '',
    ok: false,
    outcome: 'unknown',
    worstCaseMs: 1150,
    error: 'frontmatter target is required: name the task id to cancel',
  }
  const { fields, body } = ackOf(formatCancelAck(ack))
  assert.equal(fields.get('ok'), 'false')
  assert.match(fields.get('error') ?? '', /target is required/u)
  assert.deepEqual(body, { outcome: 'unknown' })
})

test('a value containing quotes or newlines survives the round trip', () => {
  const { fields } = ackOf(formatCancelAck({
    cancelId: 'c-1',
    target: 't-1',
    ok: false,
    outcome: 'unknown',
    worstCaseMs: 10,
    error: 'a "quoted" reason\nwith a second line',
  }))
  assert.equal(fields.get('error'), 'a "quoted" reason\nwith a second line')
})
