/**
 * The host port's sandbox control: which policy a task mode maps onto, and that
 * the mode is recorded on the session *before* the prompt is admitted.
 *
 * Ordering is the point of these tests. The host folds the mode from the
 * session log when it checks a capability call, so an event appended after
 * admission would let the turn's first writes through under the previous
 * policy — the one mistake this feature exists to prevent.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type { RunOptions, RunOutcome } from '../src/dispatch.ts'
import type { TaskMode } from '../src/protocol.ts'
import {
  APPROVAL_TOOL_ARGUMENTS_CHARS,
  createSessionPort,
  extractToolHint,
  sandboxModeFor,
  type ApprovalOutcome,
  type ApprovalRequestEvent,
  type QuestionAnswerEvent,
  type QuestionRequestEvent,
  type UserQuestionsWaitSurface,
} from '../src/session-port.ts'
import { PROGRESS_TOOL_HINT_CHARS, type ProgressEvent } from '../src/progress.ts'
/** One `session.append` call the fake agent recorded. */
interface Appended {
  readonly type: string
  readonly data: unknown
}

/** What the fake controller's `resolveAgent` returns. */
type ResolveResult = { readonly agent: unknown } | { readonly error: Error }

/** A host reduced to what `runTurn` touches, with the call order recorded. */
interface FakeHost {
  readonly ctx: Context
  /** Every append and the prompt, in the order they happened. */
  readonly order: string[]
  /** Every event appended to the fake session. */
  readonly appended: Appended[]
  /** What the fake controller's `resolveAgent` returns. */
  resolve: ResolveResult
}

/**
 * Build a host whose controller settles the turn it is given.
 * @param live - whether `ctx.agents.get` finds the session already live.
 * @returns the host.
 */
function fakeHost(live: boolean): FakeHost {
  const appended: Appended[] = []
  const order: string[] = []
  const agent = {
    status: 'idle',
    cancel: () => {},
    session: {
      append(type: string, data: unknown): void {
        appended.push({ type, data })
        order.push(`append:${type}`)
      },
    },
  }
  const state: { resolve: ResolveResult } = { resolve: { agent } }
  let listener: ((session: { readonly id: string }, event: unknown) => void) | undefined
  let approvalListener:
    | ((request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>)
    | undefined
  const controller = {
    async prompt(): Promise<void> {
      order.push('prompt')
      listener?.({ id: 'session-1' }, { type: 'turn/start', data: { turn: 1 } })
      listener?.({ id: 'session-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    },
    async resolveAgent(): Promise<ResolveResult> {
      order.push('resolve')
      return state.resolve
    },
  } as unknown as SessionController
  const ctx = {
    agents: { get: () => (live ? agent : undefined) },
    get: (name: string) => (name === 'sessionController' ? controller : undefined),
    on: (name: string, handler: (...args: never[]) => unknown) => {
      // `runTurn` registers the session listener, the streaming telemetry, the
      // approval waterfall, and the question waterfall; a fake that stored them
      // in one slot would feed one the other's arguments.
      if (name === 'approval/request') {
        approvalListener = handler as unknown as typeof approvalListener
        return () => {}
      }
      if (name === 'user-questions/request') return () => {}
      // Streaming telemetry is not what these tests drive; the slots it would
      // need belong to the hosts that test it.
      if (name === 'agent/assistant-stream' || name === 'agent/request-error') return () => {}
      listener = handler as unknown as typeof listener
      return () => {}
    },
  } as unknown as Context
  return {
    ctx,
    order,
    appended,
    get resolve(): ResolveResult {
      return state.resolve
    },
    set resolve(value: ResolveResult) {
      state.resolve = value
    },
  }
}

/**
 * Run one prompt through the port.
 * @param host - fake host.
 * @param mode - task mode to apply.
 * @returns how the turn ended.
 */
async function run(host: FakeHost, mode: TaskMode): Promise<RunOutcome> {
  const options: RunOptions = {
    mode,
    signal: new AbortController().signal,
    onProgress: () => {},
  }
  return createSessionPort(host.ctx).run('session-1', 'work order', options)
}

test('every task mode maps onto the sandbox mode the host enforces', () => {
  assert.equal(sandboxModeFor('read-only'), 'read-only')
  assert.equal(sandboxModeFor('edit'), 'workspace-write')
  assert.equal(sandboxModeFor('full-access'), 'danger-full-access')
})

test('a live session records its sandbox mode before the prompt is admitted', async () => {
  const host = fakeHost(true)
  const outcome = await run(host, 'edit')
  assert.equal(outcome.kind, 'settled')
  assert.deepEqual(host.order, ['append:sandbox/mode', 'prompt'])
  assert.deepEqual(host.appended, [{ type: 'sandbox/mode', data: { mode: 'workspace-write' } }])
})

test('a cold session is resolved first, so the event lands in the log that will run the turn', async () => {
  const host = fakeHost(false)
  await run(host, 'read-only')
  assert.deepEqual(host.order, ['resolve', 'append:sandbox/mode', 'prompt'])
  assert.deepEqual(host.appended, [{ type: 'sandbox/mode', data: { mode: 'read-only' } }])
})

test('a full-access task reaches the session as danger-full-access', async () => {
  const host = fakeHost(true)
  await run(host, 'full-access')
  assert.deepEqual(host.appended, [{ type: 'sandbox/mode', data: { mode: 'danger-full-access' } }])
})

test('a session that cannot be resumed fails before the prompt, not after it', async () => {
  const host = fakeHost(false)
  host.resolve = { error: new Error('session/not-found') }
  await assert.rejects(run(host, 'edit'), /could not resume session/u)
  assert.deepEqual(host.order, ['resolve'])
})

/** A host whose approval and question waterfalls a test can drive directly. */
interface ControlHost {
  readonly ctx: Context
  /** Emit one session event to the listener `runTurn` installed. */
  emit(sessionId: string, event: unknown): void
  /** Publish one assistant-stream frame, as the loop would. */
  stream(payload: unknown): void
  /** Run the request-error waterfall the way the loop does. */
  requestError(payload: unknown, next: () => Promise<unknown>): Promise<unknown>
  /** Whether both streaming telemetry listeners are still installed. */
  readonly telemetryListening: boolean
  /** The registered approval answerer; available once `run` is called. */
  readonly answer: (
    request: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ) => Promise<ApprovalOutcome>
  /** The registered question answerer; available once `run` is called. */
  readonly answerQuestion: (
    request: QuestionRequestEvent,
    next: () => Promise<QuestionAnswerEvent>,
  ) => Promise<QuestionAnswerEvent>
}

/**
 * Build a host that admits a prompt and then waits for the test to emit events.
 * @param options - the services and failures a test drives.
 * @returns the host and its answerers.
 */
function approvalHost(options: {
  readonly userQuestions?: UserQuestionsWaitSurface
  readonly promptFails?: boolean
} = {}): ControlHost {
  const agent = {
    status: 'idle',
    cancel: () => {},
    session: { append: () => {} },
  }
  const state: {
    sessionListener: ((session: { readonly id: string }, event: unknown) => void) | undefined
    streamListener: ((payload: unknown) => void) | undefined
    requestErrorListener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    approvalListener:
      | ((request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>)
      | undefined
    questionListener:
      | ((request: QuestionRequestEvent, next: () => Promise<QuestionAnswerEvent>) => Promise<QuestionAnswerEvent>)
      | undefined
  } = {
    sessionListener: undefined,
    streamListener: undefined,
    requestErrorListener: undefined,
    approvalListener: undefined,
    questionListener: undefined,
  }
  const controller = {
    async prompt(): Promise<void> {
      if (options.promptFails === true) throw new Error('prompt refused')
    },
    async resolveAgent(): Promise<ResolveResult> {
      return { agent }
    },
  } as unknown as SessionController
  const ctx = {
    agents: { get: () => agent },
    get: (name: string) => {
      if (name === 'sessionController') return controller
      if (name === 'userQuestions') return options.userQuestions
      return undefined
    },
    on: (name: string, handler: (...args: never[]) => unknown) => {
      if (name === 'approval/request') {
        state.approvalListener = handler as unknown as typeof state.approvalListener
        return () => {}
      }
      if (name === 'user-questions/request') {
        state.questionListener = handler as unknown as typeof state.questionListener
        return () => {}
      }
      if (name === 'agent/assistant-stream') {
        state.streamListener = handler as unknown as typeof state.streamListener
        // A disposer that clears its own slot is what lets a test prove the
        // listener was released, which `ctx.on` does for the real host.
        return () => { state.streamListener = undefined }
      }
      if (name === 'agent/request-error') {
        state.requestErrorListener = handler as unknown as typeof state.requestErrorListener
        return () => { state.requestErrorListener = undefined }
      }
      state.sessionListener = handler as unknown as typeof state.sessionListener
      return () => {}
    },
  } as unknown as Context
  return {
    ctx,
    emit(sessionId, event) {
      state.sessionListener?.({ id: sessionId }, event)
    },
    stream(payload) {
      const handler = state.streamListener
      if (handler === undefined) throw new Error('assistant-stream listener was not registered')
      handler(payload)
    },
    async requestError(payload, next) {
      const handler = state.requestErrorListener
      if (handler === undefined) throw new Error('request-error listener was not registered')
      return await handler(payload, next)
    },
    get telemetryListening() {
      return state.streamListener !== undefined && state.requestErrorListener !== undefined
    },
    get answer() {
      const handler = state.approvalListener
      if (handler === undefined) throw new Error('approval listener was not registered')
      return handler
    },
    get answerQuestion() {
      const handler = state.questionListener
      if (handler === undefined) throw new Error('question listener was not registered')
      return handler
    },
  }
}

/** One approval request as the host would dispatch it. */
function approvalRequest(sessionId: string, overrides: Partial<ApprovalRequestEvent> = {}): ApprovalRequestEvent {
  return {
    agent: { session: { id: sessionId } },
    toolName: 'run_command',
    callId: 'call-1',
    reason: 'writes outside the workspace',
    displayReason: { en: 'Write outside the workspace' },
    ...overrides,
  }
}

/** A base set of run options for approval tests. */
function approvalOptions(onApproval?: RunOptions['onApproval']): RunOptions {
  return {
    mode: 'edit',
    signal: new AbortController().signal,
    onProgress: () => {},
    ...(onApproval === undefined ? {} : { onApproval }),
  }
}

test('an approval for another conversation is delegated untouched', async () => {
  const host = approvalHost()
  let called = 0
  const running = createSessionPort(host.ctx).run('session-1', 'work', approvalOptions(async () => {
    called += 1
    return 'allowed-once'
  }))
  assert.equal(await host.answer(approvalRequest('session-other'), async () => 'rejected'), 'rejected')
  assert.equal(called, 0)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('an approval with no forwarder is delegated to the host answerers', async () => {
  const host = approvalHost()
  const running = createSessionPort(host.ctx).run('session-1', 'work', approvalOptions())
  let nextCalls = 0
  const outcome = await host.answer(approvalRequest('session-1'), async () => {
    nextCalls += 1
    return 'allowed-once'
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(nextCalls, 1)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('the forwarder sees the call arguments and the flattened display reason', async () => {
  const host = approvalHost()
  const seen: { toolArguments?: string; displayReason?: string; toolName: string }[] = []
  const running = createSessionPort(host.ctx).run('session-1', 'work', approvalOptions(async (request) => {
    seen.push(request)
    return 'allowed-once'
  }))
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'call-1', name: 'run_command', arguments: '{"command":"npm test"}' },
  })
  assert.equal(await host.answer(approvalRequest('session-1'), async () => 'rejected'), 'allowed-once')
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.toolName, 'run_command')
  assert.equal(seen[0]?.toolArguments, '{"command":"npm test"}')
  assert.equal(seen[0]?.displayReason, 'Write outside the workspace')
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('long tool arguments are cut to the display budget', async () => {
  const host = approvalHost()
  let length = 0
  let marked = false
  const running = createSessionPort(host.ctx).run('session-1', 'work', approvalOptions(async (request) => {
    length = request.toolArguments?.length ?? 0
    marked = request.toolArguments?.includes('truncated') === true
    return 'allowed-once'
  }))
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'call-1', name: 'run_command', arguments: 'x'.repeat(5000) },
  })
  await host.answer(approvalRequest('session-1'), async () => 'rejected')
  assert.ok(length <= APPROVAL_TOOL_ARGUMENTS_CHARS)
  assert.equal(marked, true)
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('a forwarder that delegates gets the host answerers, not a decision', async () => {
  const host = approvalHost()
  const running = createSessionPort(host.ctx).run('session-1', 'work', approvalOptions(async () => 'delegate'))
  let nextCalls = 0
  const outcome = await host.answer(approvalRequest('session-1'), async () => {
    nextCalls += 1
    return 'rejected'
  })
  assert.equal(outcome, 'rejected')
  assert.equal(nextCalls, 1)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('the host withdrawal settles a pending approval as cancelled', async () => {
  const host = approvalHost()
  const hostRequest = new AbortController()
  let forwarded: AbortSignal | undefined
  const running = createSessionPort(host.ctx).run('session-1', 'work', approvalOptions(async (request) => {
    forwarded = request.signal
    return await new Promise(() => {})
  }))
  const pending = host.answer(approvalRequest('session-1', { signal: hostRequest.signal }), async () => 'rejected')
  hostRequest.abort()
  assert.equal(await pending, 'cancelled')
  assert.equal(forwarded?.aborted, true)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('cancelling the attempt settles a pending approval as cancelled', async () => {
  const host = approvalHost()
  const attempt = new AbortController()
  let forwarded: AbortSignal | undefined
  const running = createSessionPort(host.ctx).run('session-1', 'work', {
    ...approvalOptions(async (request) => {
      forwarded = request.signal
      return await new Promise(() => {})
    }),
    signal: attempt.signal,
  })
  const pending = host.answer(approvalRequest('session-1'), async () => 'rejected')
  attempt.abort('cancelled')
  assert.equal(await pending, 'cancelled')
  assert.equal(forwarded?.aborted, true)
  await running
})

/** One structured question as the host would dispatch it. */
function questionRequest(sessionId: string, overrides: Partial<QuestionRequestEvent> = {}): QuestionRequestEvent {
  return {
    agent: { session: { id: sessionId } },
    questions: [
      {
        id: 'scope',
        header: 'Scope',
        question: 'Which scope?',
        options: [{ label: 'Tool only' }, { label: 'Everywhere' }],
      },
    ],
    ...overrides,
  }
}

/** A base set of run options for question tests. */
function questionOptions(onQuestion?: RunOptions['onQuestion']): RunOptions {
  return {
    mode: 'edit',
    signal: new AbortController().signal,
    onProgress: () => {},
    ...(onQuestion === undefined ? {} : { onQuestion }),
  }
}

/** One answer batch the host could receive. */
const QUESTION_ANSWER: QuestionAnswerEvent = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

/** One `attachWait` call a test records. */
interface WaitClaim {
  readonly agent: unknown
  readonly callId: string
  readonly signal: AbortSignal
}

/**
 * Build a `userQuestions` stand-in whose claim stays open until it is aborted.
 * @param claims - collection the calls are recorded in.
 * @returns the service surface.
 */
function waitSurface(claims: WaitClaim[]): UserQuestionsWaitSurface {
  return {
    attachWait(agent: unknown, callId: string, signal: AbortSignal): AsyncIterable<{ readonly remainingMs: number }> {
      claims.push({ agent, callId, signal })
      return (async function* stream(): AsyncGenerator<{ readonly remainingMs: number }> {
        yield { remainingMs: 1000 }
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
  }
}

test('a question for another conversation is delegated untouched', async () => {
  const host = approvalHost()
  let called = 0
  const running = createSessionPort(host.ctx).run('session-1', 'work', questionOptions(async () => {
    called += 1
    return { kind: 'answered', answers: [{ id: 'scope', selected: [] }] }
  }))
  const answer = await host.answerQuestion(questionRequest('session-other'), async () => QUESTION_ANSWER)
  assert.deepEqual(answer, QUESTION_ANSWER)
  assert.equal(called, 0)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('a question with no forwarder is delegated to the host answerers', async () => {
  const host = approvalHost()
  const running = createSessionPort(host.ctx).run('session-1', 'work', questionOptions())
  let nextCalls = 0
  const answer = await host.answerQuestion(questionRequest('session-1'), async () => {
    nextCalls += 1
    return QUESTION_ANSWER
  })
  assert.deepEqual(answer, QUESTION_ANSWER)
  assert.equal(nextCalls, 1)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('the forwarder sees the batch and its answer reaches the host', async () => {
  const host = approvalHost()
  const seen: { ids: string[]; callId?: string; timed?: boolean }[] = []
  const running = createSessionPort(host.ctx).run('session-1', 'work', questionOptions(async (request) => {
    seen.push({
      ids: request.questions.map(question => question.id),
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.timed === undefined ? {} : { timed: request.timed }),
    })
    return { kind: 'answered', answers: QUESTION_ANSWER.answers }
  }))
  const answer = await host.answerQuestion(
    questionRequest('session-1', { wait: { callId: 'call-9', timed: true } }),
    async () => { throw new Error('the host answerers must not be reached') },
  )
  assert.deepEqual(answer, QUESTION_ANSWER)
  assert.deepEqual(seen, [{ ids: ['scope'], callId: 'call-9', timed: true }])
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('an orchestrator cancel becomes the host ASK_CANCELLED error', async () => {
  const host = approvalHost()
  const running = createSessionPort(host.ctx).run('session-1', 'work', questionOptions(
    async () => ({ kind: 'cancelled', reason: 'the plan changed' }),
  ))
  const rejection = await host.answerQuestion(questionRequest('session-1'), async () => QUESTION_ANSWER)
    .then(() => undefined, (error: unknown) => error)
  assert.equal((rejection as { name?: string }).name, 'UserQuestionError')
  assert.equal((rejection as { code?: string }).code, 'ASK_CANCELLED')
  assert.match((rejection as Error).message, /the plan changed/u)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('abandoning the attempt becomes the host ASK_ABORTED error', async () => {
  const host = approvalHost()
  const attempt = new AbortController()
  let forwarded: AbortSignal | undefined
  const running = createSessionPort(host.ctx).run('session-1', 'work', {
    ...questionOptions(async (request) => {
      forwarded = request.signal
      return await new Promise(() => {})
    }),
    signal: attempt.signal,
  })
  const pending = host.answerQuestion(questionRequest('session-1'), async () => QUESTION_ANSWER)
  attempt.abort('cancelled')
  const rejection = await pending.then(() => undefined, (error: unknown) => error)
  assert.equal(forwarded?.aborted, true)
  assert.equal((rejection as { code?: string }).code, 'ASK_ABORTED')
  await running
})

test('a timed question claims the host wait and releases it once answered', async () => {
  const claims: WaitClaim[] = []
  const host = approvalHost({ userQuestions: waitSurface(claims) })
  const running = createSessionPort(host.ctx).run('session-1', 'work', questionOptions(
    async () => ({ kind: 'answered', answers: QUESTION_ANSWER.answers }),
  ))
  const request = questionRequest('session-1', { wait: { callId: 'call-9', timed: true } })
  const answer = await host.answerQuestion(request, async () => QUESTION_ANSWER)
  assert.deepEqual(answer, QUESTION_ANSWER)
  assert.equal(claims.length, 1)
  assert.equal(claims[0]?.callId, 'call-9')
  assert.equal(claims[0]?.agent, request.agent)
  // The claim is released by the time the host receives its answer, so the
  // countdown this plugin paused never outlives the question.
  assert.equal(claims[0]?.signal.aborted, true)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('a delegated timed question releases its claim before the next answerer runs', async () => {
  const claims: WaitClaim[] = []
  const host = approvalHost({ userQuestions: waitSurface(claims) })
  const running = createSessionPort(host.ctx).run('session-1', 'work', questionOptions(
    async () => ({ kind: 'delegate' }),
  ))
  let releasedAtNext: boolean | undefined
  const answer = await host.answerQuestion(
    questionRequest('session-1', { wait: { callId: 'call-9', timed: true } }),
    async () => {
      releasedAtNext = claims[0]?.signal.aborted
      return QUESTION_ANSWER
    },
  )
  assert.deepEqual(answer, QUESTION_ANSWER)
  assert.equal(releasedAtNext, true)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

test('a blocking question never claims a timed wait', async () => {
  const claims: WaitClaim[] = []
  const host = approvalHost({ userQuestions: waitSurface(claims) })
  const running = createSessionPort(host.ctx).run('session-1', 'work', questionOptions(
    async () => ({ kind: 'answered', answers: QUESTION_ANSWER.answers }),
  ))
  await host.answerQuestion(questionRequest('session-1'), async () => QUESTION_ANSWER)
  assert.deepEqual(claims, [])
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await running
})

/** One fake compaction engine's call, tagged with where the engine was mounted. */
interface CompactCall {
  readonly where: 'presets' | 'agent' | 'host'
  readonly agent: unknown
  readonly signal: AbortSignal
}

/** A host whose compaction mounts and behavior a test controls. */
interface CompactHost {
  readonly ctx: Context
  /** Every append, compaction, and prompt, in order. */
  readonly order: string[]
  /** Every engine call, in order. */
  readonly calls: CompactCall[]
  /** How many prompts were admitted. */
  readonly prompts: () => number
}

/**
 * Build a host with a compaction engine at one or more mounts.
 *
 * `where` lists the mounts that exist. Each installed engine is independent, so
 * a test that names two proves which one the port resolved by looking at the
 * call it recorded.
 * @param options - mounts to install, and what an engine does when it runs.
 * @returns the host.
 */
function compactHost(options: {
  readonly where?: readonly ('presets' | 'agent' | 'host')[]
  readonly behavior?: (signal: AbortSignal) => Promise<unknown | null>
}): CompactHost {
  const order: string[] = []
  const calls: CompactCall[] = []
  const install = (where: CompactCall['where']): unknown => {
    if (options.where?.includes(where) !== true) return undefined
    return {
      async compactNow(agent: unknown, signal: AbortSignal): Promise<unknown | null> {
        order.push(`compact:${where}`)
        calls.push({ where, agent, signal })
        const behavior = options.behavior ?? (async () => ({ compactionId: 'c1' }))
        return await behavior(signal)
      },
    }
  }
  const agent = {
    status: 'idle',
    cancel: () => {},
    session: {
      id: 'session-1',
      append: (type: string): void => { order.push(`append:${type}`) },
    },
    ctx: { get: (name: string) => (name === 'compaction' ? install('agent') : undefined) },
  }
  const presets = {
    serviceFor: (_agent: unknown, name: string) => (name === 'compaction' ? install('presets') : undefined),
  }
  let promptCount = 0
  let listener: ((session: { readonly id: string }, event: unknown) => void) | undefined
  const controller = {
    async prompt(): Promise<void> {
      promptCount += 1
      order.push('prompt')
      listener?.({ id: 'session-1' }, { type: 'turn/start', data: { turn: 1 } })
      listener?.({ id: 'session-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    },
    async resolveAgent(): Promise<{ readonly agent: unknown }> {
      order.push('resolve')
      return { agent }
    },
  } as unknown as SessionController
  const ctx = {
    agents: { get: () => agent },
    get: (name: string) => {
      if (name === 'sessionController') return controller
      if (name === 'agentPresets') return presets
      if (name === 'compaction') return install('host')
      return undefined
    },
    on: (name: string, handler: (...args: never[]) => unknown) => {
      if (name === 'session/event') listener = handler as unknown as typeof listener
      return () => {}
    },
  } as unknown as Context
  return { ctx, order, calls, prompts: () => promptCount }
}

/**
 * Run one task through a host.
 * @param host - fake host.
 * @param options - compaction request and cancellation.
 * @returns how the attempt ended.
 */
function runCompact(
  host: CompactHost,
  options: { readonly compact?: boolean; readonly signal?: AbortSignal } = {},
): Promise<RunOutcome> {
  return createSessionPort(host.ctx).run('session-1', 'work order', {
    mode: 'edit',
    signal: options.signal ?? new AbortController().signal,
    compact: options.compact ?? true,
    onProgress: () => {},
  })
}

test('a compact task with no reachable backend fails before its prompt is admitted', async () => {
  const host = compactHost({ where: [] })
  await assert.rejects(runCompact(host), /no compaction backend is reachable/u)
  assert.deepEqual(host.order, ['append:sandbox/mode'])
  assert.equal(host.prompts(), 0)
})

test('a compaction that returns a result is recorded and the prompt follows it', async () => {
  const host = compactHost({ where: ['presets'] })
  const outcome = await runCompact(host)
  assert.deepEqual(host.order, ['append:sandbox/mode', 'compact:presets', 'prompt'])
  assert.equal(outcome.kind, 'settled')
  if (outcome.kind === 'settled') assert.equal(outcome.compacted, true)
})

test('the preset mount is preferred over the agent context and the host', async () => {
  const host = compactHost({ where: ['presets', 'agent', 'host'] })
  await runCompact(host)
  assert.deepEqual(host.calls.map(call => call.where), ['presets'])
})

test('the agent context answers when no preset mount provides the backend', async () => {
  const host = compactHost({ where: ['agent', 'host'] })
  await runCompact(host)
  assert.deepEqual(host.calls.map(call => call.where), ['agent'])
})

test('the host context remains the headless fallback', async () => {
  const host = compactHost({ where: ['host'] })
  await runCompact(host)
  assert.deepEqual(host.calls.map(call => call.where), ['host'])
})

test('a compaction that finds no safe range still admits the prompt', async () => {
  const host = compactHost({ where: ['host'], behavior: async () => null })
  const outcome = await runCompact(host)
  assert.deepEqual(host.order, ['append:sandbox/mode', 'compact:host', 'prompt'])
  assert.equal(outcome.kind, 'settled')
  if (outcome.kind === 'settled') assert.equal(outcome.compacted, false)
})

test('a compaction that fails reports the reason and admits no prompt', async () => {
  const host = compactHost({
    where: ['host'],
    behavior: async () => { throw new Error('summarizer exhausted its retries') },
  })
  await assert.rejects(runCompact(host), /could not compact session "session-1".*summarizer exhausted/u)
  assert.equal(host.prompts(), 0)
  assert.equal(host.order.includes('prompt'), false)
})

test('a task that did not ask for compaction never consults the backend', async () => {
  const host = compactHost({ where: ['presets', 'agent', 'host'] })
  const outcome = await runCompact(host, { compact: false })
  assert.deepEqual(host.calls, [])
  assert.equal(outcome.kind, 'settled')
  if (outcome.kind === 'settled') assert.equal(outcome.compacted, undefined)
})

test('a compaction abandoned by the attempt settles as a cancel and admits no prompt', async () => {
  const attempt = new AbortController()
  const host = compactHost({
    where: ['host'],
    behavior: async () => {
      attempt.abort('cancelled')
      throw new Error('compaction was aborted')
    },
  })
  const outcome = await runCompact(host, { signal: attempt.signal })
  assert.deepEqual(outcome, { kind: 'aborted', cause: 'cancelled' })
  assert.equal(host.prompts(), 0)
  assert.equal(host.order.includes('prompt'), false)
})

test('the port answers a measurement through the query service and the live meter', async () => {
  const agent = { session: { id: 'session-1' } }
  let disposed = 0
  const ctx = {
    agents: { get: () => agent },
    get: (name: string) => {
      if (name === 'sessionQuery') {
        return {
          async observeSession() {
            return {
              projections: { values: { contextPressure: { projectedTokens: 3000, contextWindow: 32000 } } },
              [Symbol.dispose]: () => { disposed += 1 },
            }
          },
        }
      }
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: 1234 }), contextPressure: () => ({ contextWindow: 32000 }) }
      }
      return undefined
    },
  } as unknown as Context
  const port = createSessionPort(ctx)
  assert.deepEqual(await port.measure?.('session-1'), { contextTokens: 3000, contextWindow: 32000 })
  assert.deepEqual(port.liveContext?.('session-1'), { contextTokens: 1234, contextWindow: 32000 })
  assert.equal(disposed, 1)
})

test('the port lists live conversations in registration order with their context levels', () => {
  const agents = [
    { status: 'running', session: { id: 'session-1', header: { cwd: 'd:/code/a' } } },
    { status: 'idle', session: { id: 'session-2', header: {} } },
  ]
  const ctx = {
    agents: {
      get: (id: string) => agents.find(agent => agent.session.id === id),
      list: () => agents,
    },
    get: (name: string) => (name === 'tokenMeter'
      ? {
        measure: (session: { readonly id: string }) => ({
          totalTokens: session.id === 'session-1' ? 1000 : 200,
        }),
        contextPressure: () => ({ contextWindow: 4000 }),
      }
      : undefined),
  } as unknown as Context
  const port = createSessionPort(ctx)
  assert.deepEqual(port.listSessions?.(), [
    {
      session_id: 'session-1',
      state: 'running',
      cwd: 'd:/code/a',
      context_tokens: 1000,
      context_window: 4000,
      context_ratio: 0.25,
    },
    { session_id: 'session-2', state: 'idle', context_tokens: 200, context_window: 4000, context_ratio: 0.05 },
  ])
})

test('the port lists live conversations without numbers when no meter is mounted', () => {
  const ctx = {
    agents: {
      get: () => undefined,
      list: () => [{ status: 'idle', session: { id: 'session-1', header: { cwd: '/work' } } }],
    },
    get: () => undefined,
  } as unknown as Context
  const port = createSessionPort(ctx)
  assert.deepEqual(port.listSessions?.(), [{ session_id: 'session-1', state: 'idle', cwd: '/work' }])
})

/**
 * Build one process-local assistant-stream payload.
 * @param frame - frame body the loop publishes.
 * @param sessionId - conversation the attempt belongs to.
 * @returns the payload as the loop dispatches it.
 */
function streamPayload(frame: Record<string, unknown>, sessionId = 'session-1'): unknown {
  return { agent: { session: { id: sessionId } }, frame }
}

/**
 * Build one attempt-start frame.
 * @param options - turn, attempt identity, and conversation to name.
 * @returns the payload.
 */
function streamStart(options: { readonly turn?: number; readonly attempt?: string; readonly sessionId?: string } = {}): unknown {
  return streamPayload({
    type: 'start',
    attemptId: options.attempt ?? 'attempt-1',
    revision: 1,
    turn: options.turn ?? 1,
    step: 1,
  }, options.sessionId)
}

/**
 * Build one streamed chunk frame.
 * @param chunk - stream chunk the adapter produced.
 * @param options - attempt identity and conversation to name.
 * @returns the payload.
 */
function streamChunk(
  chunk: Record<string, unknown>,
  options: { readonly attempt?: string; readonly sessionId?: string } = {},
): unknown {
  return streamPayload({
    type: 'chunk',
    attemptId: options.attempt ?? 'attempt-1',
    revision: 1,
    index: 0,
    time: 1,
    chunk,
  }, options.sessionId)
}

/**
 * Build one attempt-end frame.
 * @param options - attempt identity and conversation to name.
 * @returns the payload.
 */
function streamEnd(options: { readonly attempt?: string; readonly sessionId?: string } = {}): unknown {
  return streamPayload({
    type: 'end',
    attemptId: options.attempt ?? 'attempt-1',
    revision: 1,
    index: 1,
    outcome: { kind: 'abandoned' },
  }, options.sessionId)
}

/**
 * Build one failed-request payload.
 * @param sessionId - conversation whose request failed.
 * @returns the payload.
 */
function requestErrorPayload(sessionId: string): unknown {
  return {
    agent: { session: { id: sessionId } },
    turn: 1,
    step: 1,
    provider: 'test',
    failure: { kind: 'transport' },
    retryPolicy: undefined,
    signal: new AbortController().signal,
  }
}

/**
 * Start one task whose progress events the test collects.
 * @param host - fake host.
 * @param events - collector for the facts the port reports.
 * @returns the pending outcome.
 */
function runStreaming(host: ControlHost, events: ProgressEvent[]): Promise<RunOutcome> {
  return createSessionPort(host.ctx).run('session-1', 'work order', {
    mode: 'edit',
    signal: new AbortController().signal,
    onProgress: event => { events.push(event) },
  })
}

/**
 * End the turn the way the loop does.
 * @param host - fake host.
 */
function settleTurn(host: ControlHost): void {
  host.emit('session-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
}

test('a file path hint is the basename, whichever separator the tool used', () => {
  assert.equal(extractToolHint('read', '{"path":"/repo/src/retry.ts"}'), 'retry.ts')
  assert.equal(extractToolHint('read', '{"filePath":"C:\\\\repo\\\\src\\\\retry.ts"}'), 'retry.ts')
  assert.equal(extractToolHint('read', '{"file_path":"./docs/README.md"}'), 'README.md')
  assert.equal(extractToolHint('read', '{"filename":"report.pdf"}'), 'report.pdf')
  assert.equal(extractToolHint('read', '{"file":"C:/repo/a/b.ts"}'), 'b.ts')
  assert.equal(extractToolHint('read', '{"target":"/tmp/out.json"}'), 'out.json')
})

test('a command hint is the first three words, stripped of quotes and newlines', () => {
  assert.equal(extractToolHint('run_command', '{"command":"python -m unittest discover -s tests"}'), 'python -m unittest')
  assert.equal(extractToolHint('bash', '{"command":"git commit -m \\"fix the thing\\""}'), 'git commit -m')
  assert.equal(extractToolHint('pwsh', '{"cmd":"npm\\nrun   build --silent"}'), 'npm run build')
  assert.equal(extractToolHint('run_command', '{"command":"   "}'), undefined)
})

test('a shell tool prefers its command over a path it also carries', () => {
  assert.equal(extractToolHint('run_command', '{"path":"/repo","command":"npm test"}'), 'npm test')
  // The same arguments on a file tool report the file instead.
  assert.equal(extractToolHint('read', '{"path":"/repo/file.ts","command":"odd"}'), 'file.ts')
})

test('search and URL arguments report a compact value', () => {
  assert.equal(extractToolHint('grep', '{"pattern":"  retry\\\\s+loop  "}'), 'retry\\s+loop')
  assert.equal(extractToolHint('web_fetch', '{"url":"https://example.com/a?b=1"}'), 'https://example.com/a?b=1')
})

test('hints are single-line and capped, never a blob', () => {
  const longName = 'x'.repeat(PROGRESS_TOOL_HINT_CHARS + 20)
  const pathHint = extractToolHint('read', JSON.stringify({ path: `/repo/${longName}` }))
  assert.ok(pathHint !== undefined)
  assert.equal(pathHint.length, PROGRESS_TOOL_HINT_CHARS)
  // A basename that does not fit keeps its end, which is the informative part.
  assert.equal(pathHint.startsWith('…'), true)

  const commandHint = extractToolHint('run_command', JSON.stringify({ command: `run ${longName}` }))
  assert.ok(commandHint !== undefined)
  assert.equal(commandHint.length, PROGRESS_TOOL_HINT_CHARS)
  assert.equal(commandHint.includes('\n'), false)
})

test('arguments with nothing safe to quote yield no hint', () => {
  assert.equal(extractToolHint('run_command', 'not json'), undefined)
  assert.equal(extractToolHint('run_command', '[]'), undefined)
  assert.equal(extractToolHint('run_command', 'null'), undefined)
  assert.equal(extractToolHint('run_command', '{}'), undefined)
  assert.equal(extractToolHint('run_command', '{"path":42}'), undefined)
  assert.equal(extractToolHint('run_command', '{"input":"a big blob"}'), undefined)
  assert.equal(extractToolHint('run_command', '{"path":""}'), undefined)
})

test('a tool call forwards a hint about its target, not its arguments', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', {
    type: 'tool/call',
    data: {
      turn: 1,
      step: 1,
      callId: 'call-1',
      name: 'read',
      arguments: '{"path":"/repo/src/retry.ts","secret":"do not forward"}',
    },
  })

  const tools = events.filter(event => event.kind === 'tool')
  assert.equal(tools.length, 1)
  if (tools[0]?.kind === 'tool') {
    assert.equal(tools[0].name, 'read')
    assert.equal(tools[0].hint, 'retry.ts')
  }
  assert.equal(JSON.stringify(events).includes('do not forward'), false)

  settleTurn(host)
  await running
})

test('the first chunk of a call reports its phase and size at once', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.stream(streamStart())
  host.stream(streamChunk({ type: 'text-delta', index: 0, text: 'hello world' }))

  assert.equal(events.length, 2)
  assert.equal(events[0]?.kind, 'phase')
  if (events[0]?.kind === 'phase') assert.equal(events[0].phase, 'waiting_api')
  const streamed = events[1]
  assert.equal(streamed?.kind, 'stream')
  if (streamed?.kind === 'stream') {
    assert.equal(streamed.phase, 'responding')
    assert.equal(streamed.outputChars, 'hello world'.length)
    assert.equal('reasoningChars' in streamed, false)
  }

  settleTurn(host)
  await running
})

test('reasoning, output, and streamed tool arguments are reported separately', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.stream(streamStart())
  host.stream(streamChunk({ type: 'reasoning-delta', index: 0, text: 'pondering' }))
  host.stream(streamChunk({ type: 'text-delta', index: 1, text: 'answer' }))
  host.stream(streamChunk({ type: 'tool-call-delta', index: 2, id: 'call-1', name: 'run_command', argumentsDelta: '{"command":"ls"}' }))

  const streams = events.flatMap(event => event.kind === 'stream' ? [event] : [])
  assert.deepEqual(streams.map(event => event.phase), ['reasoning', 'responding', 'tool_args_streaming'])
  assert.equal(streams[0]?.reasoningChars, 'pondering'.length)
  assert.equal(streams[1]?.outputChars, 'answer'.length)
  assert.equal(streams[2]?.outputChars, '{"command":"ls"}'.length)

  settleTurn(host)
  await running
})

test('fragments inside one phase are coalesced until the call ends', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.stream(streamStart())
  // The first fragment of a call flushes at once: the phase changed from none.
  host.stream(streamChunk({ type: 'reasoning-delta', index: 0, text: 'thinking hard' }))
  // Within the same second and phase, the next fragment waits for the throttle.
  host.stream(streamChunk({ type: 'reasoning-delta', index: 0, text: ' some more' }))
  assert.equal(events.filter(event => event.kind === 'stream').length, 1)

  // The end frame flushes what the throttle held back.
  host.stream(streamEnd())
  const streams = events.flatMap(event => event.kind === 'stream' ? [event] : [])
  assert.equal(streams.length, 2)
  assert.equal(streams[0]?.reasoningChars, 'thinking hard'.length)
  assert.equal(streams[1]?.reasoningChars, ' some more'.length)
  assert.equal(streams[1]?.phase, 'reasoning')

  settleTurn(host)
  await running
})

test('usage forwards the exact counts the provider gave, and nothing else', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.stream(streamStart())
  host.stream(streamChunk({ type: 'reasoning-delta', index: 0, text: 'abcd' }))
  // The pending characters must reach the sink before the exact figures, so the
  // buffer can replace the estimate instead of adding to it.
  host.stream(streamChunk({ type: 'usage', usage: { inputTokens: 100, outputTokens: 40, reasoningTokens: 12 } }))

  assert.deepEqual(events.map(event => event.kind), ['phase', 'stream', 'usage'])
  const usage = events[2]
  assert.equal(usage?.kind, 'usage')
  if (usage?.kind === 'usage') {
    assert.equal(usage.reasoningTokens, 12)
    assert.equal(usage.outputTokens, 40)
    assert.equal('inputTokens' in usage, false)
  }

  // A provider that reports no reasoning count leaves that field off the event.
  host.stream(streamChunk({ type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } }))
  const last = events.at(-1)
  assert.equal(last?.kind, 'usage')
  if (last?.kind === 'usage') {
    assert.equal('reasoningTokens' in last, false)
    assert.equal(last.outputTokens, 2)
  }

  settleTurn(host)
  await running
})

test('a completed tool returns the phase to waiting for the next request', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.emit('session-1', { type: 'tool/result', data: { turn: 1, step: 1, message: {} } })

  assert.equal(events.length, 1)
  assert.equal(events[0]?.kind, 'phase')
  if (events[0]?.kind === 'phase') assert.equal(events[0].phase, 'waiting_api')

  settleTurn(host)
  await running
})

test('a retried request is reported without changing the host decision', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })

  const action = await host.requestError(requestErrorPayload('session-1'), async () => ({ kind: 'retry' }))
  // The host's own recovery is returned untouched: this listener only observes.
  assert.deepEqual(action, { kind: 'retry' })
  const last = events.at(-1)
  assert.equal(last?.kind, 'phase')
  if (last?.kind === 'phase') assert.equal(last.phase, 'retrying_api')

  settleTurn(host)
  await running
})

test('a retry for another conversation is delegated and not reported', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })

  let nextCalls = 0
  const action = await host.requestError(requestErrorPayload('session-other'), async () => {
    nextCalls += 1
    return { kind: 'retry' }
  })
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(nextCalls, 1)
  assert.deepEqual(events, [])

  settleTurn(host)
  await running
})

test('a failure the host does not retry is not reported as retrying', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })

  const action = await host.requestError(requestErrorPayload('session-1'), async () => undefined)
  assert.equal(action, undefined)
  assert.equal(events.some(event => event.kind === 'phase' && event.phase === 'retrying_api'), false)

  settleTurn(host)
  await running
})

test('frames from another conversation, turn, or attempt are ignored', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)

  // Before this attempt's turn starts there is nothing to attribute a frame to.
  host.stream(streamStart())
  assert.deepEqual(events, [])

  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  host.stream(streamStart({ sessionId: 'session-other' }))
  host.stream(streamStart({ turn: 2 }))
  assert.deepEqual(events, [])

  host.stream(streamStart())
  assert.equal(events.length, 1)
  // A chunk of a different model call is not this turn's progress.
  host.stream(streamChunk({ type: 'text-delta', index: 0, text: 'ignored' }, { attempt: 'attempt-2' }))
  host.stream(streamEnd({ attempt: 'attempt-2' }))
  assert.equal(events.length, 1)

  settleTurn(host)
  await running
})

test('the telemetry listeners are released when the turn settles', async () => {
  const host = approvalHost()
  const events: ProgressEvent[] = []
  const running = runStreaming(host, events)
  host.emit('session-1', { type: 'turn/start', data: { turn: 1 } })
  assert.equal(host.telemetryListening, true)

  settleTurn(host)
  await running

  assert.equal(host.telemetryListening, false)
  assert.throws(() => { host.stream(streamStart()) }, /not registered/u)
  await assert.rejects(host.requestError(requestErrorPayload('session-1'), async () => undefined), /not registered/u)
})

test('a failed admission releases the telemetry listeners', async () => {
  const host = approvalHost({ promptFails: true })
  const events: ProgressEvent[] = []
  await assert.rejects(runStreaming(host, events), /prompt refused/u)

  assert.equal(host.telemetryListening, false)
  assert.deepEqual(events, [])
})
