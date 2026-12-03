/**
 * Context measurement: which source answers, what it returns, and what happens
 * when nothing can.
 *
 * The rule these tests pin is the one the three surfaces lean on: the projection
 * is authoritative for a live or a cold session alike, the live meter is only a
 * fallback that needs a resident Agent, and a deployment with neither service
 * gets no numbers rather than a guess.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import {
  contextRatio,
  liveContextLevel,
  measurementFromMeter,
  measurementFromProjection,
  measureSession,
  readProjectionMeasurement,
  type ContextPressureLike,
} from '../src/measure.ts'

/** One fake host, reduced to the two services measurement reads and the Agent it may find. */
interface FakeHost {
  readonly ctx: Context
  /** How many times the meter was consulted. */
  readonly meterReads: () => number
  /** Whether the observation lease was released. */
  readonly disposed: () => number
  /** Signal the fake `observeSession` was called with. */
  readonly signal: () => AbortSignal | undefined
}

/**
 * Build a host with the services a test asks for.
 * @param options - projection, meter, and whether a live Agent exists.
 * @returns the fake host.
 */
function fakeHost(options: {
  readonly projection?: ContextPressureLike | 'throws'
  readonly meter?: { readonly totalTokens: number; readonly contextWindow?: number }
  readonly live?: boolean
  readonly observeError?: Error
}): FakeHost {
  let disposed = 0
  let meterReads = 0
  let seenSignal: AbortSignal | undefined
  const sessionQuery = options.projection === undefined && options.observeError === undefined
    ? undefined
    : {
      async observeSession(_sessionId: string, readOptions: { readonly signal?: AbortSignal }) {
        seenSignal = readOptions.signal
        if (options.observeError !== undefined) throw options.observeError
        if (options.projection === 'throws') throw new Error('projection failed')
        return {
          projections: {
            values: {
              ...(options.projection === undefined ? {} : { contextPressure: options.projection }),
            },
          },
          [Symbol.dispose]: () => { disposed += 1 },
        }
      },
    }
  const meter = options.meter
  const tokenMeter = meter === undefined
    ? undefined
    : {
      measure: () => {
        meterReads += 1
        return { totalTokens: meter.totalTokens }
      },
      contextPressure: () => ({
        ...meter.contextWindow === undefined ? {} : { contextWindow: meter.contextWindow },
      }),
    }
  const agent = { session: { id: 'session-1' } }
  const ctx = {
    get: (name: string) => {
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'tokenMeter') return tokenMeter
      return undefined
    },
    agents: { get: (id: string) => (options.live === true && id === 'session-1' ? agent : undefined) },
  } as unknown as Context
  return {
    ctx,
    meterReads: () => meterReads,
    disposed: () => disposed,
    signal: () => seenSignal,
  }
}

test('the projection prefers the next-request estimate over the provider sample', () => {
  assert.deepEqual(
    measurementFromProjection({ projectedTokens: 4200, pressureTokens: 3900, contextWindow: 128000 }),
    { contextTokens: 4200, contextWindow: 128000 },
  )
})

test('a projection without a repriced figure falls back to the provider sample', () => {
  assert.deepEqual(
    measurementFromProjection({ pressureTokens: 3900, contextWindow: 128000 }),
    { contextTokens: 3900, contextWindow: 128000 },
  )
})

test('a projection with only a window still answers the window', () => {
  assert.deepEqual(measurementFromProjection({ contextWindow: 64000 }), { contextWindow: 64000 })
})

test('an empty or absent projection yields no measurement at all', () => {
  assert.equal(measurementFromProjection({}), undefined)
  assert.equal(measurementFromProjection(undefined), undefined)
})

test('a meter measurement without a window still carries its token count', () => {
  assert.deepEqual(measurementFromMeter({ totalTokens: 900 }, undefined), { contextTokens: 900 })
  assert.deepEqual(measurementFromMeter({ totalTokens: 900 }, 16000), { contextTokens: 900, contextWindow: 16000 })
})

test('the ratio is rounded to three decimals', () => {
  assert.equal(contextRatio(12345, 200000), 0.062)
  assert.equal(contextRatio(50000, 100000), 0.5)
  assert.equal(contextRatio(0, 100000), 0)
})

test('a ratio without a usable denominator is not invented', () => {
  assert.equal(contextRatio(undefined, 100000), undefined)
  assert.equal(contextRatio(1000, undefined), undefined)
  assert.equal(contextRatio(1000, 0), undefined)
})

test('the projection read asks for every projection and releases its lease', async () => {
  const host = fakeHost({ projection: { projectedTokens: 1234, contextWindow: 8000 } })
  const signal = new AbortController().signal
  const measurement = await readProjectionMeasurement(host.ctx, 'session-1', signal)

  assert.deepEqual(measurement, { contextTokens: 1234, contextWindow: 8000 })
  assert.equal(host.signal(), signal)
  assert.equal(host.disposed(), 1)
})

test('a projection that cannot be read is a missing number, not a failure', async () => {
  const host = fakeHost({ projection: 'throws' })
  assert.equal(await readProjectionMeasurement(host.ctx, 'session-1'), undefined)
  assert.equal(host.disposed(), 0)
})

test('an observation that cannot be acquired is not released', async () => {
  const host = fakeHost({ observeError: new Error('session not found') })
  assert.equal(await readProjectionMeasurement(host.ctx, 'session-missing'), undefined)
  assert.equal(host.disposed(), 0)
})

test('a deployment without a query service gets no projection', async () => {
  const host = fakeHost({ meter: { totalTokens: 10 } })
  assert.equal(await readProjectionMeasurement(host.ctx, 'session-1'), undefined)
})

test('the projection answers for a cold session, and the meter is never consulted', async () => {
  const host = fakeHost({
    projection: { projectedTokens: 3000, contextWindow: 32000 },
    meter: { totalTokens: 999 },
    live: false,
  })
  assert.deepEqual(await measureSession(host.ctx, 'session-1'), { contextTokens: 3000, contextWindow: 32000 })
  assert.equal(host.meterReads(), 0)
})

test('the live meter answers when the projection carries no figure', async () => {
  const host = fakeHost({
    projection: { contextWindow: 32000 },
    meter: { totalTokens: 777, contextWindow: 32000 },
    live: true,
  })
  assert.deepEqual(await measureSession(host.ctx, 'session-1'), { contextTokens: 777, contextWindow: 32000 })
  assert.equal(host.meterReads(), 1)
})

test('the meter is not consulted without a resident Agent to measure', async () => {
  const host = fakeHost({ meter: { totalTokens: 777, contextWindow: 32000 }, live: false })
  assert.equal(await measureSession(host.ctx, 'session-1'), undefined)
  assert.equal(host.meterReads(), 0)
})

test('a composition with neither service reports nothing instead of guessing', async () => {
  const host = fakeHost({})
  assert.equal(await measureSession(host.ctx, 'session-1'), undefined)
})

test('the live context level is read synchronously from the Agent meter', () => {
  const host = fakeHost({ meter: { totalTokens: 2048, contextWindow: 65536 }, live: true })
  assert.deepEqual(liveContextLevel(host.ctx, 'session-1'), { contextTokens: 2048, contextWindow: 65536 })
})

test('a conversation with no live Agent has no synchronous level to report', () => {
  const host = fakeHost({ meter: { totalTokens: 2048, contextWindow: 65536 }, live: false })
  assert.equal(liveContextLevel(host.ctx, 'session-1'), undefined)
})

test('a meter that refuses a session leaves the number out', async () => {
  const agent = { session: { id: 'session-1' } }
  const ctx = {
    get: (name: string) => (name === 'tokenMeter'
      ? {
        measure: () => { throw new Error('unreadable session') },
        contextPressure: () => ({}),
      }
      : undefined),
    agents: { get: () => agent },
  } as unknown as Context
  assert.equal(liveContextLevel(ctx, 'session-1'), undefined)
  assert.equal(await measureSession(ctx, 'session-1'), undefined)
})
