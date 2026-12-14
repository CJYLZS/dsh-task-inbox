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
  type QuestionAnswerResult,
  type QuestionRequestInfo,
  type RunOptions,
  type RunOutcome,
  type SessionPort,
  type SessionStatus,
  type SessionSummary,
} from './dispatch.ts'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from './question.ts'
import { NO_COMPACTION_BACKEND_MESSAGE, compactionFor } from './compaction.ts'
import { createRemotePort, formatRemoteTarget } from './remote.ts'
import { contextRatio, liveContextLevel, measureSession, type ContextMeasurement } from './measure.ts'
import type { TaskMode } from './protocol.ts'
import { PROGRESS_TOOL_HINT_CHARS, type StreamPhase } from './progress.ts'
import { joinParagraphs, truncateText } from './text.ts'

/** Tool calls whose arguments are remembered so an approval can show them. */
export const TOOL_ARGUMENT_CACHE_LIMIT = 50

/** Characters of one tool call's arguments kept for an approval request. */
export const APPROVAL_TOOL_ARGUMENTS_CHARS = 2000

/** Marker appended to arguments cut to the display budget. */
const ARGUMENTS_CUT_MARKER = '\n…[+{removed} chars, truncated]'

/**
 * How often streamed characters are reported while the phase does not change.
 *
 * One second is the cadence an orchestrator reads progress at: flushing every
 * delta would turn one long answer into hundreds of samples, and waiting longer
 * would let a checkpoint that lands between flushes look like a stall.
 */
export const STREAM_FLUSH_INTERVAL_MS = 1000

/**
 * How one recognized argument key is summarized.
 *
 * `path` reports the basename, `command` the first words of a command line, and
 * `text` the compact value itself.
 */
type HintKind = 'path' | 'command' | 'text'

/** One argument key a hint may be read from, and how its value is summarized. */
interface HintKey {
  /** Argument field name, as tools spell it. */
  readonly key: string
  /** How a value under this key is compacted. */
  readonly kind: HintKind
}

/**
 * Argument keys a hint may come from.
 *
 * A hint is a clue, not a transcript: only these keys are read, so a call whose
 * arguments are one large blob yields nothing rather than a fragment of it.
 */
const HINT_KEYS: readonly HintKey[] = [
  { key: 'path', kind: 'path' },
  { key: 'filePath', kind: 'path' },
  { key: 'file_path', kind: 'path' },
  { key: 'target', kind: 'path' },
  { key: 'filename', kind: 'path' },
  { key: 'file', kind: 'path' },
  { key: 'command', kind: 'command' },
  { key: 'cmd', kind: 'command' },
  { key: 'pattern', kind: 'text' },
  { key: 'query', kind: 'text' },
  { key: 'glob', kind: 'text' },
  { key: 'url', kind: 'text' },
]

/**
 * Tool names whose first useful argument is a command line.
 *
 * Used only to choose the search order: a shell tool that also carries a path
 * should report what it runs, not what it runs it in. Every key is still
 * searched either way, because tool names are open-ended.
 */
const COMMAND_TOOL_NAME = /bash|pwsh|powershell|shell|exec|command|terminal/iu

/**
 * Extract a compact, sanitized hint from one tool call's arguments.
 *
 * The hint answers "on what?" for a reader watching the recent-tool trail, and
 * nothing else. A file path reports its basename, a command line its first
 * three words, and anything else the compacted value; every result is
 * single-line and cut to {@link PROGRESS_TOOL_HINT_CHARS}. Invalid JSON, a
 * non-object root, or an unrecognized key yields `undefined` rather than a
 * guess, so no argument text ever reaches a `task` answer through this path.
 * @param toolName - tool being called; selects whether a command or a path is
 *   reported first when the call carries both.
 * @param rawArguments - the call's JSON argument string, as the model produced it.
 * @returns the hint, or `undefined` when nothing safe is recognizable.
 */
export function extractToolHint(toolName: string, rawArguments: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments)
  } catch {
    // Arguments that are not JSON (a truncated stream, a malformed call) carry
    // no trustworthy field to quote.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  for (const entry of hintOrder(toolName)) {
    const value = argumentString(parsed, entry.key)
    if (value === undefined) continue
    const hint = hintFor(entry.kind, value)
    if (hint !== undefined) return hint
  }
  return undefined
}

/**
 * Order the recognized keys for one tool.
 * @param toolName - tool being called.
 * @returns the keys, with the tool's own family searched first.
 */
function hintOrder(toolName: string): readonly HintKey[] {
  const preferred: HintKind = COMMAND_TOOL_NAME.test(toolName) ? 'command' : 'path'
  return [...HINT_KEYS.filter(entry => entry.kind === preferred), ...HINT_KEYS.filter(entry => entry.kind !== preferred)]
}

/**
 * Read one string field out of parsed arguments.
 * @param argumentsObject - parsed JSON object.
 * @param key - field name to read.
 * @returns the value, or `undefined` when absent or not a string.
 */
function argumentString(argumentsObject: object, key: string): string | undefined {
  const value: unknown = Reflect.get(argumentsObject, key)
  return typeof value === 'string' ? value : undefined
}

/**
 * Compact one value according to its key's family.
 * @param kind - how the value is summarized.
 * @param value - raw argument value.
 * @returns the hint, or `undefined` when the value is empty.
 */
function hintFor(kind: HintKind, value: string): string | undefined {
  if (kind === 'command') return commandHint(value)
  if (kind === 'path') return pathHint(value)
  return textHint(value)
}

/**
 * Summarize a file path as its basename.
 * @param value - raw path.
 * @returns the compacted basename, or `undefined` when empty.
 */
function pathHint(value: string): string | undefined {
  const compact = collapseWhitespace(stripQuotes(value))
  if (compact === '') return undefined
  // Both separator styles count: a task can hand a path to either platform.
  const segments = compact.split(/[\\/]+/u).filter(segment => segment !== '')
  return cutHintTail(segments.at(-1) ?? compact)
}

/**
 * Summarize a command line as its first three meaningful words.
 * @param value - raw command.
 * @returns the compacted command head, or `undefined` when empty.
 */
function commandHint(value: string): string | undefined {
  const words = collapseWhitespace(value)
    .split(' ')
    .map(word => stripQuotes(word))
    .filter(word => word !== '')
    .slice(0, 3)
  if (words.length === 0) return undefined
  return cutHint(words.join(' '))
}

/**
 * Summarize any other recognized value by compacting it.
 * @param value - raw value.
 * @returns the compacted value, or `undefined` when empty.
 */
function textHint(value: string): string | undefined {
  const compact = collapseWhitespace(stripQuotes(value))
  return compact === '' ? undefined : cutHint(compact)
}

/**
 * Collapse every whitespace run to one space, so a value stays on one line.
 * @param value - raw value.
 * @returns the single-line value, trimmed.
 */
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

/**
 * Remove one layer of surrounding quotes.
 * @param value - raw value, or one word of a command line.
 * @returns the value without leading and trailing quote runs.
 */
function stripQuotes(value: string): string {
  return value.replace(/^["']+|["']+$/gu, '')
}

/**
 * Cut a hint from the head, keeping the beginning.
 * @param text - compacted value.
 * @returns the value, cut to {@link PROGRESS_TOOL_HINT_CHARS} with an ellipsis.
 */
function cutHint(text: string): string {
  if (text.length <= PROGRESS_TOOL_HINT_CHARS) return text
  return `${text.slice(0, PROGRESS_TOOL_HINT_CHARS - 1)}…`
}

/**
 * Cut a hint from the tail, keeping the end.
 *
 * A file name is more informative at its end, so a basename that does not fit
 * the budget keeps its last characters rather than its first.
 * @param text - compacted basename.
 * @returns the value, cut to {@link PROGRESS_TOOL_HINT_CHARS} with an ellipsis.
 */
function cutHintTail(text: string): string {
  if (text.length <= PROGRESS_TOOL_HINT_CHARS) return text
  return `…${text.slice(text.length - (PROGRESS_TOOL_HINT_CHARS - 1))}`
}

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

/** The agent identity a user-question request carries. */
interface QuestionRequestAgent {
  readonly session: { readonly id: string }
}

/** One user-question request as the host dispatches it over `user-questions/request`. */
export interface QuestionRequestEvent {
  /** Questions to display. */
  readonly questions: readonly AskUserQuestionItem[]
  /** Agent (and thus conversation) the question belongs to. */
  readonly agent?: QuestionRequestAgent
  /** Cancellation lifetime of the pending question. */
  readonly signal?: AbortSignal
  /**
   * Tool call the client card is keyed by.
   *
   * `timed: true` marks a foreground wait whose countdown a claim can pause;
   * the call id is what `attachWait` attaches to.
   */
  readonly wait?: { readonly callId: string; readonly timed?: boolean }
}

/** The answer shape the host's answerer waterfall expects back. */
export interface QuestionAnswerEvent {
  /** One item per question id. */
  readonly answers: AskUserQuestionAnswerItem[]
}

/**
 * The one host service method this plugin needs from `ctx.userQuestions`.
 *
 * Type-only and optional: the package that owns the service is deliberately not
 * a dependency, and a composition without it simply leaves the host's own timed
 * countdown in place. Only the claim stream is declared — this plugin never asks
 * a question itself, it only answers the ones a task raised.
 */
export interface UserQuestionsWaitSurface {
  /**
   * Hold one live timed wait so its host deadline pauses while a claim exists.
   * @param agent - live root agent owning the question.
   * @param callId - foreground tool call to attach to.
   * @param signal - cancellation of the claim.
   * @returns the remaining duration frames; closing the stream releases the claim.
   */
  attachWait?(agent: unknown, callId: string, signal: AbortSignal): AsyncIterable<{ readonly remainingMs: number }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * User-question answerer service, when the composition mounts one.
     *
     * Optional because the host package is not a dependency: a composition
     * without it still lets forwarded questions through, it just cannot pause
     * the host's own timed countdown.
     */
    userQuestions?: UserQuestionsWaitSurface
  }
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
    /**
     * Ask composed answerers for structured user input.
     *
     * Declared for the same reason as `approval/request`: the owning package
     * (`@deepseek-ai/dsh-user-questions`) is type-only here, and a listener sees
     * every conversation's questions so it can delegate all but its own task's.
     */
    'user-questions/request'(
      this: unknown,
      req: QuestionRequestEvent,
      next: () => Promise<QuestionAnswerEvent>,
    ): Promise<QuestionAnswerEvent>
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
    sessionCwd(sessionId: string): string | undefined {
      return ctx.agents.get(sessionId as SessionId)?.session.header.cwd
    },
    listSessions(): readonly SessionSummary[] {
      // Only live agents are enumerated: `list()` never resumes a cold
      // conversation, which is what keeps a listing from waking the whole
      // profile just to describe it. The measurement is the synchronous meter
      // read, so one listing cannot cost a projection round trip per session.
      // The remote port is rebuilt per listing, so `ctx.get` is read now —
      // never at composition time — and resolves however the remote plugin
      // is currently mounted.
      const remotePort = createRemotePort(ctx)
      return ctx.agents.list().map((agent) => {
        const sessionId = agent.session.id
        const measurement = liveContextLevel(ctx, sessionId)
        const tokens = measurement?.contextTokens
        const window = measurement?.contextWindow
        const ratio = contextRatio(tokens, window)
        const cwd = agent.session.header.cwd
        let remote: string | undefined
        if (cwd !== undefined) {
          try {
            const anchor = remotePort.anchorForPath(cwd)
            if (anchor !== null) remote = formatRemoteTarget(anchor)
          } catch {
            // An annotation that cannot be made must not break the listing.
            remote = undefined
          }
        }
        return {
          session_id: sessionId,
          state: agent.status,
          ...(cwd === undefined ? {} : { cwd }),
          ...(remote === undefined ? {} : { remote }),
          ...(tokens === undefined ? {} : { context_tokens: tokens }),
          ...(window === undefined ? {} : { context_window: window }),
          ...(ratio === undefined ? {} : { context_ratio: ratio }),
        }
      })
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
  // The same bookkeeping for questions: one controller per forwarded batch,
  // aborted when the turn ends so no `question-<id>.md` outlives its turn.
  const pendingQuestionSignals = new Set<AbortController>()
  // Streaming telemetry for the current model attempt: characters seen since
  // the last flush, the phase they belong to, and when that flush happened.
  // Reset per attempt, so a new call does not inherit the previous call's
  // throttle window.
  let streamPhase: StreamPhase | undefined
  let streamAttempt: string | undefined
  let streamReasoningChars = 0
  let streamOutputChars = 0
  let lastStreamFlushAt = 0

  /**
   * Report the characters accumulated since the last flush.
   *
   * An empty flush reports nothing: a `stream` event with no characters would
   * claim activity that did not happen.
   * @param at - observation time of the flush.
   */
  const flushStream = (at: number): void => {
    const phase = streamPhase
    if (phase === undefined || (streamReasoningChars === 0 && streamOutputChars === 0)) return
    options.onProgress({
      kind: 'stream',
      at,
      phase,
      ...(streamReasoningChars === 0 ? {} : { reasoningChars: streamReasoningChars }),
      ...(streamOutputChars === 0 ? {} : { outputChars: streamOutputChars }),
    })
    streamReasoningChars = 0
    streamOutputChars = 0
    lastStreamFlushAt = at
  }

  /**
   * Record one streamed fragment, flushing on a phase change or once a second.
   *
   * The phase transition is what a reader acts on, so it is never delayed; the
   * characters inside one phase are coalesced because a checkpoint only needs
   * the growth, not every delta. Characters queued before a transition are
   * reported under the phase that produced them, before the new one starts.
   * @param at - observation time.
   * @param phase - phase the fragment was produced in.
   * @param reasoningChars - reasoning characters in this fragment.
   * @param outputChars - output characters in this fragment.
   */
  const observeStream = (at: number, phase: StreamPhase, reasoningChars: number, outputChars: number): void => {
    // An empty fragment carries no phase change worth reporting on its own; the
    // next fragment with content will report it the moment it arrives.
    if (reasoningChars === 0 && outputChars === 0) return
    const changed = streamPhase !== phase
    if (changed) flushStream(at)
    streamPhase = phase
    streamReasoningChars += reasoningChars
    streamOutputChars += outputChars
    if (changed || at - lastStreamFlushAt >= STREAM_FLUSH_INTERVAL_MS) flushStream(at)
  }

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
          // the progress sink gets the name plus a capped hint about the target,
          // because a `task` query reports direction, and the arguments are the
          // bulk and the untrusted text.
          argumentsByCall.set(String(event.data.callId), event.data.arguments)
          if (argumentsByCall.size > TOOL_ARGUMENT_CACHE_LIMIT) {
            const oldest = argumentsByCall.keys().next().value
            if (oldest !== undefined) argumentsByCall.delete(oldest)
          }
          const hint = extractToolHint(event.data.name, event.data.arguments)
          options.onProgress({
            kind: 'tool',
            at: Date.now(),
            name: event.data.name,
            ...(hint === undefined ? {} : { hint }),
          })
        }
        return
      case 'tool/result':
        if (turn !== undefined && event.data.turn === turn) {
          // The tool is done and the loop is about to ask the model what to do
          // next; that request is the phase that can stall unseen.
          options.onProgress({ kind: 'phase', at: Date.now(), phase: 'waiting_api' })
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

  // Streaming is the only sign of life during a long model call: a step that is
  // still producing tokens appends nothing durable until it settles, so the
  // transient stream is where "alive" can be observed. Only phases and character
  // counts leave this listener — no text, no reasoning, no arguments.
  const stopStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (agent.session.id !== target) return
    // Frames of anything but this attempt's turn — a pre-dispatch compaction, or
    // a turn that has already ended — carry no progress for this task. Only a
    // start frame names its turn; the frames after it belong to that attempt.
    if (frame.type === 'start') {
      if (turn === undefined || frame.turn !== turn) return
      // A new model call begins. Anything the previous call streamed but did not
      // flush is reported first, under the phase that produced it.
      flushStream(Date.now())
      streamAttempt = String(frame.attemptId)
      streamPhase = undefined
      streamReasoningChars = 0
      streamOutputChars = 0
      lastStreamFlushAt = 0
      options.onProgress({ kind: 'phase', at: Date.now(), phase: 'waiting_api' })
      return
    }
    if (streamAttempt === undefined || String(frame.attemptId) !== streamAttempt) return
    if (frame.type === 'end') {
      flushStream(Date.now())
      streamAttempt = undefined
      streamPhase = undefined
      return
    }
    const chunk = frame.chunk
    switch (chunk.type) {
      case 'reasoning-delta':
        observeStream(Date.now(), 'reasoning', chunk.text.length, 0)
        return
      case 'text-delta':
        observeStream(Date.now(), 'responding', 0, chunk.text.length)
        return
      case 'tool-call-delta':
        // Streamed tool arguments are output too: a model writing a large
        // call is working, not hung.
        observeStream(Date.now(), 'tool_args_streaming', 0, chunk.argumentsDelta.length)
        return
      case 'usage': {
        // The pending characters must reach the buffer before the exact
        // figures do, so the buffer replaces them instead of adding to them.
        const at = Date.now()
        flushStream(at)
        options.onProgress({
          kind: 'usage',
          at,
          ...(chunk.usage.reasoningTokens === undefined ? {} : { reasoningTokens: chunk.usage.reasoningTokens }),
          ...(chunk.usage.outputTokens === undefined ? {} : { outputTokens: chunk.usage.outputTokens }),
        })
        return
      }
      default:
        // Block boundaries and the terminal finish carry no progress this
        // build can add: the durable assistant and tool events already do,
        // and a chunk kind a later host introduces is dropped rather than
        // failing a listener on the turn.
        return
    }
  })

  // A retried request would otherwise look exactly like the silent hang this
  // telemetry exists to rule out. The host's own decision is returned unchanged:
  // this listener observes recovery, it never performs or blocks it.
  const stopRequestErrors = ctx.on('agent/request-error', async (payload, next) => {
    if (payload.agent.session.id !== target) return await next()
    const action = await next()
    if (action?.kind === 'retry') {
      options.onProgress({ kind: 'phase', at: Date.now(), phase: 'retrying_api' })
    }
    return action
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

  // A question is the same seam for the model's own tool: prepend so this
  // plugin answers for the conversation it is driving, and delegate every other
  // conversation untouched. A delegated batch is answered by the host's own
  // answerers, exactly as if this listener did not exist.
  const stopQuestions = ctx.on('user-questions/request', async (request, next) => {
    if (request.agent?.session.id !== target) return await next()
    const forward = options.onQuestion
    if (forward === undefined) return await next()
    const result = await forwardQuestion(ctx, forward, request, pendingQuestionSignals, options.signal)
    if (result.kind === 'answered') return { answers: [...result.answers] }
    if (result.kind === 'delegate') return await next()
    // The host restores a duck-typed error by name and code, so the tool reports
    // the same failure it would have reported for its own answerers.
    const aborted = options.signal.aborted || request.signal?.aborted === true
    throw questionCancelled(aborted ? 'ASK_ABORTED' : 'ASK_CANCELLED', result.reason)
  }, { prepend: true })

  const onAbort = (): void => {
    // The abort reason is the only thing the caller can tell us about why this
    // attempt is over, and the two cases read differently in the result file:
    // one asks the upstream to dispatch again, the other says it already decided.
    const cause: AbortCause = options.signal.reason === CANCELLED_ABORT ? 'cancelled' : 'plugin-stopped'
    cancelRunningTurn(ctx, target, cause === 'cancelled' ? 'cancelled by the upstream agent' : 'plugin stopped')
    finish({ kind: 'aborted', cause })
  }

  /** Release every listener and forwarded request this attempt installed. */
  function release(): void {
    stopListening()
    stopStream()
    stopRequestErrors()
    stopApprovals()
    stopQuestions()
    // A turn that ends while a permission is pending leaves nobody to answer:
    // abort the forwarded signal so the forwarder withdraws its file instead of
    // leaving a request the orchestrator would answer too late.
    for (const pending of pendingApprovalSignals) pending.abort()
    pendingApprovalSignals.clear()
    // A question is the same promise: withdraw it rather than leave a control
    // file whose task has already stopped waiting.
    for (const pending of pendingQuestionSignals) pending.abort()
    pendingQuestionSignals.clear()
    options.signal.removeEventListener('abort', onAbort)
  }

  /** Report one outcome at most once and release every listener. */
  function finish(result: RunOutcome): void {
    if (settled) return
    settled = true
    release()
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
    release()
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
 * Ask the orchestrator to answer one structured user question.
 *
 * The forwarder gets its own signal, aborted when either the host's request or
 * the whole attempt gives up. That is what lets the file side clean up: a
 * pending `question-<id>.md` must disappear both when the upstream cancels the
 * task and when the host withdraws the question.
 *
 * A timed wait is claimed while the question is forwarded: the host's own
 * countdown pauses as long as the claim stream is open, and the claim is
 * released in `finally` — before a delegated request reaches the next answerer,
 * so the GUI never inherits a paused clock it did not create.
 * @param ctx - plugin context.
 * @param forward - the plugin's question sink.
 * @param request - the host's request.
 * @param pending - controllers of questions still waiting, so a turn ending can
 *   withdraw them.
 * @param attemptSignal - cancellation of the whole attempt.
 * @returns the answer to give the host, `delegate` included.
 */
async function forwardQuestion(
  ctx: Context,
  forward: (request: QuestionRequestInfo) => Promise<QuestionAnswerResult>,
  request: QuestionRequestEvent,
  pending: Set<AbortController>,
  attemptSignal: AbortSignal,
): Promise<QuestionAnswerResult> {
  if (attemptSignal.aborted || request.signal?.aborted === true) return { kind: 'cancelled' }

  const controller = new AbortController()
  pending.add(controller)
  const sources = [attemptSignal, ...(request.signal === undefined ? [] : [request.signal])]
  let resolveStopped: () => void = () => {}
  const stopped = new Promise<QuestionAnswerResult>((resolve) => {
    resolveStopped = () => { resolve({ kind: 'cancelled' }) }
  })
  const onAbort = (): void => {
    controller.abort()
    resolveStopped()
  }
  for (const source of sources) source.addEventListener('abort', onAbort, { once: true })
  if (sources.some(source => source.aborted)) onAbort()

  const claim = holdTimedWait(ctx, request)

  const requestInfo: QuestionRequestInfo = {
    questions: request.questions,
    ...(request.wait?.callId === undefined ? {} : { callId: String(request.wait.callId) }),
    ...(request.wait?.timed === true ? { timed: true } : {}),
    signal: controller.signal,
  }

  try {
    const answer = Promise.resolve()
      .then(() => forward(requestInfo))
      // A forwarder that throws must not turn a question into an exception the
      // host has to contain: fail closed with a cancellation, which the caller
      // turns into the same UserQuestionError the tool would have reported.
      .catch((error: unknown): QuestionAnswerResult => ({
        kind: 'cancelled',
        reason: `dsh-task-inbox could not answer this question: ${errorMessage(error)}`,
      }))
    return await Promise.race([answer, stopped])
  } finally {
    for (const source of sources) source.removeEventListener('abort', onAbort)
    claim?.abort()
    pending.delete(controller)
  }
}

/**
 * Claim one timed wait so the host's countdown pauses while it is forwarded.
 *
 * Best-effort by design: a composition without the service, without
 * `attachWait`, or with a stream that throws immediately simply keeps the host's
 * original deadline. Losing the pause costs time, not the question.
 * @param ctx - plugin context.
 * @param request - the host's request.
 * @returns the controller whose abort releases the claim, or `undefined`.
 */
function holdTimedWait(ctx: Context, request: QuestionRequestEvent): AbortController | undefined {
  if (request.wait?.timed !== true || request.agent === undefined) return undefined
  const service = ctx.get('userQuestions')
  if (service?.attachWait === undefined) return undefined
  const claim = new AbortController()
  try {
    const stream = service.attachWait(request.agent, String(request.wait.callId), claim.signal)
    void consumeWait(stream)
  } catch {
    return undefined
  }
  return claim
}

/**
 * Drain one claim stream in the background until it closes.
 *
 * Nothing is done with the frames: the host computes the remaining duration for
 * its own UI, and this plugin only needs the stream to stay open. Every error —
 * an abort, a closed wait, a transport failure — ends the drain quietly.
 * @param stream - the value `attachWait` returned.
 */
async function consumeWait(stream: unknown): Promise<void> {
  try {
    const resolved = await stream
    if (resolved === null || typeof resolved !== 'object') return
    const iterable = resolved as AsyncIterable<{ readonly remainingMs: number }>
    const iterator = iterable[Symbol.asyncIterator]()
    for (;;) {
      const step = await iterator.next()
      if (step.done === true) return
    }
  } catch {
    // A claim that ends is the normal way out; there is nothing to report.
  }
}

/**
 * Build the error the host recognizes as its own cancellations.
 *
 * Duck-typed on purpose: importing `@deepseek-ai/dsh-user-questions` for its
 * class would load a second copy of a package that owns process-level state.
 * The host's `restoreUserQuestionError` reads exactly these two fields.
 * @param code - which host failure this answer maps onto.
 * @param reason - the upstream's own explanation, when it gave one.
 * @returns the error to throw out of the answerer.
 */
function questionCancelled(code: 'ASK_CANCELLED' | 'ASK_ABORTED', reason?: string): Error {
  const base = code === 'ASK_ABORTED'
    ? 'ask_user_question was aborted before the user answered'
    : 'the user cancelled ask_user_question'
  const message = code === 'ASK_CANCELLED' && reason !== undefined && reason !== ''
    ? `${base}: ${reason}`
    : base
  return Object.assign(new Error(message), { name: 'UserQuestionError', code })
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
