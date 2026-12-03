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
import { createSessionPort, sandboxModeFor } from '../src/session-port.ts'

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
    session: {
      append(type: string, data: unknown): void {
        appended.push({ type, data })
        order.push(`append:${type}`)
      },
    },
  }
  const state: { resolve: ResolveResult } = { resolve: { agent } }
  let listener: ((session: { readonly id: string }, event: unknown) => void) | undefined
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
    on: (_name: string, handler: (session: { readonly id: string }, event: unknown) => void) => {
      listener = handler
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
    timeoutMs: 5_000,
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
