/**
 * The routing rule: which conversation runs a task, and what its ending means.
 * A wrong answer here is expensive in both directions — a task sent to a
 * conversation that cannot write its directory, or a failed turn reported as a
 * finished one.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  composePrompt,
  dispatchTask,
  interpret,
  type DispatchOutcome,
  type RunOptions,
  type RunOutcome,
  type SessionPort,
  type SessionStatus,
} from '../src/dispatch.ts'
import type { ProgressEvent } from '../src/progress.ts'
import type { InboxTask } from '../src/protocol.ts'

/** A port that records what the dispatcher asked of it. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly prompts: { sessionId: string; prompt: string; timeoutMs: number; mode: string }[] = []
  readonly statuses = new Map<string, SessionStatus>()
  outcome: RunOutcome = { kind: 'settled', text: 'finished', reason: { kind: 'completed' } }

  /**
   * @param sessionId - session identity.
   * @returns the status this fake was told to report.
   */
  status(sessionId: string): SessionStatus | undefined {
    return this.statuses.get(sessionId)
  }

  /**
   * @param cwd - directory the conversation is created in.
   * @returns a fixed new session id.
   */
  async create(cwd: string): Promise<string> {
    this.created.push(cwd)
    return 'session-new'
  }

  /**
   * @param sessionId - session prompted.
   * @param prompt - model-visible text.
   * @param options - wall clock, cancellation, and the progress sink.
   * @returns the outcome this fake was told to report.
   */
  async run(sessionId: string, prompt: string, options: RunOptions): Promise<RunOutcome> {
    this.prompts.push({ sessionId, prompt, timeoutMs: options.timeoutMs, mode: options.mode })
    options.onProgress({ kind: 'tool', at: 0, name: 'read' })
    return this.outcome
  }
}

/**
 * Build one task.
 * @param overrides - fields to replace.
 * @returns a parsed task.
 */
function task(overrides: Partial<InboxTask> = {}): InboxTask {
  return {
    id: 'a1',
    cwd: 'd:/code/project',
    sessionId: '',
    mode: 'edit',
    timeoutSec: 60,
    body: 'Fix the race.',
    ...overrides,
  }
}

/**
 * Dispatch one task through a progress sink this test can inspect.
 * @param port - fake host.
 * @param target - task to run.
 * @returns the outcome and the facts the dispatcher reported while running it.
 */
async function dispatch(port: FakePort, target: InboxTask): Promise<{ outcome: DispatchOutcome; events: ProgressEvent[] }> {
  const events: ProgressEvent[] = []
  const outcome = await dispatchTask(port, target, {
    signal: new AbortController().signal,
    onProgress: event => { events.push(event) },
  })
  return { outcome, events }
}

test('an empty session id starts a conversation in the task directory', async () => {
  const port = new FakePort()
  const { outcome } = await dispatch(port, task())
  assert.deepEqual(port.created, ['d:/code/project'])
  assert.equal(port.prompts[0]?.sessionId, 'session-new')
  assert.equal(outcome.sessionId, 'session-new')
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.body, 'finished')
})

test('a named idle conversation is continued and nothing is created', async () => {
  const port = new FakePort()
  port.statuses.set('session-abc', 'idle')
  const { outcome } = await dispatch(port, task({ sessionId: 'session-abc' }))
  assert.deepEqual(port.created, [])
  assert.equal(port.prompts[0]?.sessionId, 'session-abc')
  assert.equal(outcome.sessionId, 'session-abc')
})

test('a named conversation inside a turn is refused before anything is admitted', async () => {
  const port = new FakePort()
  port.statuses.set('session-abc', 'running')
  const { outcome, events } = await dispatch(port, task({ sessionId: 'session-abc' }))
  assert.deepEqual(port.prompts, [])
  assert.deepEqual(port.created, [])
  assert.equal(outcome.status, 'error')
  assert.equal(outcome.error, 'session-busy')
  assert.match(outcome.body, /already running another turn/u)
  assert.match(outcome.body, /empty session_id/u)
  // Nothing ran, so there is no session to report progress for: a `task` query
  // answered during this dispatch must not name a conversation as running.
  assert.deepEqual(events, [])
})

test('a cold named conversation is handed to the host to resume', async () => {
  const port = new FakePort()
  const { outcome } = await dispatch(port, task({ sessionId: 'session-cold' }))
  assert.deepEqual(port.created, [])
  assert.equal(port.prompts[0]?.sessionId, 'session-cold')
  assert.equal(outcome.status, 'done')
})

test('the task timeout is what the port is given, in milliseconds', async () => {
  const port = new FakePort()
  await dispatch(port, task({ timeoutSec: 42 }))
  assert.equal(port.prompts[0]?.timeoutMs, 42_000)
})

test('the task mode is handed to the port, which applies it to the session sandbox', async () => {
  for (const mode of ['read-only', 'edit', 'full-access'] as const) {
    const port = new FakePort()
    await dispatch(port, task({ mode }))
    assert.equal(port.prompts[0]?.mode, mode)
  }
})

test('the session is reported before the turn starts, and the port reports into the same sink', async () => {
  const port = new FakePort()
  const { events } = await dispatch(port, task())
  assert.deepEqual(events, [
    { kind: 'session', sessionId: 'session-new' },
    { kind: 'tool', at: 0, name: 'read' },
  ])
})

test('a completed turn is a done result carrying the model text', () => {
  const outcome = interpret('session-a', {
    kind: 'settled',
    text: 'Fixed it.',
    reason: { kind: 'completed' },
  })
  assert.deepEqual(outcome, { sessionId: 'session-a', status: 'done', body: 'Fixed it.' })
})

test('a failed turn reports the model text and the failure message', () => {
  const outcome = interpret('session-a', {
    kind: 'settled',
    text: 'partway',
    reason: { kind: 'error', error: { message: 'provider exploded', code: 'UNKNOWN' } },
  })
  assert.equal(outcome.status, 'error')
  assert.equal(outcome.body, 'partway')
  assert.equal(outcome.error, 'provider exploded')
})

test('an interrupted turn is not reported as success', () => {
  const outcome = interpret('session-a', { kind: 'settled', text: '', reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(outcome.status, 'error')
  assert.match(outcome.error ?? '', /aborted/u)
})

test('a blocked turn is not reported as success', () => {
  const outcome = interpret('session-a', { kind: 'settled', text: '', reason: { kind: 'blocked' } })
  assert.equal(outcome.status, 'error')
})

test('hitting the output ceiling is reported, because the summary is incomplete', () => {
  const outcome = interpret('session-a', { kind: 'settled', text: 'cut off', reason: { kind: 'max-tokens' } })
  assert.equal(outcome.status, 'error')
  assert.match(outcome.error ?? '', /output-token ceiling/u)
})

test('an unrecognized ending is reported instead of assumed successful', () => {
  // A kind this build does not know: `TurnEndReason` is merge-extensible, so a
  // later host may add one and this branch is reachable in production.
  const reason = { kind: 'invented-by-a-later-build' } as never
  const outcome = interpret('session-a', { kind: 'settled', text: 'text', reason })
  assert.equal(outcome.status, 'error')
  assert.match(outcome.error ?? '', /does not recognize/u)
  assert.equal(outcome.body, 'text')
})

test('a timeout says so, and says the conversation may hold unfinished work', () => {
  const outcome = interpret('session-a', { kind: 'timeout' })
  assert.equal(outcome.status, 'timeout')
  assert.match(outcome.body, /exceeded its time limit/u)
  assert.match(outcome.body, /inspect it/u)
})

test('the plugin stopping is an error, not a result', () => {
  const outcome = interpret('session-a', { kind: 'aborted' })
  assert.equal(outcome.status, 'error')
  assert.equal(outcome.error, 'plugin-stopped')
})

test('the prompt names the directory, the mode, and the task body verbatim', () => {
  const prompt = composePrompt(task({ id: 'a1', cwd: 'd:/code/project', mode: 'read-only', body: 'Investigate the login flow.' }))
  assert.match(prompt, /\[task-inbox\] Task a1/u)
  assert.match(prompt, /Working directory: d:\/code\/project/u)
  assert.match(prompt, /read-only/u)
  assert.match(prompt, /do not create, modify, or delete files/u)
  assert.match(prompt, /Investigate the login flow\./u)
  assert.match(prompt, /end with a short summary/u)
})

test('an edit task is told it may change the tree', () => {
  const prompt = composePrompt(task({ mode: 'edit' }))
  assert.match(prompt, /edit — you may create, modify, and delete files/u)
})

test('a full-access task is told the boundary is the machine, not the directory', () => {
  const prompt = composePrompt(task({ mode: 'full-access' }))
  assert.match(prompt, /full-access — you may create, modify, and delete files anywhere this machine allows/u)
  assert.match(prompt, /outside the working directory/u)
  assert.match(prompt, /the user approved this task explicitly/u)
})
