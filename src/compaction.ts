/**
 * The pre-dispatch compaction seam.
 *
 * A task that asks for `compact: true` pays one summarization call before its
 * prompt is admitted, so the conversation it continues starts from a smaller
 * surface. Compaction is a host capability, and on web and desktop
 * compositions it is mounted **inside each agent preset**
 * (`isolate: { compaction: true }`) rather than on the host context, so the
 * service is reachable only through the preset mount that owns the Agent.
 * Headless compositions keep the backend on the host context and have no preset
 * registry, which is why both the Agent's own context and the host context
 * remain fallbacks.
 *
 * The engine is declared locally, structurally, for the same reason every other
 * host service here is: `@deepseek-ai/dsh-compaction` carries process-level
 * module state, and importing it for a type would still be an import.
 *
 * @module dsh-task-inbox/compaction
 */

import type { Context } from '@deepseek-ai/cordis'

/** The agent a compaction backend needs: it owns a context and a session. */
export interface CompactionAgentLike {
  /** Agent-scoped context; a preset-mounted service is reachable from here. */
  readonly ctx: Context
  /** Conversation whose durable history is compacted. */
  readonly session: unknown
}

/** The compaction backend, reduced to the one operation this plugin calls. */
export interface CompactionEngineLike {
  /**
   * Compact one idle agent's history.
   * @param agent - idle agent whose surface is compacted.
   * @param signal - cancellation scoped to this compaction request.
   * @returns the result, or `null` when no safe useful range exists.
   */
  compactNow(agent: CompactionAgentLike, signal: AbortSignal): Promise<unknown | null>
}

/** The preset registry, reduced to the service lookup this plugin needs. */
export interface AgentPresetsLike {
  /**
   * Read a service supplied inside an Agent's isolated preset group.
   * @param agent - Agent whose composition is queried.
   * @param name - cordis service name.
   * @returns the service, or `undefined` when the preset provides none.
   */
  serviceFor(agent: { readonly ctx: Context }, name: string): unknown
}

/**
 * Failure text for a composition with no reachable compaction backend.
 *
 * Named after the fix rather than the symptom: a deployment that turned
 * `compact: true` on needs to know which mount is missing, not merely that the
 * task failed.
 */
export const NO_COMPACTION_BACKEND_MESSAGE = 'dsh-task-inbox cannot compact this conversation:'
  + ' no compaction backend is reachable from this composition.'
  + ' Web and desktop bundles mount compaction inside each agent preset'
  + ' (`cordis:group` with `isolate: { compaction: true }`), so mount'
  + ' @deepseek-ai/dsh-compaction-basic in the preset that starts the conversation,'
  + ' or dispatch without compact.'

/**
 * Resolve the compaction backend that owns one conversation's context.
 *
 * The preset mount is consulted first because a web or desktop composition
 * mounts compaction inside the preset that owns the Agent; the Agent's own
 * context and the host context are the headless fallbacks. `undefined` means
 * this composition reaches no backend at all, which is a refusal rather than a
 * reason to admit the prompt uncompacted.
 * @param ctx - plugin context, which sees only the host-plane composition.
 * @param agent - the idle Agent whose surface would be compacted.
 * @returns the backend, or `undefined` when this composition reaches none.
 */
export function compactionFor(ctx: Context, agent: CompactionAgentLike | undefined): CompactionEngineLike | undefined {
  if (agent !== undefined) {
    const presets = ctx.get('agentPresets') as AgentPresetsLike | undefined
    const scoped = presets?.serviceFor(agent, 'compaction') as CompactionEngineLike | undefined
    if (scoped !== undefined) return scoped
  }
  const onAgent = agent === undefined ? undefined : agent.ctx.get('compaction') as CompactionEngineLike | undefined
  return onAgent ?? (ctx.get('compaction') as CompactionEngineLike | undefined)
}
