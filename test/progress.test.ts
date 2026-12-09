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
  PROGRESS_RECENT_TOOLS_CAPACITY,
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

test('the phase starts at the provider and follows what the turn is doing', () => {
  const progress = buffer()
  assert.equal(progress.snapshot({ ...LIMITS, now: 0 }).phase, 'waiting_api')

  progress.record({ kind: 'stream', at: 1000, phase: 'reasoning', reasoningChars: 4 })
  assert.equal(progress.snapshot({ ...LIMITS, now: 1000 }).phase, 'reasoning')

  progress.record({ kind: 'stream', at: 2000, phase: 'responding', outputChars: 4 })
  assert.equal(progress.snapshot({ ...LIMITS, now: 2000 }).phase, 'responding')

  progress.record({ kind: 'stream', at: 2500, phase: 'tool_args_streaming', outputChars: 4 })
  assert.equal(progress.snapshot({ ...LIMITS, now: 2500 }).phase, 'tool_args_streaming')

  progress.record({ kind: 'tool', at: 3000, name: 'read' })
  assert.equal(progress.snapshot({ ...LIMITS, now: 3000 }).phase, 'tool_running')

  progress.record({ kind: 'phase', at: 4000, phase: 'retrying_api' })
  assert.equal(progress.snapshot({ ...LIMITS, now: 4000 }).phase, 'retrying_api')
})

test('a streamed chunk proves the turn is alive without carrying any text', () => {
  const progress = buffer()
  progress.record({ kind: 'stream', at: 5000, phase: 'reasoning', reasoningChars: 120 })
  const snapshot = progress.snapshot({ ...LIMITS, now: 9000 })

  assert.equal(snapshot.last_stream_chunk_sec_ago, 4)
  // The heartbeat is also liveness: a long reasoning phase must not look hung.
  assert.equal(snapshot.last_activity_sec_ago, 4)
  // Only the size of the reasoning reached the buffer, never its text.
  assert.deepEqual(snapshot.recent, [])
  assert.equal(snapshot.turn_reasoning_tokens, 30)
})

test('a turn that has not streamed yet reports null, not zero', () => {
  assert.equal(buffer().snapshot({ ...LIMITS, now: 0 }).last_stream_chunk_sec_ago, null)
})

test('a retried request counts as activity, so a retry is not read as a stall', () => {
  const progress = buffer()
  progress.record({ kind: 'phase', at: 5000, phase: 'retrying_api' })
  const snapshot = progress.snapshot({ ...LIMITS, now: 6000 })

  assert.equal(snapshot.phase, 'retrying_api')
  assert.equal(snapshot.last_activity_sec_ago, 1)
  assert.equal(snapshot.last_stream_chunk_sec_ago, null)
})

test('streamed characters estimate tokens until a provider count replaces them', () => {
  const progress = buffer()
  progress.record({ kind: 'stream', at: 0, phase: 'reasoning', reasoningChars: 100 })
  progress.record({ kind: 'stream', at: 0, phase: 'responding', outputChars: 40 })
  const estimated = progress.snapshot({ ...LIMITS, now: 0 })
  assert.equal(estimated.turn_reasoning_tokens, 25)
  assert.equal(estimated.turn_output_tokens, 10)

  // The exact figures describe the call that just streamed, so they replace its
  // estimate instead of being added to it.
  progress.record({ kind: 'usage', at: 1000, reasoningTokens: 60, outputTokens: 12 })
  const exact = progress.snapshot({ ...LIMITS, now: 1000 })
  assert.equal(exact.turn_reasoning_tokens, 60)
  assert.equal(exact.turn_output_tokens, 12)

  // A later call without a provider count still contributes its estimate.
  progress.record({ kind: 'stream', at: 2000, phase: 'reasoning', reasoningChars: 8 })
  const mixed = progress.snapshot({ ...LIMITS, now: 2000 })
  assert.equal(mixed.turn_reasoning_tokens, 62)
  assert.equal(mixed.turn_output_tokens, 12)
})

test('a usage event with one count keeps the estimate for the other side', () => {
  const progress = buffer()
  progress.record({ kind: 'stream', at: 0, phase: 'responding', outputChars: 40 })
  progress.record({ kind: 'usage', at: 1000, reasoningTokens: 7 })
  const snapshot = progress.snapshot({ ...LIMITS, now: 1000 })

  assert.equal(snapshot.turn_reasoning_tokens, 7)
  assert.equal(snapshot.turn_output_tokens, 10)
})

test('the tool trail keeps the newest calls with their hints, oldest first', () => {
  const progress = buffer()
  for (let index = 0; index < PROGRESS_RECENT_TOOLS_CAPACITY + 2; index += 1) {
    progress.record({ kind: 'tool', at: index * 1000, name: `tool-${index}`, hint: `target-${index}` })
  }
  const snapshot = progress.snapshot({ ...LIMITS, now: 10_000 })

  assert.deepEqual(
    snapshot.recent_tools.map(call => call.name),
    ['tool-2', 'tool-3', 'tool-4', 'tool-5', 'tool-6'],
  )
  assert.deepEqual(snapshot.recent_tools.map(call => call.at_sec), [2, 3, 4, 5, 6])
  assert.equal(snapshot.recent_tools.at(-1)?.hint, 'target-6')
  // The trail does not replace the totals a caller may already be reading.
  assert.equal(snapshot.tool_calls, PROGRESS_RECENT_TOOLS_CAPACITY + 2)
  assert.equal(snapshot.last_tool, `tool-${PROGRESS_RECENT_TOOLS_CAPACITY + 1}`)
})

test('a tool call with no safe hint reports no hint field at all', () => {
  const progress = buffer()
  progress.record({ kind: 'tool', at: 0, name: 'run_command' })
  const call = progress.snapshot({ ...LIMITS, now: 0 }).recent_tools[0]

  assert.deepEqual(call, { at_sec: 0, name: 'run_command' })
  assert.equal(call !== undefined && 'hint' in call, false)
})

test('an empty streamed fragment adds no tokens but still proves the stream is open', () => {
  const progress = buffer()
  progress.record({ kind: 'stream', at: 0, phase: 'responding', outputChars: 0 })
  const snapshot = progress.snapshot({ ...LIMITS, now: 5000 })

  assert.equal(snapshot.turn_output_tokens, 0)
  // A chunk arrived even though it carried nothing: the provider is still
  // producing, which is the fact the heartbeat exists to report.
  assert.equal(snapshot.last_stream_chunk_sec_ago, 5)
})
