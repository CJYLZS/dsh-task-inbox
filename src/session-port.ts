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
  type RunOptions,
  type RunOutcome,
  type SessionPort,
  type SessionStatus,
} from './dispatch.ts'
import type { TaskMode } from './protocol.ts'
import { joinParagraphs } from './text.ts'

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
 * waiting for can be missed. Settlement is idempotent: a timeout that fires
 * while the turn is still closing cannot resolve twice, and the turn's own
 * `turn/end` cannot overwrite an outcome already reported.
 *
 * @param ctx - plugin context.
 * @param sessionId - session to prompt.
 * @param prompt - model-visible task text.
 * @param options - wall clock and plugin-lifetime cancellation.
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
  let resolveOutcome: (outcome: RunOutcome) => void = () => {}
  const outcome = new Promise<RunOutcome>((resolve) => { resolveOutcome = resolve })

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
          // The name only: a `task` query reports what the turn is reaching for,
          // never the arguments or the result, which is where the bulk and the
          // untrusted text live.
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

  const timer = setTimeout(() => {
    cancelRunningTurn(ctx, target, `task exceeded ${String(options.timeoutMs)} ms`)
    finish({ kind: 'timeout' })
  }, options.timeoutMs)
  timer.unref()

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
    clearTimeout(timer)
    options.signal.removeEventListener('abort', onAbort)
    resolveOutcome(result)
  }

  options.signal.addEventListener('abort', onAbort, { once: true })
  if (options.signal.aborted) onAbort()

  try {
    // Before admission, not after: the host folds the mode from the session log
    // when it checks each capability call, so a turn admitted under the previous
    // policy would get its first writes past the mode this task asked for.
    await applySandboxMode(ctx, controller, target, sandboxModeFor(options.mode))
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
    // Admission failed, so no turn exists to follow. Release the listeners and
    // let the caller report the host's own message.
    settled = true
    stopListening()
    clearTimeout(timer)
    options.signal.removeEventListener('abort', onAbort)
    throw error
  }
  return outcome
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
 * @throws when a cold session cannot be resumed; the prompt would fail for the
 *   same reason, and a turn admitted without the mode would break the contract.
 */
async function applySandboxMode(
  ctx: Context,
  controller: SessionController,
  target: SessionId,
  mode: SandboxMode,
): Promise<void> {
  const live = ctx.agents.get(target)
  if (live !== undefined) {
    live.session.append('sandbox/mode', { mode })
    return
  }
  const resolved = await controller.resolveAgent(target)
  if ('error' in resolved) {
    throw new Error(`dsh-task-inbox could not resume session ${JSON.stringify(target)} to set its sandbox mode:`
      + ` ${resolved.error.message}`)
  }
  resolved.agent.session.append('sandbox/mode', { mode })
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
