/**
 * The host implementation of {@link SessionPort}.
 *
 * Two host services do the work. `sessionController` is what the GUI itself
 * calls to create a conversation and admit a prompt, so a task gets exactly the
 * preset, model route, and workspace accounting a user's own message would —
 * reimplementing agent creation here would silently produce a conversation
 * without tools. `agents` answers the busy question and owns cancellation.
 *
 * The turn is identified by watching `session/event` from before the prompt is
 * admitted: the first `turn/start` after an idle conversation is the turn this
 * task opened, and its `turn/end` is what settles the attempt. Reading the log
 * afterwards instead would need a durable cut this plugin does not own.
 *
 * The same listener feeds the progress sink: assistant text and tool names go
 * to `options.onProgress` as they are seen, and nothing else does. Keeping the
 * sampling here rather than in the worker is what makes it free — the events
 * are already in hand, so a `task` query costs no extra read of the session log.
 *
 * @module dsh-task-inbox/session-port
 */

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssistantMessage, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
// Type-only: merges `workspaceRegistry` into Context. Resolved at call time so a
// composition without workspaces keeps working.
import type {} from '@deepseek-ai/dsh-workspace'
import {
  CANCELLED_ABORT,
  type AbortCause,
  type ApprovalAnswer,
  type ApprovalRequestInfo,
  type RunOptions,
  type RunOutcome,
  type SessionPort,
  type SessionStatus,
} from './dispatch.ts'
import { NO_COMPACTION_BACKEND_MESSAGE, compactionFor } from './compaction.ts'
import { liveContextLevel, measureSession, type ContextMeasurement } from './measure.ts'
import type { TaskMode } from './protocol.ts'
import { joinParagraphs, truncateText } from './text.ts'

/** Tool calls whose arguments are remembered so an approval can show them. */
export const TOOL_ARGUMENT_CACHE_LIMIT = 50

/** Characters of one tool call's arguments kept for an approval request. */
export const APPROVAL_TOOL_ARGUMENTS_CHARS = 2000

/** Marker appended to arguments cut to the display budget. */
const ARGUMENTS_CUT_MARKER = '\n…[+{removed} chars, truncated]'

/**
 * The outcomes the host's approval seam accepts.
 *
 * Declared locally rather than imported from `@deepseek-ai/dsh-user-approval`:
 * that package owns a service with process-level state, and importing it for a
 * type would still be an import. The values are the host's own closed union.
 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** The agent identity an approval request carries. */
interface ApprovalRequestAgent {
  readonly session: { readonly id: string }
}

/** One permission request as the host dispatches it over `approval/request`. */
export interface ApprovalRequestEvent {
  /** Agent (and thus conversation) the tool call belongs to. */
  readonly agent: ApprovalRequestAgent
  /** Tool whose operation needs a decision. */
  readonly toolName: string
  /** Exact tool call being decided, when available. */
  readonly callId?: string
  /** Human-readable reason supplied by the asker. */
  readonly reason?: string
  /** Localized presentation only; the inbox keeps the English text. */
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  /** Cancellation lifetime of the pending request. */
  readonly signal?: AbortSignal
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Ask composed answerers for one permission decision.
     *
     * Declared here because the package that owns this event
     * (`@deepseek-ai/dsh-user-approval`) is deliberately not a dependency. The
     * host scope-filters dispatch: a listener on the plugin's root context sees
     * every conversation's requests, which is what lets this plugin pass
     * everything except the task it is running through to `next()`.
     */
    'approval/request'(
      this: unknown,
      req: ApprovalRequestEvent,
      next: () => Promise<ApprovalOutcome>,
    ): Promise<ApprovalOutcome>
  }
}

/** Failure text for a composition that mounts no session controller. */
export const NO_CONTROLLER_MESSAGE = 'dsh-task-inbox requires the session controller'
  + ' (@deepseek-ai/dsh-api-session-controller, mounted by the web and desktop bundles).'
  + ' This composition has none, so the plugin can neither create a conversation nor resume a cold one.'
  + ' Mount a bundle that includes it, or dispatch only to conversations that are already live.'

/**
 * The execution policies the harness understands.
 *
 * Declared locally, type-only, rather than imported from
 * `@deepseek-ai/dsh-sandbox-policy`: that package is not a dependency of this
 * plugin, and loading a second copy of a host package at runtime is exactly the
 * failure this plugin's import discipline exists to prevent. The values are the
 * host's own contract.
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The execution policy the session's capability calls are checked against.
     *
     * Declared here because the package that owns this event
     * (`@deepseek-ai/dsh-sandbox-policy`) is deliberately not a dependency: the
     * host folds this event from the session log when it checks a call, so
     * appending it is how a task controls the sandbox it runs under.
     */
    'sandbox/mode': { mode: SandboxMode; source?: 'delegation' }
  }
}

/**
 * The sandbox mode each task mode runs under.
 *
 * `read-only` keeps the session unable to write anything, `edit` confines it to
 * the workspace the session was created in, and `full-access` removes that
 * boundary. There is no switch around this: the mode the task names is the mode
 * the session gets.
 */
const SANDBOX_MODES: Readonly<Record<TaskMode, SandboxMode>> = {
  'read-only': 'read-only',
  edit: 'workspace-write',
  'full-access': 'danger-full-access',
}

/**
 * Read the sandbox mode a task mode maps onto.
 * @param mode - behaviour the task asked for.
 * @returns the sandbox mode its session runs under.
 */
export function sandboxModeFor(mode: TaskMode): SandboxMode {
  return SANDBOX_MODES[mode]
}

/**
 * Build the host port for one plugin instance.
 * @param ctx - plugin context.
 * @returns the port the dispatcher calls.
 */
export function createSessionPort(ctx: Context): SessionPort {
  return {
    status(sessionId: string): SessionStatus | undefined {
      return ctx.agents.get(sessionId as SessionId)?.status
    },
    async create(cwd: string): Promise<string> {
      const controller = requireController(ctx)
      // Attaching the conversation to the workspace that owns this directory is
      // what makes it reachable: the GUI groups conversations by workspace, so
      // an unattached one runs invisibly and cannot be watched or taken over.
      // `workspaceRegistry.create` is create-or-reuse per canonical path, and it
      // requires the directory to exist, which is also what the controller wants.
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined) return (await controller.create({ cwd })).sessionId
      await mkdir(cwd, { recursive: true })
      const workspace = await registry.create(cwd)
      return (await controller.create({ workspaceId: workspace.id })).sessionId
    },
    run(sessionId: string, prompt: string, options: RunOptions): Promise<RunOutcome> {
      return runTurn(ctx, sessionId, prompt, options)
    },
    async measure(sessionId: string, signal?: AbortSignal): Promise<ContextMeasurement | undefined> {
      return await measureSession(ctx, sessionId, signal)
    },
    liveContext(sessionId: string): ContextMeasurement | undefined {
      return liveContextLevel(ctx, sessionId)
    },
  }
}

/**
 * Resolve the session controller or refuse the operation.
 * @param ctx - plugin context.
 * @returns the controller.
 * @throws when the composition mounts none.
 */
function requireController(ctx: Context): SessionController {
  const controller = ctx.get('sessionController')
  if (controller === undefined) throw new Error(NO_CONTROLLER_MESSAGE)
  return controller
}

/**
 * Admit one prompt and follow its turn to the end.
 *
 * The listener is installed before admission, so no event of the turn it is
 * waiting for can be missed. Settlement is idempotent: a turn ending as the
 * attempt is aborted cannot resolve twice, and the turn's own `turn/end`
 * cannot overwrite an outcome already reported.
 *
 * There is no deadline here. The turn ends when its `turn/end` arrives or when
 * the attempt's signal aborts, and that signal only fires for the upstream's
 * own cancel or the plugin stopping — a slow but healthy turn is left alone.
 *
 * @param ctx - plugin context.
 * @param sessionId - session to prompt.
 * @param prompt - model-visible task text.
 * @param options - sandbox mode and cancellation.
 * @returns how the turn ended.
 * @throws when admission itself fails; nothing was started in that case.
 */
async function runTurn(
  ctx: Context,
  sessionId: string,
  prompt: string,
  options: RunOptions,
): Promise<RunOutcome> {
  const controller = requireController(ctx)
  const target = sessionId as SessionId
  const parts: string[] = []
  let turn: number | undefined
  let settled = false
  /** Whether the requested compaction ran, once the prompt is about to be admitted. */
  let compacted: boolean | undefined
  let resolveOutcome: (outcome: RunOutcome) => void = () => {}
  const outcome = new Promise<RunOutcome>((resolve) => { resolveOutcome = resolve })
  // Arguments are cached only for the duration of this turn, and only so an
  // approval can show what the model is trying to run. The progress sink still
  // never sees them: a `task` query must stay small and untrusted arguments out
  // of its answer.
  const argumentsByCall = new Map<string, string>()
  // Every approval currently waiting on the orchestrator, so the turn ending
  // can withdraw them instead of leaving a published request file behind.
  const pendingApprovalSignals = new Set<AbortController>()

  const stopListening = ctx.on('session/event', (session, event: SessionEvent) => {
    if (session.id !== target) return
    switch (event.type) {
      case 'turn/start':
        if (turn === undefined) turn = event.data.turn
        return
      case 'assistant/message':
        if (turn !== undefined && event.data.turn === turn) {
          const text = textOf(event.data.message)
          if (text !== '') {
            parts.push(text)
            options.onProgress({ kind: 'text', at: Date.now(), text })
          }
        }
        return
      case 'tool/call':
        if (turn !== undefined && event.data.turn === turn) {
          // The arguments stay in a bounded local cache for a possible approval;
          // the progress sink gets the name only, because a `task` query reports
          // direction, and arguments are the bulk and the untrusted text.
          argumentsByCall.set(String(event.data.callId), event.data.arguments)
          if (argumentsByCall.size > TOOL_ARGUMENT_CACHE_LIMIT) {
            const oldest = argumentsByCall.keys().next().value
            if (oldest !== undefined) argumentsByCall.delete(oldest)
          }
          options.onProgress({ kind: 'tool', at: Date.now(), name: event.data.name })
        }
        return
      case 'turn/end':
        if (turn !== undefined && event.data.turn === turn) {
          finish({ kind: 'settled', text: joinParagraphs(parts), reason: event.data.reason })
        }
        return
      default:
        return
    }
  })

  // `prepend: true` puts this ahead of the host's own answerers, which is the
  // whole point: for the one conversation this turn owns, the orchestrator
  // answers; every other conversation falls through to the GUI untouched.
  const stopApprovals = ctx.on('approval/request', async (request, next) => {
    if (request.agent.session.id !== target) return await next()
    const forward = options.onApproval
    if (forward === undefined) return await next()
    const answer = await forwardApproval(forward, request, argumentsByCall, pendingApprovalSignals, options.signal)
    return answer === 'delegate' ? await next() : answer
  }, { prepend: true })

  const onAbort = (): void => {
    // The abort reason is the only thing the caller can tell us about why this
    // attempt is over, and the two cases read differently in the result file:
    // one asks the upstream to dispatch again, the other says it already decided.
    const cause: AbortCause = options.signal.reason === CANCELLED_ABORT ? 'cancelled' : 'plugin-stopped'
    cancelRunningTurn(ctx, target, cause === 'cancelled' ? 'cancelled by the upstream agent' : 'plugin stopped')
    finish({ kind: 'aborted', cause })
  }

  /** Report one outcome at most once and release every listener. */
  function finish(result: RunOutcome): void {
    if (settled) return
    settled = true
    stopListening()
    stopApprovals()
    // A turn that ends while a permission is pending leaves nobody to answer:
    // abort the forwarded signal so the forwarder withdraws its file instead of
    // leaving a request the orchestrator would answer too late.
    for (const pending of pendingApprovalSignals) pending.abort()
    pendingApprovalSignals.clear()
    options.signal.removeEventListener('abort', onAbort)
    // The compaction fact belongs to a turn that actually ran, so it is
    // attached here rather than by the caller: an abort during compaction
    // settles as `aborted` and reports no compaction at all.
    resolveOutcome(result.kind === 'settled' && compacted !== undefined ? { ...result, compacted } : result)
  }

  options.signal.addEventListener('abort', onAbort, { once: true })
  if (options.signal.aborted) onAbort()
  // An attempt abandoned before it started has nothing left to do: recording a
  // sandbox mode or admitting a prompt for it would be work nobody asked for.
  if (settled) return outcome

  try {
    // Before admission, not after: the host folds the mode from the session log
    // when it checks each capability call, so a turn admitted under the previous
    // policy would get its first writes past the mode this task asked for.
    const agent = await applySandboxMode(ctx, controller, target, sandboxModeFor(options.mode))
    // Also before admission: compaction rewrites the surface the prompt is about
    // to join, and a prompt admitted first would be summarized away or left
    // outside the range the backend chose.
    if (options.compact === true) {
      compacted = await compactBeforePrompt(ctx, agent, options)
      // The attempt may have been abandoned while the compaction ran; it is
      // settled already, and a prompt must not follow it.
      if (settled) return outcome
    }
    // The lifetime signal doubles as the admission signal: a plugin that stops
    // mid-admission must not leave a queued prompt behind for a watcher that no
    // longer exists.
    await controller.prompt({
      requestId: randomUUID() as SessionRequestId,
      sessionId: target,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    }, options.signal)
  } catch (error: unknown) {
    // An abort that raced the compaction or the admission is already settled by
    // `onAbort`, and its outcome — not the thrown abort reason — is what the
    // result must report.
    if (settled) return outcome
    // Admission failed, so no turn exists to follow. Release the listeners and
    // let the caller report the host's own message.
    settled = true
    stopListening()
    stopApprovals()
    for (const pending of pendingApprovalSignals) pending.abort()
    pendingApprovalSignals.clear()
    options.signal.removeEventListener('abort', onAbort)
    throw error
  }
  return outcome
}

/**
 * Compact one conversation before its task prompt is admitted.
 *
 * The backend is resolved through the Agent rather than the host context,
 * because web and desktop compositions mount compaction inside each agent
 * preset; a host-only lookup would find nothing and every `compact: true` task
 * would fail on exactly the deployments that use presets.
 *
 * Three refusals, all of them before the prompt: no backend, a backend that
 * throws, and a compaction the attempt's own signal abandoned. The prompt is
 * never admitted in any of them — an uncompacted prompt would spend the context
 * the task asked to free.
 * @param ctx - plugin context.
 * @param agent - the idle Agent whose history is compacted.
 * @param options - the attempt's cancellation.
 * @returns whether a compaction actually happened; `false` means the backend
 *   found no safe useful range and the prompt may proceed unchanged.
 * @throws when this composition reaches no backend, or the compaction failed.
 */
async function compactBeforePrompt(ctx: Context, agent: Agent, options: RunOptions): Promise<boolean> {
  const engine = compactionFor(ctx, agent)
  if (engine === undefined) throw new Error(NO_COMPACTION_BACKEND_MESSAGE)
  try {
    return await engine.compactNow(agent, options.signal) !== null
  } catch (error: unknown) {
    // A cancellation is the attempt ending, not the compaction failing; the
    // caller reads `settled` and reports the abort it already decided.
    if (options.signal.aborted) throw error
    throw new Error(`dsh-task-inbox could not compact session ${JSON.stringify(agent.session.id)}`
      + ` before this task: ${errorMessage(error)}`)
  }
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param error - thrown value.
 * @returns a message safe to put in a result file.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Ask the orchestrator to answer one permission request.
 *
 * The forwarder gets its own signal, aborted when either the host's request or
 * the whole attempt gives up. That is what lets the file side clean up: a
 * pending `approval-<id>.md` must disappear both when the upstream cancels the
 * task and when the host withdraws the question, and the forwarder needs one
 * event that covers both.
 *
 * The answer is raced against that signal, so a request the host abandons
 * settles as `cancelled` even if the orchestrator never writes a decision. Tool
 * arguments are looked up by `callId` and cut to a display budget; the cache
 * belongs to the turn and is dropped with it.
 * @param forward - the plugin's approval sink.
 * @param request - the host's request.
 * @param argumentsByCall - arguments cached from this turn's tool calls.
 * @param pending - controllers of approvals still waiting, so a turn ending can
 *   withdraw them.
 * @param attemptSignal - cancellation of the whole attempt.
 * @returns the answer to give the host, `delegate` included.
 */
async function forwardApproval(
  forward: (request: ApprovalRequestInfo) => Promise<ApprovalAnswer>,
  request: ApprovalRequestEvent,
  argumentsByCall: ReadonlyMap<string, string>,
  pending: Set<AbortController>,
  attemptSignal: AbortSignal,
): Promise<ApprovalAnswer> {
  if (attemptSignal.aborted || request.signal?.aborted === true) return 'cancelled'

  const controller = new AbortController()
  pending.add(controller)
  const sources = [attemptSignal, ...(request.signal === undefined ? [] : [request.signal])]
  let resolveStopped: () => void = () => {}
  const stopped = new Promise<'cancelled'>((resolve) => {
    resolveStopped = () => { resolve('cancelled') }
  })
  const onAbort = (): void => {
    controller.abort()
    resolveStopped()
  }
  for (const source of sources) source.addEventListener('abort', onAbort, { once: true })
  if (sources.some(source => source.aborted)) onAbort()

  const rawArguments = request.callId === undefined ? undefined : argumentsByCall.get(String(request.callId))
  const requestInfo: ApprovalRequestInfo = {
    toolName: request.toolName,
    ...(request.callId === undefined ? {} : { callId: String(request.callId) }),
    ...(request.reason === undefined || request.reason === '' ? {} : { reason: request.reason }),
    ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason.en }),
    ...(rawArguments === undefined
      ? {}
      : { toolArguments: truncateText(rawArguments, APPROVAL_TOOL_ARGUMENTS_CHARS, ARGUMENTS_CUT_MARKER) }),
    signal: controller.signal,
  }

  try {
    const answer = Promise.resolve()
      .then(() => forward(requestInfo))
      // A forwarder that throws must not turn a permission question into an
      // exception the host has to contain: fail closed with `cancelled`, which
      // leaves the operation undone rather than guessing in its favour.
      .catch((): ApprovalAnswer => 'cancelled')
    return await Promise.race([answer, stopped])
  } finally {
    for (const source of sources) source.removeEventListener('abort', onAbort)
    pending.delete(controller)
  }
}

/**
 * Record the sandbox mode the next turn runs under.
 *
 * The mode is a durable session event, not a process setting: the host reads it
 * from that session's own log, so a cold conversation is resumed first and the
 * event lands in the log of the session that will run the turn. A live agent is
 * used directly — resolving one is a no-op for it, but it may be the very agent
 * this dispatch created and the controller has not published yet.
 * @param ctx - plugin context.
 * @param controller - host session controller, used to resume a cold session.
 * @param target - session about to be prompted.
 * @param mode - sandbox mode to record.
 * @returns the idle Agent that will run the turn, so a pre-dispatch compaction
 *   can resolve its preset-scoped backend from the same Agent.
 * @throws when a cold session cannot be resumed; the prompt would fail for the
 *   same reason, and a turn admitted without the mode would break the contract.
 */
async function applySandboxMode(
  ctx: Context,
  controller: SessionController,
  target: SessionId,
  mode: SandboxMode,
): Promise<Agent> {
  const live = ctx.agents.get(target)
  if (live !== undefined) {
    live.session.append('sandbox/mode', { mode })
    return live
  }
  const resolved = await controller.resolveAgent(target)
  if ('error' in resolved) {
    throw new Error(`dsh-task-inbox could not resume session ${JSON.stringify(target)} to set its sandbox mode:`
      + ` ${resolved.error.message}`)
  }
  resolved.agent.session.append('sandbox/mode', { mode })
  return resolved.agent
}

/**
 * Ask a live conversation to abandon its current turn.
 * @param ctx - plugin context.
 * @param target - session whose turn should stop.
 * @param reason - why the plugin is stopping it, carried on the cancel cause.
 */
function cancelRunningTurn(ctx: Context, target: SessionId, reason: string): void {
  ctx.agents.get(target)?.cancel({ kind: 'hook', reason: `dsh-task-inbox: ${reason}` })
}

/**
 * Read the text one assistant message contributes.
 *
 * Reasoning and tool blocks are not summary: the upstream agent asked for a
 * conclusion, and shipping the working would defeat the point of the inbox.
 * @param message - assistant message as recorded.
 * @returns the concatenated text blocks, or an empty string.
 */
function textOf(message: AssistantMessage): string {
  return joinParagraphs(message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
}
