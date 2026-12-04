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
  sandboxModeFor,
  type ApprovalOutcome,
  type ApprovalRequestEvent,
  type QuestionAnswerEvent,
  type QuestionRequestEvent,
  type UserQuestionsWaitSurface,
} from '../src/session-port.ts'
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
      // `runTurn` registers the session listener, the approval waterfall, and
      // the question waterfall; a fake that stored them in one slot would feed
      // one the other's arguments.
      if (name === 'approval/request') {
        approvalListener = handler as unknown as typeof approvalListener
        return () => {}
      }
      if (name === 'user-questions/request') return () => {}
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
 * @param options - the optional `userQuestions` service a timed-wait test drives.
 * @returns the host and its answerers.
 */
function approvalHost(options: { readonly userQuestions?: UserQuestionsWaitSurface } = {}): ControlHost {
  const agent = {
    status: 'idle',
    cancel: () => {},
    session: { append: () => {} },
  }
  const state: {
    sessionListener: ((session: { readonly id: string }, event: unknown) => void) | undefined
    approvalListener:
      | ((request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>)
      | undefined
    questionListener:
      | ((request: QuestionRequestEvent, next: () => Promise<QuestionAnswerEvent>) => Promise<QuestionAnswerEvent>)
      | undefined
  } = { sessionListener: undefined, approvalListener: undefined, questionListener: undefined }
  const controller = {
    async prompt(): Promise<void> {},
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
      if (name === 'approval/request') state.approvalListener = handler as unknown as typeof state.approvalListener
      else if (name === 'user-questions/request') {
        state.questionListener = handler as unknown as typeof state.questionListener
      } else state.sessionListener = handler as unknown as typeof state.sessionListener
      return () => {}
    },
  } as unknown as Context
  return {
    ctx,
    emit(sessionId, event) {
      state.sessionListener?.({ id: sessionId }, event)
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
