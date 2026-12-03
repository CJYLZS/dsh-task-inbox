/**
 * The live progress sample: what a `task` query reports while a turn runs.
 *
 * The rules under test are the ones that keep a millisecond query cheap — a
 * bounded history, a per-entry cut, a total budget that drops the oldest first —
 * and the one that keeps it safe: only assistant text is sampled, never a tool
 * argument or a tool result.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PROGRESS_BUFFER_CAPACITY,
  PROGRESS_ENTRY_CHARS,
  PROGRESS_MAX_LIMIT,
  ProgressBuffer,
  type ProgressSnapshotOptions,
} from '../src/progress.ts'

/** Defaults a test overrides one at a time. */
const LIMITS: ProgressSnapshotOptions = { limit: 5, windowSec: 0, maxChars: 2000 }

/**
 * Build a buffer whose clock the test controls.
 * @param startedAt - task start, in epoch milliseconds.
 * @returns the empty buffer.
 */
function buffer(startedAt = 0): ProgressBuffer {
  return new ProgressBuffer(startedAt)
}

test('the newest samples are kept and the rest are counted as omitted', () => {
  const progress = buffer()
  for (let index = 0; index < 8; index += 1) {
    progress.record({ kind: 'text', at: index * 1000, text: `step ${index}` })
  }
  const snapshot = progress.snapshot({ ...LIMITS, now: 8000 })

  assert.deepEqual(snapshot.recent.map(sample => sample.text), ['step 3', 'step 4', 'step 5', 'step 6', 'step 7'])
  assert.deepEqual(snapshot.recent.map(sample => sample.at_sec), [3, 4, 5, 6, 7])
  assert.equal(snapshot.omitted_entries, 3)
  // The invariant an upstream relies on to know how much it did not see.
  assert.equal(snapshot.recent.length + snapshot.omitted_entries, 8)
  assert.equal(snapshot.window_sec, 0)
})

test('a window keeps only what happened inside it', () => {
  const progress = buffer()
  progress.record({ kind: 'text', at: 1000, text: 'old decision' })
  progress.record({ kind: 'text', at: 500_000, text: 'recent decision' })
  progress.record({ kind: 'text', at: 600_000, text: 'latest decision' })

  const windowed = progress.snapshot({ ...LIMITS, windowSec: 300, now: 600_000 })
  assert.deepEqual(windowed.recent.map(sample => sample.text), ['recent decision', 'latest decision'])
  assert.equal(windowed.window_sec, 300)
  // A sample outside the window was not asked for, so it is not "omitted".
  assert.equal(windowed.omitted_entries, 0)
})

test('the window and the entry limit apply together', () => {
  const progress = buffer()
  for (let index = 0; index < 6; index += 1) {
    progress.record({ kind: 'text', at: 400_000 + index * 1000, text: `inside ${index}` })
  }
  progress.record({ kind: 'text', at: 0, text: 'outside' })
  const snapshot = progress.snapshot({ limit: 2, windowSec: 60, maxChars: 2000, now: 405_000 })

  assert.deepEqual(snapshot.recent.map(sample => sample.text), ['inside 4', 'inside 5'])
  assert.equal(snapshot.omitted_entries, 4)
})

test('one long message is cut to the per-entry budget', () => {
  const progress = buffer()
  progress.record({ kind: 'text', at: 0, text: 'x'.repeat(PROGRESS_ENTRY_CHARS * 3) })
  const snapshot = progress.snapshot({ ...LIMITS, now: 0 })

  const text = snapshot.recent[0]?.text ?? ''
  assert.equal(text.length, PROGRESS_ENTRY_CHARS)
  assert.match(text, /\.\.\.|…|\+\d+ chars/u)
})

test('the total budget drops the oldest samples first', () => {
  const progress = buffer()
  progress.record({ kind: 'text', at: 0, text: 'a'.repeat(300) })
  progress.record({ kind: 'text', at: 1000, text: 'b'.repeat(300) })
  progress.record({ kind: 'text', at: 2000, text: 'c'.repeat(300) })
  // Room for two 300-character samples and not a third.
  const snapshot = progress.snapshot({ limit: 20, windowSec: 0, maxChars: 700, now: 3000 })

  assert.deepEqual(snapshot.recent.map(sample => sample.text.slice(0, 1)), ['b', 'c'])
  assert.equal(snapshot.omitted_entries, 1)
  assert.ok(snapshot.recent.reduce((sum, sample) => sum + sample.text.length, 0) <= 700)
})

test('the newest sample is cut rather than dropped when the budget cannot hold it', () => {
  const progress = buffer()
  progress.record({ kind: 'text', at: 0, text: 'y'.repeat(300) })
  const snapshot = progress.snapshot({ limit: 5, windowSec: 0, maxChars: 120, now: 0 })

  assert.equal(snapshot.recent.length, 1)
  assert.equal(snapshot.recent[0]?.text.length, 120)
  assert.equal(snapshot.omitted_entries, 0)
})

test('only assistant text is sampled, never tool traffic', () => {
  const progress = buffer()
  progress.record({ kind: 'tool', at: 500, name: 'run_command' })
  progress.record({ kind: 'text', at: 1000, text: 'The failure is in the retry loop.' })
  progress.record({ kind: 'tool', at: 1500, name: 'read' })
  progress.record({ kind: 'text', at: 2000, text: '' })
  const snapshot = progress.snapshot({ ...LIMITS, now: 3000 })

  assert.deepEqual(snapshot.recent.map(sample => sample.text), ['The failure is in the retry loop.'])
  assert.equal(snapshot.tool_calls, 2)
  assert.equal(snapshot.last_tool, 'read')
  // The empty assistant message is not a sign of life either: counting it would
  // make a turn that only emits tool calls look like it is talking. The last
  // real activity was the `read` call 1.5 s before the snapshot.
  assert.equal(snapshot.last_activity_sec_ago, 2)
})

test('a turn that has called no tool reports none rather than guessing', () => {
  const progress = buffer()
  progress.record({ kind: 'text', at: 1000, text: 'Reading the tree.' })
  const snapshot = progress.snapshot({ ...LIMITS, now: 4000 })

  assert.equal(snapshot.tool_calls, 0)
  assert.equal(snapshot.last_tool, null)
  assert.equal(snapshot.elapsed_sec, 4)
  assert.equal(snapshot.last_activity_sec_ago, 3)
})

test('the session is reported once the dispatcher knows it', () => {
  const progress = buffer()
  const before = progress.snapshot({ ...LIMITS, now: 0 })
  assert.equal(before.session_id, null)

  progress.record({ kind: 'session', sessionId: 'session-3f2a91c4' })
  assert.equal(progress.snapshot({ ...LIMITS, now: 0 }).session_id, 'session-3f2a91c4')
})

test('the history is bounded, so an hour-long turn cannot grow it without limit', () => {
  const progress = buffer()
  for (let index = 0; index < PROGRESS_BUFFER_CAPACITY + 10; index += 1) {
    progress.record({ kind: 'text', at: index * 1000, text: `step ${index}` })
  }
  const snapshot = progress.snapshot({ limit: PROGRESS_MAX_LIMIT, windowSec: 0, maxChars: 2000, now: 100_000 })

  assert.equal(snapshot.recent.at(-1)?.text, `step ${PROGRESS_BUFFER_CAPACITY + 9}`)
  assert.equal(snapshot.recent.length + snapshot.omitted_entries, PROGRESS_BUFFER_CAPACITY)
})

test('the running session is named once the dispatcher reports it', () => {
  const progress = buffer()
  assert.equal(progress.runningSessionId, undefined)
  progress.record({ kind: 'session', sessionId: 'session-3f2a91c4' })
  assert.equal(progress.runningSessionId, 'session-3f2a91c4')
})

test('a supplied context level is reported with its derived fraction', () => {
  const snapshot = buffer().snapshot({
    ...LIMITS,
    now: 0,
    context: { contextTokens: 32000, contextWindow: 128000 },
  })
  assert.equal(snapshot.context_tokens, 32000)
  assert.equal(snapshot.context_window, 128000)
  assert.equal(snapshot.context_ratio, 0.25)
})

test('a context level with no window reports tokens but no fraction', () => {
  const snapshot = buffer().snapshot({ ...LIMITS, now: 0, context: { contextTokens: 900 } })
  assert.equal(snapshot.context_tokens, 900)
  assert.equal('context_window' in snapshot, false)
  assert.equal('context_ratio' in snapshot, false)
})

test('no context source leaves every field out instead of reporting zero', () => {
  const snapshot = buffer().snapshot({ ...LIMITS, now: 0 })
  assert.equal('context_tokens' in snapshot, false)
  assert.equal('context_window' in snapshot, false)
  assert.equal('context_ratio' in snapshot, false)
})
