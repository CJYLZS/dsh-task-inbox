/**
 * Measurement of one conversation's context level.
 *
 * One caliber and one source: every surface reports the session's **next-request
 * estimate**, read from the `contextPressure` projection's `projectedTokens`.
 * The projection answers for a live or a cold session alike ("live or
 * prepared"), so it is the only source that can measure a conversation this
 * process has never woken — which is exactly what a `session` query and a
 * finished task's result need.
 *
 * The next-request estimate — not the provider sample (`pressureTokens`) — is
 * also the figure that follows a compaction: a sample only moves when a request
 * runs, while compaction rewrites the surface.
 *
 * `tokenMeter` remains the fallback for a deployment whose profile has no
 * `sessionQuery` service (or whose projection carries no figure). It is the same
 * question answered from a live session, so it is only possible while a
 * resident Agent exists. Neither service is required: a deployment with both
 * missing gets no numbers, never a guess, and every surface then reports the
 * state alone.
 *
 * Both services are declared locally, structurally, rather than imported: the
 * packages that own them (`@deepseek-ai/dsh-session-query`,
 * `@deepseek-ai/dsh-token-meter`) carry process-level module state, and a
 * second copy loaded at runtime is the silent failure this plugin's import
 * discipline exists to prevent. Type-only imports would still be imports.
 *
 * @module dsh-task-inbox/measure
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** The `contextPressure` projection fields this plugin reads. */
export interface ContextPressureLike {
  /** Provider-reported prompt size of the most recent request. */
  readonly pressureTokens?: number | undefined
  /** What the next request would cost after repricing the current surface. */
  readonly projectedTokens?: number | undefined
  /** Newest recorded route capacity. */
  readonly contextWindow?: number | undefined
}

/**
 * One conversation's context level, in the plugin's own terms.
 *
 * Every field is optional and absent means "not readable", never zero: a
 * caller that receives `undefined` omits the field instead of claiming the
 * conversation is empty.
 */
export interface ContextMeasurement {
  /** Estimated tokens the next request would cost. */
  readonly contextTokens?: number
  /** Upper bound of the routed model's context window. */
  readonly contextWindow?: number
}

/** One session observation lease, reduced to the projections this plugin reads. */
export interface SessionObservationLike extends Disposable {
  /** Projection baseline at the observed cut, when the registry is mounted. */
  readonly projections?: {
    readonly values: {
      readonly contextPressure?: ContextPressureLike | undefined
    }
  } | undefined
}

/** The `sessionQuery` service, reduced to the one read this plugin performs. */
export interface SessionQueryLike {
  /**
   * Observe one session without waking it.
   * @param sessionId - durable session identity.
   * @param options - projection mode and cancellation.
   * @returns a disposable lease over the observation.
   */
  observeSession(
    sessionId: string,
    options: { readonly projectionMode: 'all'; readonly signal?: AbortSignal },
  ): Promise<SessionObservationLike>
}

/** The `tokenMeter` service, reduced to the two reads this plugin performs. */
export interface TokenMeterLike {
  /**
   * Measure the current request pressure of one live session.
   * @param session - session to replay through its durable tail.
   * @returns the detached measurement.
   */
  measure(session: unknown): { readonly totalTokens: number }

  /**
   * Read the newest provider pressure and route capacity of one live session.
   * @param session - session whose committed usage is read.
   * @returns the pressure fields that are known.
   */
  contextPressure(session: unknown): { readonly contextWindow?: number }
}

/** The resident agent a meter is asked about. */
export interface MeteredAgent {
  readonly session: unknown
}

/**
 * Read a measurement out of one `contextPressure` projection.
 *
 * `projectedTokens` is preferred because it follows the surface, including a
 * compaction; `pressureTokens` is only the fallback for a projection that has
 * no repriced figure yet.
 * @param projection - projection value, when the host served one.
 * @returns the measurement, or `undefined` when the projection has no numbers.
 */
export function measurementFromProjection(
  projection: ContextPressureLike | undefined,
): ContextMeasurement | undefined {
  if (projection === undefined) return undefined
  const contextTokens = projection.projectedTokens ?? projection.pressureTokens
  const contextWindow = projection.contextWindow
  if (contextTokens === undefined) {
    return contextWindow === undefined ? undefined : { contextWindow }
  }
  return {
    contextTokens,
    ...contextWindow === undefined ? {} : { contextWindow },
  }
}

/**
 * Read a measurement out of one live token-meter measurement.
 * @param measurement - meter output for the session.
 * @param contextWindow - routed capacity, when known.
 * @returns the measurement.
 */
export function measurementFromMeter(
  measurement: { readonly totalTokens: number },
  contextWindow: number | undefined,
): ContextMeasurement {
  return {
    contextTokens: measurement.totalTokens,
    ...contextWindow === undefined ? {} : { contextWindow },
  }
}

/**
 * Compute how full a context window is, as a three-decimal fraction.
 *
 * Rounded rather than raw because the value travels through a file and a JSON
 * answer, where `0.10000000000000002` would be noise. Absent inputs, or a
 * window that is not a positive number, yield `undefined` instead of a guess:
 * a ratio without a denominator would be a fabricated fact.
 * @param contextTokens - next-request estimate, when known.
 * @param contextWindow - routed capacity, when known.
 * @returns the fraction, or `undefined` when it cannot be computed.
 */
export function contextRatio(
  contextTokens: number | undefined,
  contextWindow: number | undefined,
): number | undefined {
  if (contextTokens === undefined || contextWindow === undefined || contextWindow <= 0) return undefined
  return Math.round((contextTokens / contextWindow) * 1000) / 1000
}

/**
 * Read one exact session's `contextPressure` projection without waking it.
 *
 * The observation is released before returning, so no lease outlives the read.
 * @param ctx - plugin context carrying the optional `sessionQuery` service.
 * @param sessionId - durable session identity.
 * @param signal - cancellation for the read.
 * @returns the measurement, or `undefined` when the projection is unavailable.
 */
export async function readProjectionMeasurement(
  ctx: Context,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ContextMeasurement | undefined> {
  const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
  if (query === undefined) return undefined
  let observation: SessionObservationLike
  try {
    observation = await query.observeSession(sessionId, {
      projectionMode: 'all',
      ...signal === undefined ? {} : { signal },
    })
  } catch {
    // A missing or unreadable projection is a missing number, not a failed task.
    return undefined
  }
  try {
    return measurementFromProjection(observation.projections?.values.contextPressure)
  } finally {
    observation[Symbol.dispose]()
  }
}

/**
 * Read the context level of one session, projection first.
 *
 * The live meter is only consulted when the projection yields no figure and a
 * resident Agent exists — the deployment has no `sessionQuery`, or its
 * projection carried nothing yet. A cold session therefore reads without being
 * woken, and a deployment with neither service gets no numbers at all.
 * @param ctx - plugin context carrying the optional `sessionQuery` and `tokenMeter` services.
 * @param sessionId - durable session identity.
 * @param signal - cancellation for the projection read.
 * @returns the measurement, or `undefined` when neither source has numbers.
 */
export async function measureSession(
  ctx: Context,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ContextMeasurement | undefined> {
  const projected = await readProjectionMeasurement(ctx, sessionId, signal)
  if (projected !== undefined && projected.contextTokens !== undefined) return projected
  const resident = ctx.agents.get(sessionId as SessionId)
  return resident === undefined ? projected : liveContextLevel(ctx, sessionId) ?? projected
}

/**
 * Read one live session's context level synchronously.
 *
 * Only the meter is consulted, because a projection read is a promise and this
 * runs inside a `task` query, whose whole promise to the upstream is that it
 * answers in milliseconds. No live Agent means no number: the caller omits the
 * field rather than waking a conversation to measure it.
 * @param ctx - plugin context carrying the optional `tokenMeter` service.
 * @param sessionId - session identity.
 * @returns the measurement, or `undefined` when the session is not live or has no meter.
 */
export function liveContextLevel(ctx: Context, sessionId: string): ContextMeasurement | undefined {
  const resident = ctx.agents.get(sessionId as SessionId)
  if (resident === undefined) return undefined
  const meter = ctx.get('tokenMeter') as TokenMeterLike | undefined
  if (meter === undefined) return undefined
  try {
    return measurementFromMeter(
      meter.measure(resident.session),
      meter.contextPressure(resident.session).contextWindow,
    )
  } catch {
    // A meter that refuses this session is a missing number, not a failed query.
    return undefined
  }
}
