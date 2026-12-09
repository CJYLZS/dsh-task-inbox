/**
 * The in-memory worker: what it accepts, how it lanes work, and what it reports.
 *
 * Every test drives a fake {@link SessionPort} and nothing else — no directory,
 * no host package — because that is the contract this batch introduces: the
 * orchestration core must be verifiable without a filesystem or a live harness.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CANCELLED_ABORT,
  type ApprovalAnswer,
  type ApprovalRequestInfo,
  type QuestionAnswerResult,
  type QuestionRequestInfo,
  type RunOptions,
  type RunOutcome,
  type SessionPort,
  type SessionStatus,
  type SessionSummary,
} from '../src/dispatch.ts'
import type { ContextMeasurement } from '../src/measure.ts'
import type { ProgressEvent } from '../src/progress.ts'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from '../src/question.ts'
import type { TaskMode } from '../src/protocol.ts'
import {
  DEFAULT_MAX_FINISHED_TASKS,
  WorkerEngine,
  type EngineApprovalDecision,
  type EngineQuestionAction,
  type SubmitTaskInput,
  type SubmitTaskResult,
  type TaskEvent,
  type WorkerEngineConfig,
} from '../src/worker-engine.ts'

/** The permission request shape one fake port can raise mid-turn. */
interface FakeApproval {
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: string
  readonly toolArguments?: string
}

/** The question batch shape one fake port can raise mid-turn. */
interface FakeQuestion {
  readonly questions: readonly AskUserQuestionItem[]
  readonly callId?: string
  readonly timed?: boolean
}

/** A port whose answers each test controls. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly prompts: { sessionId: string; prompt: string }[] = []
  readonly statuses = new Map<string, SessionStatus>()
  /** Facts reported as soon as a turn starts, standing in for session events. */
  readonly emits: ProgressEvent[] = []
  outcome: RunOutcome = { kind: 'settled', text: 'All done.', reason: { kind: 'completed' } }
  /** Whether each admitted turn asked for a pre-dispatch compaction. */
  readonly compactRequests: boolean[] = []
  /** Sessions whose run is held until a test releases it. */
  readonly held = new Set<string>()
  /** When true, every run is held, whatever its session. */
  holdAll = false
  /** When set, the run asks its approval forwarder before it settles. */
  approval: FakeApproval | undefined
  /** Every approval request this fake handed to the worker. */
  readonly approvalRequests: ApprovalRequestInfo[] = []
  /** The answers the worker gave back, in request order. */
  readonly approvalAnswers: ApprovalAnswer[] = []
  /** When set, the run asks its question forwarder before it settles. */
  question: FakeQuestion | undefined
  /** Every question request this fake handed to the worker. */
  readonly questionRequests: QuestionRequestInfo[] = []
  /** The answers the worker gave back, in request order. */
  readonly questionAnswers: QuestionAnswerResult[] = []
  /** What `measure` reports for a finished task; `undefined` means no source. */
  measurement: ContextMeasurement | undefined
  /** What `liveContext` reports while a task runs; `undefined` means no source. */
  live: ContextMeasurement | undefined
  /** Sessions `measure` was asked about, in order. */
  readonly measured: string[] = []
  /** When set, `measure` throws instead of answering. */
  measureThrows = false
  /** What `listSessions` reports; `undefined` means an empty listing. */
  summaries: readonly SessionSummary[] | undefined
  private createdCount = 0
  private readonly releases = new Map<string, (() => void)[]>()

  /**
   * @param sessionId - session identity.
   * @returns the status this fake was told to report.
   */
  status(sessionId: string): SessionStatus | undefined {
    return this.statuses.get(sessionId)
  }

  /**
   * @param cwd - directory the conversation is created in.
   * @returns a fresh session id, so two ephemeral tasks never share one.
   */
  async create(cwd: string): Promise<string> {
    this.created.push(cwd)
    this.createdCount += 1
    return `session-${String(this.createdCount)}`
  }

  /**
   * @param sessionId - session prompted.
   * @param prompt - model-visible text.
   * @param options - sandbox mode, cancellation, and the forwarding sinks.
   * @returns the outcome this fake was told to report, or how the attempt was
   *   abandoned if the worker gave up on it first.
   */
  async run(sessionId: string, prompt: string, options: RunOptions): Promise<RunOutcome> {
    this.prompts.push({ sessionId, prompt })
    this.compactRequests.push(options.compact === true)
    for (const event of this.emits) options.onProgress(event)
    if (this.approval !== undefined && options.onApproval !== undefined) {
      const approvalAbort = new AbortController()
      const stop = (): void => { approvalAbort.abort() }
      if (options.signal.aborted) stop()
      else options.signal.addEventListener('abort', stop, { once: true })
      const info: ApprovalRequestInfo = { ...this.approval, signal: approvalAbort.signal }
      this.approvalRequests.push(info)
      try {
        this.approvalAnswers.push(await options.onApproval(info))
      } finally {
        options.signal.removeEventListener('abort', stop)
      }
    }
    if (this.question !== undefined && options.onQuestion !== undefined) {
      const questionAbort = new AbortController()
      const stop = (): void => { questionAbort.abort() }
      if (options.signal.aborted) stop()
      else options.signal.addEventListener('abort', stop, { once: true })
      const info: QuestionRequestInfo = { ...this.question, signal: questionAbort.signal }
      this.questionRequests.push(info)
      try {
        this.questionAnswers.push(await options.onQuestion(info))
      } finally {
        options.signal.removeEventListener('abort', stop)
      }
    }
    if (this.holdAll || this.held.has(sessionId)) {
      await new Promise<void>((resolve) => {
        const waiting = this.releases.get(sessionId) ?? []
        waiting.push(resolve)
        this.releases.set(sessionId, waiting)
        const stop = (): void => { resolve() }
        if (options.signal.aborted) stop()
        else options.signal.addEventListener('abort', stop, { once: true })
      })
    }
    if (options.signal.aborted) {
      return {
        kind: 'aborted',
        cause: options.signal.reason === CANCELLED_ABORT ? 'cancelled' : 'plugin-stopped',
      }
    }
    return this.outcome
  }

  /**
   * Release one held turn.
   * @param sessionId - session whose turn may finish.
   */
  release(sessionId: string): void {
    this.releases.get(sessionId)?.shift()?.()
  }

  /** Release every held turn. */
  releaseAll(): void {
    for (const sessionId of [...this.releases.keys()]) {
      while ((this.releases.get(sessionId)?.length ?? 0) > 0) this.release(sessionId)
    }
  }

  /**
   * @param sessionId - session asked about.
   * @returns the measurement this fake was told to report.
   */
  async measure(sessionId: string): Promise<ContextMeasurement | undefined> {
    this.measured.push(sessionId)
    if (this.measureThrows) throw new Error('measurement backend failed')
    return this.measurement
  }

  /**
   * @returns the live context level this fake was told to report.
   */
  liveContext(): ContextMeasurement | undefined {
    return this.live
  }

  /**
   * @returns the summaries this fake was told to report.
   */
  listSessions(): readonly SessionSummary[] {
    return this.summaries ?? []
  }
}

/** Problems a test collected instead of printing. */
const warnings: string[] = []

/** Logger that records what it was told. */
const logger = {
  /**
   * @param message - what failed.
   */
  warn(message: string): void {
    warnings.push(message)
  },
}

/** Configuration overrides one test may set. */
interface ConfigOverrides {
  readonly forwardApprovals?: boolean
  readonly forwardQuestions?: boolean
  readonly maxResultChars?: number
  readonly maxProgressChars?: number
  readonly maxFinishedTasks?: number
}

/**
 * Build one engine around a fake port.
 * @param port - host fake.
 * @param overrides - configuration differences from the defaults.
 * @returns the engine.
 */
function engineFor(port: SessionPort, overrides: ConfigOverrides = {}): WorkerEngine {
  const config: WorkerEngineConfig = {
    forwardApprovals: overrides.forwardApprovals ?? true,
    forwardQuestions: overrides.forwardQuestions ?? true,
    maxResultChars: overrides.maxResultChars ?? 2000,
    maxProgressChars: overrides.maxProgressChars ?? 2000,
    ...(overrides.maxFinishedTasks === undefined ? {} : { maxFinishedTasks: overrides.maxFinishedTasks }),
  }
  return new WorkerEngine({ port, config: () => config, logger })
}

/**
 * Submit one task with defaults a test can override.
 * @param engine - worker to submit to.
 * @param overrides - fields to replace.
 * @returns the submission result.
 */
function submit(engine: WorkerEngine, overrides: Partial<SubmitTaskInput> = {}): SubmitTaskResult {
  return engine.submitTask({
    cwd: '/work/project',
    mode: 'edit',
    body: 'Fix the race.',
    ...overrides,
  })
}

/**
 * Wait until one condition holds.
 * @param condition - predicate to poll.
 * @param timeoutMs - how long to wait.
 */
async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * Read the state one submission reported.
 * @param result - submission result.
 * @returns its state, or the refusal code.
 */
function stateOf(result: SubmitTaskResult): string {
  return result.ok ? result.state : `refused:${result.code}`
}

/**
 * Wait until one task holds a cached result.
 * @param engine - worker to poll.
 * @param taskId - task to wait for.
 */
async function waitFinished(engine: WorkerEngine, taskId: string): Promise<void> {
  await waitUntil(() => engine.getTask(taskId).state === 'finished')
}

/**
 * Find the first event of one type in a recorded stream.
 * @param events - recorded events.
 * @param type - event type to find.
 * @returns the event, or `undefined`.
 */
function firstEvent(events: readonly TaskEvent[], type: TaskEvent['type']): TaskEvent | undefined {
  return events.find(event => event.type === type)
}

/** The decisions the looped approval tests drive. */
const APPROVAL_CASES: readonly EngineApprovalDecision[] = ['rejected', 'delegate']

test('a submission is validated before it can reach a lane', () => {
  const port = new FakePort()
  const engine = engineFor(port)

  const relative = submit(engine, { cwd: 'work/project' })
  assert.equal(relative.ok, false)
  if (relative.ok) return
  assert.equal(relative.code, 'invalid_request')
  assert.match(relative.error, /absolute/u)

  assert.equal(submit(engine, { cwd: '' }).ok, false)
  assert.equal(submit(engine, { mode: 'write' as TaskMode }).ok, false)
  assert.equal(submit(engine, { body: '   ' }).ok, false)
  assert.equal(submit(engine, { body: 42 as unknown as string }).ok, false)
  assert.equal(submit(engine, { session_id: 'has space' }).ok, false)
  assert.equal(submit(engine, { compact: 'yes' as unknown as boolean }).ok, false)
  assert.equal(submit(engine, { id: 'bad id!' }).ok, false)
  assert.equal(submit(engine, { id: '' }).ok, false)
  assert.equal(submit(engine, { id: '..' }).ok, false)

  const status = engine.getStatus()
  assert.deepEqual(status.queuedIds, [])
  assert.deepEqual(status.runningIds, [])
  assert.equal(status.stats.submitted, 0)
  assert.deepEqual(port.prompts, [])
})

test('an omitted id is generated and a submitted task reaches the port unchanged', async () => {
  const port = new FakePort()
  const engine = engineFor(port)
  const accepted = submit(engine, { session_id: 's1', compact: true, body: 'Only touch src/a.ts.' })
  assert.equal(accepted.ok, true)
  if (!accepted.ok) return
  assert.match(accepted.taskId, /^t-[0-9a-z]+-[0-9a-f]{8}$/u)
  assert.equal(accepted.state, 'running')
  await waitFinished(engine, accepted.taskId)
  assert.equal(port.prompts.length, 1)
  const prompt = port.prompts[0]?.prompt ?? ''
  assert.match(prompt, /Working directory: \/work\/project/u)
  assert.match(prompt, /Mode: edit/u)
  assert.match(prompt, /Only touch src\/a\.ts\./u)
  assert.deepEqual(port.compactRequests, [true])
})

test('a new conversation is created in the task directory', async () => {
  const port = new FakePort()
  const engine = engineFor(port)
  const accepted = submit(engine, { cwd: '/work/other' })
  assert.equal(accepted.ok, true)
  if (!accepted.ok) return
  await waitFinished(engine, accepted.taskId)
  assert.deepEqual(port.created, ['/work/other'])
  assert.equal(engine.getTask(accepted.taskId).result?.session_id, 'session-1')
})

test('a duplicate task id is refused instead of overwriting live state', async () => {
  const port = new FakePort()
  port.held.add('s1')
  const engine = engineFor(port)

  assert.equal(submit(engine, { id: 'a1', session_id: 's1' }).ok, true)
  const duplicate = submit(engine, { id: 'a1', session_id: 's2' })
  assert.equal(duplicate.ok, false)
  if (duplicate.ok) return
  assert.equal(duplicate.code, 'duplicate_task_id')
  assert.match(duplicate.error, /already queued, running, or finished/u)

  // The first task is still the one running: the refused submission left it alone.
  await waitUntil(() => port.prompts.length === 1)
  assert.deepEqual(engine.getStatus().runningIds, ['a1'])
  assert.deepEqual(engine.getStatus().queuedIds, [])

  port.release('s1')
  await waitFinished(engine, 'a1')
  const afterFinish = submit(engine, { id: 'a1' })
  assert.equal(afterFinish.ok, false)
  if (afterFinish.ok) return
  assert.equal(afterFinish.code, 'duplicate_task_id')
})

test('one conversation runs its tasks serially in arrival order', async () => {
  const port = new FakePort()
  port.holdAll = true
  const engine = engineFor(port)

  const first = submit(engine, { id: 'a1', session_id: 's1', body: 'first' })
  const second = submit(engine, { id: 'b1', session_id: 's1', body: 'second' })
  const third = submit(engine, { id: 'c1', session_id: 's1', body: 'third' })
  assert.equal(stateOf(first), 'running')
  assert.equal(stateOf(second), 'queued')
  assert.equal(stateOf(third), 'queued')
  assert.deepEqual(engine.getStatus().queuedIds, ['b1', 'c1'])

  await waitUntil(() => port.prompts.length === 1)
  assert.deepEqual(engine.getStatus().runningIds, ['a1'])

  port.release('s1')
  await waitUntil(() => port.prompts.length === 2)
  assert.deepEqual(engine.getStatus().runningIds, ['b1'])
  assert.deepEqual(engine.getStatus().queuedIds, ['c1'])

  port.release('s1')
  await waitUntil(() => port.prompts.length === 3)
  assert.deepEqual(engine.getStatus().runningIds, ['c1'])

  port.release('s1')
  await waitUntil(() => engine.getStatus().runningIds.length === 0)
  assert.match(port.prompts[0]?.prompt ?? '', /first/u)
  assert.match(port.prompts[1]?.prompt ?? '', /second/u)
  assert.match(port.prompts[2]?.prompt ?? '', /third/u)
  assert.deepEqual(port.prompts.map(entry => entry.sessionId), ['s1', 's1', 's1'])
  assert.deepEqual(engine.getStatus().queuedIds, [])
})

test('different conversations, and fresh conversations, run concurrently', async () => {
  const port = new FakePort()
  port.holdAll = true
  const engine = engineFor(port)

  submit(engine, { id: 'a1', session_id: 's1' })
  submit(engine, { id: 'b1', session_id: 's2' })
  await waitUntil(() => port.prompts.length === 2)
  assert.deepEqual([...engine.getStatus().runningIds].sort(), ['a1', 'b1'])

  port.releaseAll()
  await waitFinished(engine, 'a1')
  await waitFinished(engine, 'b1')

  // Two tasks with no session_id each open their own conversation, and neither
  // waits behind the other even though both target the same directory.
  submit(engine, { id: 'e1' })
  submit(engine, { id: 'e2' })
  await waitUntil(() => port.prompts.length === 4)
  assert.deepEqual([...engine.getStatus().runningIds].sort(), ['e1', 'e2'])
  const ephemeral = port.prompts.slice(2).map(entry => entry.sessionId)
  assert.equal(new Set(ephemeral).size, 2)

  port.releaseAll()
  await waitFinished(engine, 'e1')
  await waitFinished(engine, 'e2')
})

test('status reports running ids, queued ids, the last result, and counters', async () => {
  const port = new FakePort()
  port.holdAll = true
  const engine = engineFor(port)

  submit(engine, { id: 'a1', session_id: 's1' })
  submit(engine, { id: 'b1', session_id: 's1' })
  await waitUntil(() => port.prompts.length === 1)

  const status = engine.getStatus()
  assert.equal(status.running, 'a1')
  assert.deepEqual(status.runningIds, ['a1'])
  assert.deepEqual(status.queuedIds, ['b1'])
  assert.equal(status.last, undefined)
  assert.deepEqual(status.stats, { submitted: 2, finished: 0, cancelled: 0 })

  port.releaseAll()
  await waitUntil(() => port.prompts.length === 2)
  port.releaseAll()
  await waitFinished(engine, 'b1')
  const finished = engine.getStatus()
  assert.equal(finished.running, undefined)
  assert.deepEqual(finished.runningIds, [])
  assert.deepEqual(finished.queuedIds, [])
  assert.deepEqual(finished.last, { id: 'b1', status: 'done' })
  assert.deepEqual(finished.stats, { submitted: 2, finished: 2, cancelled: 0 })
})

test('a task query answers queued, running, finished, and unknown states', async () => {
  const port = new FakePort()
  port.holdAll = true
  port.live = { contextTokens: 500, contextWindow: 1000 }
  port.measurement = { contextTokens: 900, contextWindow: 1000 }
  port.emits.push(
    { kind: 'text', at: Date.now(), text: 'Reading the failing test.' },
    { kind: 'tool', at: Date.now(), name: 'bash' },
  )
  const engine = engineFor(port)

  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => port.prompts.length === 1)

  const running = engine.getTask('a1')
  assert.equal(running.state, 'running')
  assert.equal(running.result, undefined)
  const progress = running.progress
  assert.ok(progress !== undefined)
  assert.equal(progress.session_id, 's1')
  assert.equal(progress.tool_calls, 1)
  assert.equal(progress.last_tool, 'bash')
  assert.equal(progress.recent.length, 1)
  assert.match(progress.recent[0]?.text ?? '', /failing test/u)
  assert.equal(progress.context_tokens, 500)
  assert.equal(progress.context_window, 1000)
  assert.equal(progress.context_ratio, 0.5)

  // The limit is clamped, not refused: 0 means "the smallest answer", not zero
  // samples, and 999 means the protocol ceiling.
  assert.equal(engine.getTask('a1', { limit: 0 }).progress?.recent.length, 1)
  assert.equal(engine.getTask('a1', { limit: 999 }).progress?.recent.length, 1)
  assert.equal(engine.getTask('a1', { windowSec: -5 }).progress?.window_sec, 0)

  submit(engine, { id: 'b1', session_id: 's1' })
  const queued = engine.getTask('b1')
  assert.deepEqual(queued, { state: 'queued' })

  port.releaseAll()
  await waitFinished(engine, 'a1')
  const finished = engine.getTask('a1')
  assert.equal(finished.state, 'finished')
  assert.equal(finished.progress, undefined)
  assert.equal(finished.result?.status, 'done')
  assert.equal(finished.result?.session_id, 's1')
  assert.equal(finished.result?.cwd, '/work/project')
  assert.equal(finished.result?.body, 'All done.')
  assert.equal(finished.result?.context_tokens, 900)
  assert.equal(finished.result?.context_ratio, 0.9)
  assert.deepEqual(port.measured, ['s1'])

  assert.deepEqual(engine.getTask('never-seen'), { state: 'unknown' })

  // The queued task is still held; let the lane drain so nothing is left behind.
  await waitUntil(() => port.prompts.length === 2)
  port.releaseAll()
  await waitFinished(engine, 'b1')
})

test('a session probe reports live state and measured context, and never fails on a missing meter', async () => {
  const port = new FakePort()
  port.statuses.set('s1', 'idle')
  port.measurement = { contextTokens: 1000, contextWindow: 4000 }
  const engine = engineFor(port)

  assert.deepEqual(await engine.getSession('s1'), {
    session_id: 's1',
    state: 'idle',
    context_tokens: 1000,
    context_window: 4000,
    context_ratio: 0.25,
  })

  port.measurement = undefined
  assert.deepEqual(await engine.getSession('nobody'), { session_id: 'nobody', state: 'cold' })

  port.measurement = { contextTokens: 1000, contextWindow: 4000 }
  port.measureThrows = true
  assert.deepEqual(await engine.getSession('s1'), { session_id: 's1', state: 'idle' })
})

test('a listing is whatever the port can enumerate, and empty when it cannot', () => {
  const port = new FakePort()
  const summaries: readonly SessionSummary[] = [
    { session_id: 's1', state: 'running', cwd: '/work', context_tokens: 10, context_window: 100, context_ratio: 0.1 },
    { session_id: 's2', state: 'idle' },
  ]
  port.summaries = summaries
  const engine = engineFor(port)
  assert.deepEqual(engine.listSessions(), summaries)

  const bare = new WorkerEngine({
    port: { listSessions: undefined } as unknown as SessionPort,
    config: () => ({
      forwardApprovals: true,
      forwardQuestions: true,
      maxResultChars: 100,
      maxProgressChars: 100,
    }),
    logger,
  })
  assert.deepEqual(bare.listSessions(), [])
})

test('cancelling a queued task records a cancelled result and emits it', async () => {
  const port = new FakePort()
  port.holdAll = true
  const engine = engineFor(port)

  submit(engine, { id: 'a1', session_id: 's1' })
  submit(engine, { id: 'b1', session_id: 's1' })
  await waitUntil(() => port.prompts.length === 1)

  const events: TaskEvent[] = []
  engine.subscribeTask('b1', event => { events.push(event) })
  assert.equal(events[0]?.type, 'snapshot')

  const cancelled = engine.cancelTask('b1', 'the plan changed')
  assert.deepEqual(cancelled, { ok: true, outcome: 'cancelled_queued' })

  const view = engine.getTask('b1')
  assert.equal(view.state, 'finished')
  assert.equal(view.result?.status, 'error')
  assert.equal(view.result?.error, 'cancelled')
  assert.equal(view.result?.session_id, 's1')
  assert.equal(view.result?.cwd, '/work/project')
  assert.equal(view.result?.duration_sec, 0)
  assert.match(view.result?.body ?? '', /before it started/u)
  assert.match(view.result?.body ?? '', /Reason: the plan changed/u)

  const finished = firstEvent(events, 'finished')
  assert.ok(finished !== undefined)
  assert.equal(finished.type === 'finished' ? finished.result.taskId : '', 'b1')
  assert.deepEqual(engine.getStatus().queuedIds, [])
  assert.deepEqual(engine.getStatus().runningIds, ['a1'])
  assert.deepEqual(engine.getStatus().stats, { submitted: 2, finished: 1, cancelled: 1 })

  port.releaseAll()
  await waitFinished(engine, 'a1')
})

test('cancelling a running task stops its turn and keeps the reason and the 0-tool-call hint', async () => {
  const port = new FakePort()
  port.holdAll = true
  const engine = engineFor(port)

  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => port.prompts.length === 1)

  const cancelled = engine.cancelTask('a1', 'upstream changed its mind')
  assert.deepEqual(cancelled, { ok: true, outcome: 'cancelling_running' })
  await waitFinished(engine, 'a1')

  const result = engine.getTask('a1').result
  assert.equal(result?.status, 'error')
  assert.equal(result?.error, 'cancelled')
  assert.match(result?.body ?? '', /cancelled this task while it was running/u)
  assert.match(result?.body ?? '', /Reason: upstream changed its mind/u)
  assert.match(result?.body ?? '', /0 tool calls/u)
  assert.equal(engine.getStatus().stats.cancelled, 1)
})

test('a cancelled turn that already called a tool does not claim it called none', async () => {
  const port = new FakePort()
  port.holdAll = true
  port.emits.push({ kind: 'tool', at: Date.now(), name: 'read' })
  const engine = engineFor(port)

  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => port.prompts.length === 1)
  engine.cancelTask('a1')
  await waitFinished(engine, 'a1')

  const body = engine.getTask('a1').result?.body ?? ''
  assert.match(body, /cancelled this task while it was running/u)
  assert.doesNotMatch(body, /0 tool calls/u)
  assert.doesNotMatch(body, /Reason:/u)
})

test('cancelling a finished task reports already_finished and never overwrites the result', async () => {
  const port = new FakePort()
  const engine = engineFor(port)
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitFinished(engine, 'a1')
  const before = engine.getTask('a1').result

  assert.deepEqual(engine.cancelTask('a1', 'too late'), { ok: true, outcome: 'already_finished' })
  assert.deepEqual(engine.getTask('a1').result, before)
  assert.equal(engine.getStatus().stats.cancelled, 0)
})

test('cancelling an unknown task is refused rather than guessed', () => {
  const engine = engineFor(new FakePort())
  const result = engine.cancelTask('never-seen', 'why not')
  assert.equal(result.ok, false)
  assert.equal(result.outcome, 'unknown')
  assert.match(result.error ?? '', /no task or finished result/u)
})

test('a forwarded approval carries its request details and applies the decision', async () => {
  const port = new FakePort()
  port.approval = {
    toolName: 'bash',
    callId: 'call-1',
    reason: 'wants to run the tests',
    displayReason: 'Run the test suite',
    toolArguments: '{"command":"pnpm test"}',
  }
  const engine = engineFor(port)
  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })
  assert.equal(events[0]?.type, 'snapshot')

  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => port.approvalRequests.length === 1)

  const required = firstEvent(events, 'approval_required')
  assert.ok(required !== undefined)
  if (required?.type !== 'approval_required') return
  const payload = required.approval
  assert.equal(payload.taskId, 'a1')
  assert.equal(payload.sessionId, 's1')
  assert.equal(payload.toolName, 'bash')
  assert.equal(payload.callId, 'call-1')
  assert.equal(payload.reason, 'wants to run the tests')
  assert.equal(payload.displayReason, 'Run the test suite')
  assert.equal(payload.toolArguments, '{"command":"pnpm test"}')
  assert.equal(payload.progress.session_id, 's1')
  assert.deepEqual(engine.getPendingApproval(payload.approvalId), payload)

  // The blocked turn is visible through the ordinary task read too.
  const progress = engine.getTask('a1').progress
  assert.equal(progress?.pending_approval?.approval_id, payload.approvalId)

  assert.deepEqual(engine.answerApproval(payload.approvalId, { decision: 'allowed-once' }), {
    ok: true,
    outcome: 'applied',
    taskId: 'a1',
  })
  await waitFinished(engine, 'a1')
  assert.deepEqual(port.approvalAnswers, ['allowed-once'])
  assert.equal(engine.getPendingApproval(payload.approvalId), undefined)
  assert.equal(engine.getTask('a1').progress, undefined)
})

for (const decision of APPROVAL_CASES) {
  test(`an approval decision of ${decision} reaches the host unchanged`, async () => {
    const port = new FakePort()
    port.approval = { toolName: 'bash' }
    const engine = engineFor(port)
    const events: TaskEvent[] = []
    engine.subscribeTask('a1', event => { events.push(event) })
    submit(engine, { id: 'a1', session_id: 's1' })
    await waitUntil(() => port.approvalRequests.length === 1)
    const required = firstEvent(events, 'approval_required')
    assert.ok(required?.type === 'approval_required')
    if (required?.type !== 'approval_required') return
    engine.answerApproval(required.approval.approvalId, { decision })
    await waitFinished(engine, 'a1')
    assert.deepEqual(port.approvalAnswers, [decision])
  })
}

test('an approval answer validates its decision and its id', () => {
  const engine = engineFor(new FakePort())
  const invalid = engine.answerApproval('missing', {
    decision: 'maybe' as unknown as EngineApprovalDecision,
  })
  assert.equal(invalid.ok, false)
  if (invalid.ok) return
  assert.equal(invalid.code, 'invalid_decision')
  assert.match(invalid.error, /allowed-once \| rejected \| delegate/u)

  const missing = engine.answerApproval('missing', { decision: 'rejected' })
  assert.equal(missing.ok, false)
  if (missing.ok) return
  assert.equal(missing.code, 'not_found')
  assert.match(missing.error, /no approval with id/u)
})

test('forwardApprovals: false delegates every request to the host answerers', async () => {
  const port = new FakePort()
  port.approval = { toolName: 'bash' }
  const engine = engineFor(port, { forwardApprovals: false })
  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitFinished(engine, 'a1')
  assert.deepEqual(port.approvalAnswers, ['delegate'])
  assert.equal(firstEvent(events, 'approval_required'), undefined)
})

test('an approval is withdrawn when its turn ends unanswered', async () => {
  const port = new FakePort()
  port.holdAll = true
  port.approval = { toolName: 'bash' }
  const engine = engineFor(port)
  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => port.approvalRequests.length === 1)
  const required = firstEvent(events, 'approval_required')
  assert.ok(required?.type === 'approval_required')
  if (required?.type !== 'approval_required') return
  const approvalId = required.approval.approvalId

  engine.cancelTask('a1', 'no longer needed')
  await waitFinished(engine, 'a1')
  assert.deepEqual(port.approvalAnswers, ['cancelled'])
  assert.equal(engine.getPendingApproval(approvalId), undefined)
})

test('a question batch is validated before it is answered, and a refusal keeps it pending', async () => {
  const port = new FakePort()
  port.question = {
    questions: [
      {
        id: 'which-file',
        question: 'Which file should change?',
        header: 'Target',
        options: [{ label: 'a.ts' }, { label: 'b.ts' }],
      },
    ],
    callId: 'call-2',
    timed: true,
  }
  const engine = engineFor(port)
  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => port.questionRequests.length === 1)

  const required = firstEvent(events, 'question_required')
  assert.ok(required?.type === 'question_required')
  if (required?.type !== 'question_required') return
  const payload = required.question
  assert.equal(payload.taskId, 'a1')
  assert.equal(payload.sessionId, 's1')
  assert.equal(payload.callId, 'call-2')
  assert.equal(payload.timed, true)
  assert.equal(payload.questions.length, 1)
  assert.equal(payload.questions[0]?.id, 'which-file')
  assert.deepEqual(engine.getPendingQuestion(payload.questionId), payload)

  const invalid = engine.answerQuestion(payload.questionId, {
    action: 'answer',
    answers: [{ id: 'unknown-question', selected: [] }],
  })
  assert.equal(invalid.ok, false)
  if (invalid.ok) return
  assert.equal(invalid.code, 'invalid_answers')
  assert.match(invalid.error, /unknown question id/u)
  // The refusal must not withdraw the request: the caller may fix and retry.
  assert.deepEqual(engine.getPendingQuestion(payload.questionId), payload)

  const answers: readonly AskUserQuestionAnswerItem[] = [{ id: 'which-file', selected: ['a.ts'] }]
  assert.deepEqual(engine.answerQuestion(payload.questionId, { action: 'answer', answers }), {
    ok: true,
    outcome: 'answered',
    taskId: 'a1',
  })
  await waitFinished(engine, 'a1')
  assert.deepEqual(port.questionAnswers, [{ kind: 'answered', answers: [{ id: 'which-file', selected: ['a.ts'] }] }])
  assert.equal(engine.getPendingQuestion(payload.questionId), undefined)
})

test('a question can be cancelled or delegated, and an unknown one is refused', async () => {
  const port = new FakePort()
  port.question = { questions: [{ id: 'q1', question: 'Proceed?' }] }
  const engine = engineFor(port)

  submit(engine, { id: 'cancel-me', session_id: 's1' })
  await waitUntil(() => port.questionRequests.length === 1)
  const events: TaskEvent[] = []
  engine.subscribeTask('cancel-me', event => { events.push(event) })
  const required = firstEvent(events, 'snapshot')
  const pendingId = required?.type === 'snapshot' ? required.pendingQuestion?.questionId : undefined
  assert.ok(pendingId !== undefined)
  if (pendingId === undefined) return
  assert.deepEqual(engine.answerQuestion(pendingId, { action: 'cancel', reason: 'not needed' }), {
    ok: true,
    outcome: 'cancelled',
    taskId: 'cancel-me',
  })
  await waitFinished(engine, 'cancel-me')
  assert.deepEqual(port.questionAnswers[0], { kind: 'cancelled', reason: 'not needed' })

  submit(engine, { id: 'delegate-me' })
  await waitUntil(() => port.questionRequests.length === 2)
  const delegated = engine.getStatus().runningIds[0]
  assert.equal(delegated, 'delegate-me')
  const questionId = port.questionRequests[1] === undefined ? undefined : engineQuestionId(engine, 'delegate-me')
  assert.ok(questionId !== undefined)
  if (questionId === undefined) return
  assert.deepEqual(engine.answerQuestion(questionId, { action: 'delegate' }), {
    ok: true,
    outcome: 'delegated',
    taskId: 'delegate-me',
  })
  await waitFinished(engine, 'delegate-me')
  assert.deepEqual(port.questionAnswers[1], { kind: 'delegate' })

  const missing = engine.answerQuestion('missing', { action: 'delegate' })
  assert.equal(missing.ok, false)
  if (missing.ok) return
  assert.equal(missing.code, 'not_found')

  const invalid = engine.answerQuestion('missing', { action: 'maybe' as unknown as EngineQuestionAction })
  assert.equal(invalid.ok, false)
  if (invalid.ok) return
  assert.equal(invalid.code, 'invalid_action')
})

/**
 * Read the pending question id of one running task.
 * @param engine - worker to read.
 * @param taskId - task to read.
 * @returns the id, when one is pending.
 */
function engineQuestionId(engine: WorkerEngine, taskId: string): string | undefined {
  return engine.getTask(taskId).progress?.pending_question?.question_id
}

test('forwardQuestions: false delegates every batch to the host answerers', async () => {
  const port = new FakePort()
  port.question = { questions: [{ id: 'q1', question: 'Proceed?' }] }
  const engine = engineFor(port, { forwardQuestions: false })
  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitFinished(engine, 'a1')
  assert.deepEqual(port.questionAnswers, [{ kind: 'delegate' }])
  assert.equal(firstEvent(events, 'question_required'), undefined)
})

test('an empty question batch is withdrawn rather than forwarded', async () => {
  const port = new FakePort()
  port.question = { questions: [] }
  const engine = engineFor(port)
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitFinished(engine, 'a1')
  const answer = port.questionAnswers[0]
  assert.equal(answer?.kind, 'cancelled')
  assert.match(answer?.kind === 'cancelled' ? answer.reason ?? '' : '', /empty question batch/u)
})

test('finished results are evicted oldest-first at maxFinishedTasks', async () => {
  const engine = engineFor(new FakePort(), { maxFinishedTasks: 2 })
  for (const id of ['a1', 'b1', 'c1']) {
    submit(engine, { id })
    await waitFinished(engine, id)
  }
  assert.equal(engine.getTask('a1').state, 'unknown')
  assert.equal(engine.getTask('b1').state, 'finished')
  assert.equal(engine.getTask('c1').state, 'finished')
  assert.equal(engine.getStatus().stats.finished, 3)

  // One is the floor, not zero: a worker that forgets every result immediately
  // could not answer a client about the task it just ran.
  const smallest = engineFor(new FakePort(), { maxFinishedTasks: 0 })
  submit(smallest, { id: 'd1' })
  await waitFinished(smallest, 'd1')
  submit(smallest, { id: 'e1' })
  await waitFinished(smallest, 'e1')
  assert.equal(smallest.getTask('e1').state, 'finished')
  assert.equal(smallest.getTask('d1').state, 'unknown')
})

test('a result body is cut to the configured budget', async () => {
  const port = new FakePort()
  port.outcome = { kind: 'settled', text: 'x'.repeat(500), reason: { kind: 'completed' } }
  const engine = engineFor(port, { maxResultChars: 60 })
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitFinished(engine, 'a1')
  const body = engine.getTask('a1').result?.body ?? ''
  assert.ok(body.length <= 60)
  assert.match(body, /truncated/u)
})

test('a default finished-result budget is exported for callers that need one', () => {
  assert.equal(DEFAULT_MAX_FINISHED_TASKS, 200)
})

test('subscribing delivers a snapshot immediately and stops after unsubscribe', async () => {
  const port = new FakePort()
  const engine = engineFor(port)
  const events: TaskEvent[] = []
  const unsubscribe = engine.subscribeTask('a1', event => { events.push(event) })
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { type: 'snapshot', taskId: 'a1', state: 'unknown' })

  unsubscribe()
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitFinished(engine, 'a1')
  assert.equal(events.length, 1)
})

test('a subscriber sees progress, the pending request, and the finished result', async () => {
  const port = new FakePort()
  port.holdAll = true
  port.emits.push({ kind: 'text', at: Date.now(), text: 'Looking at the parser.' })
  const engine = engineFor(port)
  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })

  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => events.some(event => event.type === 'progress'
    && event.progress.recent.some(sample => /parser/u.test(sample.text))))
  const progress = events.filter(event => event.type === 'progress').at(-1)
  assert.equal(progress?.type, 'progress')

  port.holdAll = false
  port.releaseAll()
  await waitUntil(() => events.some(event => event.type === 'finished'))
  const finished = events.find(event => event.type === 'finished')
  assert.ok(finished?.type === 'finished')
  if (finished?.type !== 'finished') return
  assert.equal(finished.result.taskId, 'a1')
  assert.equal(finished.result.status, 'done')
})

test('a subscriber for a blocked task gets the pending request in its snapshot', async () => {
  const port = new FakePort()
  port.approval = { toolName: 'bash' }
  const engine = engineFor(port)
  submit(engine, { id: 'a1', session_id: 's1' })
  await waitUntil(() => port.approvalRequests.length === 1)

  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })
  const snapshot = events[0]
  assert.ok(snapshot?.type === 'snapshot')
  if (snapshot?.type !== 'snapshot') return
  assert.equal(snapshot.state, 'running')
  assert.ok(snapshot.pendingApproval !== undefined)
  assert.equal(snapshot.pendingApproval.toolName, 'bash')
  assert.ok(snapshot.progress !== undefined)

  const approvalId = snapshot.pendingApproval.approvalId
  engine.answerApproval(approvalId, { decision: 'rejected' })
  await waitFinished(engine, 'a1')
})

test('stop aborts running turns, drops the queue, withdraws requests, and releases subscribers', async () => {
  const port = new FakePort()
  port.holdAll = true
  port.approval = { toolName: 'bash' }
  const engine = engineFor(port)
  const events: TaskEvent[] = []
  engine.subscribeTask('a1', event => { events.push(event) })

  submit(engine, { id: 'a1', session_id: 's1' })
  submit(engine, { id: 'queued', session_id: 's1' })
  await waitUntil(() => port.approvalRequests.length === 1)
  const required = firstEvent(events, 'approval_required')
  assert.ok(required?.type === 'approval_required')
  if (required?.type !== 'approval_required') return
  const approvalId = required.approval.approvalId

  await engine.stop()

  assert.deepEqual(engine.getStatus().runningIds, [])
  assert.deepEqual(engine.getStatus().queuedIds, [])
  assert.equal(engine.getStatus().stats.finished, 1)
  assert.deepEqual(port.approvalAnswers, ['cancelled'])
  assert.equal(engine.getPendingApproval(approvalId), undefined)

  const result = engine.getTask('a1').result
  assert.equal(result?.status, 'error')
  assert.equal(result?.error, 'plugin-stopped')
  assert.match(result?.body ?? '', /plugin stopped/u)
  // The queued task was dropped, not turned into a result.
  assert.equal(engine.getTask('queued').state, 'unknown')
  // A client still saw the final event: subscribers are released last.
  assert.ok(firstEvent(events, 'finished') !== undefined)

  const delivered = events.length
  submit(engine, { id: 'after-stop', session_id: 's9' })
  await waitFinished(engine, 'after-stop')
  assert.equal(events.length, delivered)
})
