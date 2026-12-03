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
      // `runTurn` now registers both the session listener and the approval
      // waterfall; a fake that stored either in the same slot would feed one
      // the other's arguments.
      if (name === 'approval/request') {
        approvalListener = handler as unknown as typeof approvalListener
        return () => {}
      }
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

/** A host whose approval waterfall a test can drive directly. */
interface ApprovalHost {
  readonly ctx: Context
  /** Emit one session event to the listener `runTurn` installed. */
  emit(sessionId: string, event: unknown): void
  /** The registered approval answerer; available once `run` is called. */
  readonly answer: (
    request: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ) => Promise<ApprovalOutcome>
}

/**
 * Build a host that admits a prompt and then waits for the test to emit events.
 * @returns the host and its approval answerer.
 */
function approvalHost(): ApprovalHost {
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
  } = { sessionListener: undefined, approvalListener: undefined }
  const controller = {
    async prompt(): Promise<void> {},
    async resolveAgent(): Promise<ResolveResult> {
      return { agent }
    },
  } as unknown as SessionController
  const ctx = {
    agents: { get: () => agent },
    get: (name: string) => (name === 'sessionController' ? controller : undefined),
    on: (name: string, handler: (...args: never[]) => unknown) => {
      if (name === 'approval/request') state.approvalListener = handler as unknown as typeof state.approvalListener
      else state.sessionListener = handler as unknown as typeof state.sessionListener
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
