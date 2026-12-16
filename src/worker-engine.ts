/**
 * The transport-agnostic worker: task lifecycle and state, entirely in memory.
 *
 * Batch 2 replaces the file protocol with an HTTP surface, and this module is
 * what that surface drives. It owns the same decisions the directory worker
 * makes — one serial lane per conversation, concurrent lanes elsewhere, FIFO
 * inside a lane, a cancel channel that never overwrites a finished result — but
 * it writes nothing: no inbox directory, no result files, no rename claim. What
 * the upstream would have read from disk is answered from memory here, and the
 * subscribers fed by {@link WorkerEngine.subscribeTask} replace a client polling
 * files.
 *
 * The split from `dispatch.ts` is deliberate. That module decides *where* a task
 * runs (which conversation, under which sandbox) and this one decides *whether*
 * and *when* it runs. Neither knows about files or sockets, which is what makes
 * both testable with a fake port and no host.
 *
 * Nothing here imports a `@deepseek-ai/*` package at runtime: the host is
 * reached only through the {@link SessionPort} the caller supplies.
 *
 * @module dsh-task-inbox/worker-engine
 */

import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  ABORT_PLUGIN_STOPPED,
  CANCELLED_ABORT,
  dispatchTask,
  type ApprovalAnswer,
  type ApprovalRequestInfo,
  type DispatchOutcome,
  type QuestionAnswerResult,
  type QuestionRequestInfo,
  type SessionPort,
  type SessionSummary,
} from './dispatch.ts'
import { contextRatio, type ContextMeasurement } from './measure.ts'
import {
  PROGRESS_DEFAULT_LIMIT,
  PROGRESS_MAX_LIMIT,
  ProgressBuffer,
  type ProgressSnapshot,
} from './progress.ts'
import {
  TASK_MODES,
  isFileId,
  truncateResult,
  type InboxTask,
  type ResultStatus,
  type TaskMode,
} from './protocol.ts'
import {
  validateQuestionAnswers,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionItem,
} from './question.ts'
import { TaskQueue } from './queue.ts'
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  ShellUnavailableError,
  type ExecCommandInput,
  type ExecCommandResult,
  type ExecPort,
} from './exec.ts'
import {
  FsUnavailableError,
  type FsEditInput,
  type FsEditResult,
  type FsPort,
  type FsReadInput,
  type FsReadResult,
  type FsWriteInput,
  type FsWriteResult,
} from './fs.ts'
import {
  RemoteDevelopmentUnavailableError,
  formatRemoteTarget,
  type EnsureAnchorResult,
  type RemoteAnchorSummary,
  type RemoteDevelopmentPort,
  type RemoteMachineSummary,
  type RemoteTargetInput,
} from './remote.ts'

/** Finished results a worker keeps when configuration does not say. */
export const DEFAULT_MAX_FINISHED_TASKS = 200

/**
 * Samples embedded in an approval or question request.
 *
 * The request exists so an orchestrator can decide without spending a separate
 * `task` query, and ten samples is the same budget the directory protocol's
 * request files use: enough to see the direction of the work, short enough that
 * the request stays readable at a glance.
 */
const REQUEST_PROGRESS_LIMIT = 10

/** Message recorded for a task the upstream cancelled before it started. */
const CANCELLED_BEFORE_START = 'The upstream agent cancelled this task before it started; nothing ran'
  + ' and no conversation was opened. Dispatch it again if it is wanted after all.'


/** The decisions an orchestrator may give a pending approval. */
export const ENGINE_APPROVAL_DECISIONS = ['allowed-once', 'rejected', 'delegate'] as const

/** One decision an orchestrator may give a pending approval. */
export type EngineApprovalDecision = typeof ENGINE_APPROVAL_DECISIONS[number]

/** The actions an orchestrator may take on a pending question batch. */
export const ENGINE_QUESTION_ACTIONS = ['answer', 'cancel', 'delegate'] as const

/** One action an orchestrator may take on a pending question batch. */
export type EngineQuestionAction = typeof ENGINE_QUESTION_ACTIONS[number]

/** The configuration values the engine reads, re-read on every use. */
export interface WorkerEngineConfig {
  /** Whether permission requests are answered by the orchestrator. */
  readonly forwardApprovals: boolean
  /** Whether model questions are answered by the orchestrator. */
  readonly forwardQuestions: boolean
  /** Budget one result body may use. */
  readonly maxResultChars: number
  /** Total budget the samples in one progress snapshot may use. */
  readonly maxProgressChars: number
  /** Finished results kept for later reads; defaults to {@link DEFAULT_MAX_FINISHED_TASKS}. */
  readonly maxFinishedTasks?: number
}

/** Narrow logging surface, so tests need no cordis logger. */
export interface WorkerEngineLogger {
  /**
   * Record one non-fatal problem.
   * @param message - what failed.
   */
  warn(message: string): void
}

/** Collaborators one engine needs. */
export interface WorkerEngineOptions {
  /** Host capabilities for running a task. */
  readonly port: SessionPort
  /** Current configuration; read per use so a settings edit takes effect. */
  readonly config: () => WorkerEngineConfig
  /** Non-fatal problem reporting. */
  readonly logger: WorkerEngineLogger
  /**
   * Remote-development capabilities, when the composition mounts them.
   *
   * Optional because the service is a sibling plugin's, not this one's: absent
   * means `GET /v1/remotes` reports unavailable and a task or exec naming a
   * `remote` is refused, while local work is unaffected.
   */
  readonly remoteDevelopment?: RemoteDevelopmentPort
  /**
   * Direct command execution, when the composition mounts a shell service.
   *
   * Optional for the same reason: absent means `POST /v1/exec` answers `503`
   * while dispatched tasks keep running through the session port.
   */
  readonly exec?: ExecPort
  /**
   * Direct file read/edit/write, when the composition mounts a filesystem
   * service (`ctx.fs`).
   *
   * Optional for the same reason: absent means `POST /v1/fs/*` answers `503`.
   */
  readonly fs?: FsPort
}

/**
 * One task submitted to the engine.
 *
 * Field names follow the wire surface rather than `InboxTask` so a transport can
 * hand over a decoded request body unchanged; the engine converts to the
 * dispatcher's own camelCase shape internally.
 */
export interface SubmitTaskInput {
  /** Task identity; a safe file-id-shaped id is generated when omitted. */
  readonly id?: string
  /**
   * Absolute directory the work happens in; the session's sandbox boundary.
   *
   * Required unless `remote` is given instead — exactly one of the two names
   * where the work happens.
   */
  readonly cwd?: string
  /**
   * Remote machine and path to work on, as an alternative to `cwd`.
   *
   * The anchor the remote-development service ensures for that target becomes
   * the task's `cwd`; naming both `cwd` and `remote` is refused.
   */
  readonly remote?: RemoteTargetInput
  /** Exact conversation to continue, or empty/absent to open a new one. */
  readonly session_id?: string
  /** Requested behaviour: carried into the prompt and applied as the sandbox mode. */
  readonly mode: TaskMode
  /** Markdown work order. */
  readonly body: string
  /** Compact the named conversation before the prompt is admitted. */
  readonly compact?: boolean
}

/** Why a submission was refused before it reached a lane. */
export type SubmitTaskFailureCode = 'duplicate_task_id' | 'invalid_request' | 'remote-development-unavailable'

/** What became of one submission. */
export type SubmitTaskResult =
  | { readonly ok: true; readonly taskId: string; readonly state: 'queued' | 'running' }
  | { readonly ok: false; readonly code: SubmitTaskFailureCode; readonly error: string }

/** Where a task stands, from the engine's point of view. */
export type EngineTaskState = 'queued' | 'running' | 'finished' | 'unknown'

/** One finished attempt, as read queries and events report it. */
export interface FinishedTaskResult {
  /** Task the result answers. */
  readonly taskId: string
  /** Terminal state. */
  readonly status: ResultStatus
  /** Conversation that ran it, or empty when none was ever established. */
  readonly session_id: string
  /** Directory the task named. */
  readonly cwd: string
  /** Whole seconds the attempt took. */
  readonly duration_sec: number
  /** Failure reason, present exactly for `error`. */
  readonly error?: string
  /** Estimated tokens the conversation's next request would cost. */
  readonly context_tokens?: number
  /** Routed context-window capacity of that conversation, when known. */
  readonly context_window?: number
  /** How full the window is, as a three-decimal fraction, when both figures are known. */
  readonly context_ratio?: number
  /** Whether a requested pre-dispatch compaction ran. */
  readonly compacted?: boolean
  /** Result text, already truncated to the configured budget. */
  readonly body: string
}

/** What one `getTask` call is allowed to report. */
export interface TaskViewOptions {
  /** Samples to return at most, from 1 to `PROGRESS_MAX_LIMIT`. */
  readonly limit?: number
  /** Only samples this recent, in seconds; `0` means no window. */
  readonly windowSec?: number
}

/** What one task currently is. */
export interface TaskView {
  /** Lifecycle state. */
  readonly state: EngineTaskState
  /** Progress of a running attempt; absent for every other state. */
  readonly progress?: ProgressSnapshot
  /** Result of a finished task; absent for every other state. */
  readonly result?: FinishedTaskResult
}

/** Observable state of the worker. */
export interface WorkerStatus {
  /** Earliest task currently being executed, or `undefined` when idle. */
  readonly running: string | undefined
  /** All tasks currently being executed, in start order. */
  readonly runningIds: readonly string[]
  /** Task ids waiting behind running ones, in arrival order within their lanes. */
  readonly queuedIds: readonly string[]
  /** Most recently finished result. */
  readonly last: { readonly id: string; readonly status: ResultStatus } | undefined
  /** Counters since this worker was constructed. */
  readonly stats: {
    /** Tasks accepted by {@link WorkerEngine.submitTask}. */
    readonly submitted: number
    /** Results recorded, including cancelled-before-start results. */
    readonly finished: number
    /** Tasks whose recorded result is a cancellation. */
    readonly cancelled: number
  }
}

/** One live conversation, as `getSession` reports it. */
export interface SessionView {
  /** Conversation identity. */
  readonly session_id: string
  /** Live turn state, or `cold` when this process holds no Agent for it. */
  readonly state: 'idle' | 'running' | 'cold'
  /**
   * Remote target (`user@host:/path`) when the conversation's directory sits
   * under a remote anchor; absent for every local conversation.
   */
  readonly remote?: string
  /** Estimated tokens the next request would cost. */
  readonly context_tokens?: number
  /** Routed context-window capacity, when known. */
  readonly context_window?: number
  /** How full the window is, as a three-decimal fraction, when both figures are known. */
  readonly context_ratio?: number
}

/** What `GET /v1/remotes` reports: whether remotes exist, and what they are. */
export interface RemotesResult {
  /** Whether a remote-development service is mounted in this composition. */
  readonly available: boolean
  /** Configured machines, secret-free; empty when unavailable. */
  readonly machines: readonly RemoteMachineSummary[]
  /** Anchors ensured so far, joined with their machines; empty when unavailable. */
  readonly anchors: readonly RemoteAnchorSummary[]
}

/** One permission request waiting for the orchestrator. */
export interface PendingApprovalPayload {
  /** Approval id a decision must name. */
  readonly approvalId: string
  /** Task whose turn is blocked. */
  readonly taskId: string
  /** Conversation running that task. */
  readonly sessionId: string
  /** Tool whose operation needs a decision. */
  readonly toolName: string
  /** Exact host tool call, when the host supplied one. */
  readonly callId?: string
  /** Why the host is asking, in the asker's own words. */
  readonly reason?: string
  /** Localized presentation of the reason, flattened to its `en` text. */
  readonly displayReason?: string
  /** Raw arguments of the call, already truncated for display. */
  readonly toolArguments?: string
  /** Progress of the blocked task at the moment it asked. */
  readonly progress: ProgressSnapshot
}

/** One question batch waiting for the orchestrator's answer. */
export interface PendingQuestionPayload {
  /** Question id an answer must name. */
  readonly questionId: string
  /** Task whose turn is blocked. */
  readonly taskId: string
  /** Conversation running that task. */
  readonly sessionId: string
  /** Every question in the batch, exactly as the host asked it. */
  readonly questions: readonly AskUserQuestionItem[]
  /** Exact host tool call, when the host supplied one. */
  readonly callId?: string
  /** Whether the host's own foreground wait is timed and needs a claim. */
  readonly timed?: boolean
  /** Progress of the blocked task at the moment it asked. */
  readonly progress: ProgressSnapshot
}

/** What became of one cancel request. */
export type CancelOutcome = 'cancelled_queued' | 'cancelling_running' | 'already_finished' | 'unknown'

/** The acknowledgement one cancel produces. */
export interface CancelTaskResult {
  /** Whether the engine could act on the request. */
  readonly ok: boolean
  /** Which branch the task was found in. */
  readonly outcome: CancelOutcome
  /** Explanation, present exactly when `ok` is false. */
  readonly error?: string
}

/** One decision on a pending approval. */
export interface ApprovalDecisionInput {
  /** What to tell the host: allow once, refuse, or hand it to its own answerers. */
  readonly decision: EngineApprovalDecision
  /**
   * Why the decision was made.
   *
   * The host's own answer shape has no field for an explanation, so this is
   * accepted for the transport's audit trail rather than forwarded.
   */
  readonly reason?: string
}

/** What became of one approval decision. */
export type AnswerApprovalResult =
  | {
    readonly ok: true
    readonly outcome: 'applied'
    /**
     * Task whose turn the approval blocked.
     *
     * Returned so a client that answered with `--wait` knows which event stream
     * to attach to without having to remember the request it read earlier.
     */
    readonly taskId: string
  }
  | {
    readonly ok: false
    readonly code: 'not_found' | 'invalid_decision'
    readonly error: string
  }

/** One action on a pending question batch. */
export interface QuestionAnswerInput {
  /** Answer the batch, withdraw it, or hand it to the host's own answerers. */
  readonly action: EngineQuestionAction
  /** Answers for an `answer` action; validated against the pending batch. */
  readonly answers?: readonly AskUserQuestionAnswerItem[]
  /** Why the batch was withdrawn, when it was. */
  readonly reason?: string
}

/** What became of one question answer. */
export type AnswerQuestionResult =
  | {
    readonly ok: true
    readonly outcome: 'answered' | 'cancelled' | 'delegated'
    /**
     * Task whose turn the question blocked.
     *
     * Returned so a client that answered with `--wait` knows which event stream
     * to attach to without having to remember the request it read earlier.
     */
    readonly taskId: string
  }
  | {
    readonly ok: false
    readonly code: 'not_found' | 'invalid_action' | 'invalid_answers'
    readonly error: string
  }

/** One fact a subscriber receives while a task moves through its lifecycle. */
export type TaskEvent =
  | {
    readonly type: 'snapshot'
    readonly taskId: string
    readonly state: EngineTaskState
    readonly progress?: ProgressSnapshot
    readonly result?: FinishedTaskResult
    readonly pendingApproval?: PendingApprovalPayload
    readonly pendingQuestion?: PendingQuestionPayload
  }
  | { readonly type: 'progress'; readonly taskId: string; readonly progress: ProgressSnapshot }
  | { readonly type: 'approval_required'; readonly taskId: string; readonly approval: PendingApprovalPayload }
  | { readonly type: 'question_required'; readonly taskId: string; readonly question: PendingQuestionPayload }
  | { readonly type: 'finished'; readonly taskId: string; readonly result: FinishedTaskResult }

/** One event sink a subscriber supplies. */
export type TaskEventListener = (event: TaskEvent) => void

/** One serial execution lane, keyed by session or ephemeral task id. */
interface Lane {
  readonly queue: TaskQueue
  draining: boolean
}

/** Per-attempt state for a task currently inside a turn. */
interface Attempt {
  readonly task: InboxTask
  readonly abort: AbortController
  readonly progress: ProgressBuffer
  readonly startedAt: number
  /** Why the upstream cancelled it, kept until the result is built. */
  cancelReason: string | undefined
  /** Approval this attempt is blocked on, while one is pending. */
  pendingApprovalId: string | undefined
  /** Question this attempt is blocked on, while one is pending. */
  pendingQuestionId: string | undefined
}

/** One permission request waiting for the orchestrator. */
interface PendingApproval {
  readonly payload: PendingApprovalPayload
  readonly attempt: Attempt
  readonly settle: (answer: ApprovalAnswer) => void
  /** Remove the abort listener the request installed. */
  readonly detach: () => void
}

/** One question batch waiting for the orchestrator's answer. */
interface PendingQuestion {
  readonly payload: PendingQuestionPayload
  readonly attempt: Attempt
  /** Questions the answer must cover, kept for validation. */
  readonly questions: readonly AskUserQuestionItem[]
  readonly settle: (answer: QuestionAnswerResult) => void
  /** Remove the abort listener the request installed. */
  readonly detach: () => void
}

/** What one submission's validation produced. */
type SubmissionValidation =
  | { readonly ok: true; readonly task: InboxTask }
  | { readonly ok: false; readonly code: SubmitTaskFailureCode; readonly error: string }

/**
 * Derive the serial lane key for one task.
 *
 * Tasks naming the same conversation share a lane so they run one after another;
 * tasks that will open a brand new conversation get their own ephemeral lane and
 * start immediately without waiting on anything else.
 * @param task - task to place.
 * @returns lane key.
 */
function laneKey(task: InboxTask): string {
  return task.sessionId === '' ? `ephemeral:${task.id}` : `session:${task.sessionId}`
}

/**
 * Clamp a requested sample limit into what the progress block accepts.
 * @param requested - value the caller asked for, if any.
 * @returns an integer in `[1, PROGRESS_MAX_LIMIT]`.
 */
function clampLimit(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return PROGRESS_DEFAULT_LIMIT
  return Math.min(PROGRESS_MAX_LIMIT, Math.max(1, Math.floor(requested)))
}

/**
 * Clamp a requested sample window.
 * @param requested - seconds the caller asked for, if any.
 * @returns a non-negative integer; `0` means no window.
 */
function clampWindow(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return 0
  return Math.max(0, Math.floor(requested))
}

/**
 * Repeat the upstream's own explanation under a cancellation body.
 *
 * Both cancellation paths — dequeued before it started, and stopped mid-turn —
 * write fixed prose that says what the state means, and the one thing that makes
 * it specific is the reason the request carried.
 * @param body - fixed cancellation text.
 * @param reason - the request's `reason`; empty or absent when it gave none.
 * @returns the body, with the reason below it when there is one.
 */
function withCancelReason(body: string, reason: string | undefined): string {
  if (reason === undefined || reason === '') return body
  return `${body}\n\nReason: ${reason}`
}

/**
 * Forward the worker's lifetime abort into one task's controller.
 *
 * A composite signal would be shorter, but it cannot answer why an attempt
 * ended, and `AbortSignal.any` leaves a listener on the long-lived lifetime
 * signal for every task ever run.
 * @param lifetime - the worker's own signal.
 * @param task - controller owned by this task.
 * @returns disposer to call when the task settles.
 */
function forwardAbort(lifetime: AbortSignal, task: AbortController): () => void {
  if (lifetime.aborted) {
    task.abort(ABORT_PLUGIN_STOPPED)
    return () => {}
  }
  const forward = (): void => { task.abort(ABORT_PLUGIN_STOPPED) }
  lifetime.addEventListener('abort', forward, { once: true })
  return () => { lifetime.removeEventListener('abort', forward) }
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param error - thrown value.
 * @returns a message safe to log and to report.
 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable thrown value>'
  }
}

/** One in-memory worker: lanes, lifecycle, approvals, questions, and events. */
export class WorkerEngine {
  private readonly options: WorkerEngineOptions
  private readonly lanes = new Map<string, Lane>()
  private readonly running = new Map<string, Attempt>()
  private readonly finished = new Map<string, FinishedTaskResult>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly pendingQuestions = new Map<string, PendingQuestion>()
  private readonly subscribers = new Map<string, Set<TaskEventListener>>()
  private readonly executions = new Set<Promise<void>>()
  private readonly lifetime = new AbortController()
  private last: { readonly id: string; readonly status: ResultStatus } | undefined
  private submitted = 0
  private finishedCount = 0
  private cancelledCount = 0

  /**
   * Bind this worker to its collaborators.
   * @param options - port, configuration source, and logger.
   */
  constructor(options: WorkerEngineOptions) {
    this.options = options
  }

  /**
   * Accept one task, or explain why it cannot be accepted.
   *
   * The id check is deliberate about the difference between "invalid" and
   * "duplicate": a malformed id is the caller's mistake to fix, while a
   * duplicate is a task this worker already knows — queued, running, or holding
   * a cached result — and silently replacing it would lose whichever state the
   * caller did not intend to discard.
   * @param input - the task to accept.
   * @returns the accepted identity and its initial state, or the refusal.
   */
  submitTask(input: SubmitTaskInput): SubmitTaskResult {
    const validated = this.validateSubmission(input)
    if (!validated.ok) return { ok: false, code: validated.code, error: validated.error }
    const task = validated.task
    const lane = this.laneFor(task)
    lane.queue.enqueue(task)
    this.submitted += 1
    const state: 'queued' | 'running' = lane.draining || lane.queue.size > 1 ? 'queued' : 'running'
    void this.drainLane(laneKey(task), lane)
    return { ok: true, taskId: task.id, state }
  }

  /**
   * Read the worker's observable state.
   * @returns what a status surface reports.
   */
  getStatus(): WorkerStatus {
    const runningIds = [...this.running.keys()]
    return {
      running: runningIds[0],
      runningIds,
      queuedIds: this.queuedIds(),
      last: this.last,
      stats: {
        submitted: this.submitted,
        finished: this.finishedCount,
        cancelled: this.cancelledCount,
      },
    }
  }

  /**
   * Read where one task stands.
   *
   * The answer order is the lifecycle order: a task this worker is holding is
   * `running` even while its result is being recorded, then one waiting in a
   * lane is `queued`, then a cached result makes it `finished`, and everything
   * else is `unknown` — the signal that a dispatch was lost.
   * @param taskId - task identity.
   * @param options - sample limit and window for a running task's progress.
   * @returns the reported state.
   */
  getTask(taskId: string, options: TaskViewOptions = {}): TaskView {
    const attempt = this.running.get(taskId)
    if (attempt !== undefined) {
      return {
        state: 'running',
        progress: this.snapshotFor(attempt, clampLimit(options.limit), clampWindow(options.windowSec)),
      }
    }
    if (this.isQueued(taskId)) return { state: 'queued' }
    const result = this.finished.get(taskId)
    if (result !== undefined) return { state: 'finished', result }
    return { state: 'unknown' }
  }

  /**
   * Read one conversation's live state and context level.
   *
   * A conversation this process holds no Agent for is reported `cold` — the
   * same answer the directory protocol gives — and the measurement may still
   * read it without waking it. A port that cannot measure loses the numbers, not
   * the state.
   * @param sessionId - conversation to read.
   * @param signal - cancellation for the measurement.
   * @returns the reported state and whatever numbers could be read.
   */
  async getSession(sessionId: string, signal?: AbortSignal): Promise<SessionView> {
    const live = this.options.port.status(sessionId)
    let measurement: ContextMeasurement | undefined
    try {
      measurement = await this.options.port.measure?.(sessionId, signal)
    } catch {
      // A measurement that refuses this session is a missing number, not a
      // failed read: the state alone is still worth reporting.
      measurement = undefined
    }
    const tokens = measurement?.contextTokens
    const window = measurement?.contextWindow
    const ratio = contextRatio(tokens, window)
    const remote = this.remoteTargetForSession(sessionId)
    return {
      session_id: sessionId,
      state: live ?? 'cold',
      ...(remote === undefined ? {} : { remote }),
      ...(tokens === undefined ? {} : { context_tokens: tokens }),
      ...(window === undefined ? {} : { context_window: window }),
      ...(ratio === undefined ? {} : { context_ratio: ratio }),
    }
  }

  /**
   * List the conversations the port can enumerate.
   *
   * A port with no enumeration has none; the empty list is the honest answer for
   * a deployment that cannot see its own live sessions, not a failure.
   *
   * A conversation rooted under a remote anchor carries that anchor's remote
   * target, derived from its recorded `cwd` on every listing so a hot-reloaded
   * remote service is never stale.
   * @returns one summary per live conversation.
   */
  listSessions(): readonly SessionSummary[] {
    const summaries = this.options.port.listSessions?.() ?? []
    return summaries.map((summary) => {
      if (summary.remote !== undefined || summary.cwd === undefined) return summary
      const remote = this.remoteTargetForPath(summary.cwd)
      return remote === undefined ? summary : { ...summary, remote }
    })
  }

  /**
   * Report the configured remote machines and anchors.
   *
   * Unavailable is a normal answer, not a failure: a composition without the
   * remote-development plugin has no remotes, and a caller asking is told so
   * once, in one boolean, rather than by an error it must special-case.
   * @returns whether remotes exist, and their secret-free summaries.
   */
  listRemotes(): RemotesResult {
    const port = this.options.remoteDevelopment
    if (port === undefined || port.isAvailable?.() === false) {
      return { available: false, machines: [], anchors: [] }
    }
    const machines = port.listMachines()
    const anchors = port.listAnchors()
    return {
      available: true,
      machines: Array.isArray(machines) ? machines : [],
      anchors: Array.isArray(anchors) ? anchors : [],
    }
  }

  /**
   * Ensure the anchor for one remote target and report where it landed.
   *
   * Awaited even though the service is synchronous, so a transport resolving
   * a `remote` target before submission accepts either shape. An unmounted
   * service is a {@link RemoteDevelopmentUnavailableError}, which the transport
   * answers as its own refusal rather than a generic invalid request.
   * @param remote - machine query and absolute remote path.
   * @returns the ensured anchor: local directory, remote path, and machine.
   * @throws when the target is malformed, no service is mounted, or the
   *   service refuses the machine or path.
   */
  async ensureRemoteAnchor(remote: RemoteTargetInput): Promise<EnsureAnchorResult> {
    const machine = typeof remote?.machine === 'string' ? remote.machine.trim() : ''
    const path = typeof remote?.path === 'string' ? remote.path.trim() : ''
    if (machine === '' || path === '') {
      throw new Error('remote must name a non-empty "machine" and a non-empty "path"')
    }
    const port = this.options.remoteDevelopment
    if (port === undefined || port.isAvailable?.() === false) {
      throw new RemoteDevelopmentUnavailableError(
        'remote-development-unavailable: the remote-development service'
        + ' (dsh-remote-development) is not mounted in this composition',
      )
    }
    const ensured = await port.ensureAnchor(machine, path)
    if (ensured === null || typeof ensured !== 'object'
      || typeof ensured.dir !== 'string' || ensured.dir === '') {
      throw new Error('remote-development ensureAnchor did not return an anchor directory')
    }
    return ensured
  }

  /**
   * Map a local directory to the remote anchor it sits under, when it does.
   *
   * Every failure — no service mounted, a refusing port, a path under no
   * anchor — reads as `null`: the callers ask only to annotate a local path,
   * and an annotation that cannot be made must never break the read asking
   * for it.
   * @param localPath - local directory to classify.
   * @returns the anchor summary, or `null` when the path is not remote.
   */
  anchorForPath(localPath: string): RemoteAnchorSummary | null {
    const port = this.options.remoteDevelopment
    if (port === undefined || port.isAvailable?.() === false) return null
    try {
      const anchor = port.anchorForPath(localPath)
      if (anchor === null || typeof anchor !== 'object') return null
      const candidate = anchor as unknown as Record<string, unknown>
      if (typeof candidate.remotePath !== 'string') return null
      if (candidate.kind === 'wsl') {
        // A WSL anchor is named by its distribution; host/port/username are
        // synthetic or may be absent in a leaner service summary.
        if (candidate.distro !== undefined && typeof candidate.distro !== 'string') return null
        if (candidate.host !== undefined && typeof candidate.host !== 'string') return null
        return anchor
      }
      if (typeof candidate.username !== 'string' || typeof candidate.host !== 'string'
        || typeof candidate.port !== 'number') return null
      return anchor
    } catch {
      return null
    }
  }

  /**
   * Render the remote target for a local directory, when it is under an anchor.
   * @param localPath - local directory to classify.
   * @returns `user@host:/path` or `wsl:<distro>:/path` text, or `undefined` for
   *   a local directory.
   */
  remoteTargetForPath(localPath: string): string | undefined {
    const anchor = this.anchorForPath(localPath)
    return anchor === null ? undefined : formatRemoteTarget(anchor)
  }

  /**
   * Run one command directly through the exec port, with no model turn.
   *
   * The caller's defaults are completed here — `read-only` mode, the default
   * exec timeout — so every port behind this one sees a fully specified
   * request. A result that omits its directory is credited with the requested
   * one, and a result with no remote target of its own gains the anchor target
   * for the directory it ran in.
   * @param input - command, directory, and limits.
   * @returns how the command ended.
   * @throws {@link ShellUnavailableError} when no shell service is mounted.
   */
  async runExec(input: ExecCommandInput): Promise<ExecCommandResult> {
    const port = this.options.exec
    if (port === undefined || port.isAvailable?.() === false) {
      throw new ShellUnavailableError(
        'shell-unavailable: cannot execute a command because no shell service'
        + ' (@deepseek-ai/dsh-shell) is mounted in this composition',
      )
    }
    const request: ExecCommandInput = {
      cwd: input.cwd,
      command: input.command,
      mode: input.mode ?? 'read-only',
      timeoutMs: input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      ...(input.remote === undefined ? {} : { remote: input.remote }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }
    const result = typeof port.execute === 'function'
      ? await port.execute(request)
      : await (port.exec as NonNullable<ExecPort['exec']>)(request)
    const remote = result.remote ?? input.remote ?? this.remoteTargetForPath(input.cwd)
    return {
      ...result,
      cwd: typeof result.cwd === 'string' && result.cwd !== '' ? result.cwd : input.cwd,
      exitCode: result.exitCode ?? null,
      signal: result.signal ?? null,
      timedOut: result.timedOut === true,
      aborted: result.aborted === true,
      durationMs: typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)
        ? result.durationMs
        : 0,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      ...(remote === undefined ? {} : { remote }),
    }
  }

  /**
   * Alias of {@link WorkerEngine.runExec} under the exec surface's own verb.
   * @param input - command, directory, and limits.
   * @returns how the command ended.
   */
  async execCommand(input: ExecCommandInput): Promise<ExecCommandResult> {
    return await this.runExec(input)
  }

  private requireFsPort(): FsPort {
    const port = this.options.fs
    if (port === undefined || port.isAvailable?.() === false) {
      throw new FsUnavailableError(
        'fs-unavailable: cannot perform file operations because no filesystem service'
        + ' (@deepseek-ai/dsh-fs) is mounted in this composition',
      )
    }
    return port
  }

  /**
   * Read a line-paginated slice of a file directly through `ctx.fs`.
   * @param input - directory, path, and line/character bounds.
   * @returns the file slice and metadata.
   * @throws {@link FsUnavailableError} when no filesystem service is mounted.
   */
  async readFile(input: FsReadInput): Promise<FsReadResult> {
    const port = this.requireFsPort()
    const remote = input.remote ?? this.remoteTargetForPath(input.cwd)
    const result = await port.readFile({
      ...input,
      ...(remote === undefined ? {} : { remote }),
    })
    const annotated = result.remote ?? remote
    return {
      ...result,
      ...(annotated === undefined ? {} : { remote: annotated }),
    }
  }

  /**
   * Apply one or more exact-match edits to a file directly through `ctx.fs`.
   * @param input - directory, path, sandbox mode, and edit items.
   * @returns the new version and compact unified diff.
   * @throws {@link FsUnavailableError} when no filesystem service is mounted.
   */
  async editFile(input: FsEditInput): Promise<FsEditResult> {
    const port = this.requireFsPort()
    const remote = input.remote ?? this.remoteTargetForPath(input.cwd)
    const result = await port.editFile({
      ...input,
      mode: input.mode ?? 'edit',
      ...(remote === undefined ? {} : { remote }),
    })
    const annotated = result.remote ?? remote
    return {
      ...result,
      ...(annotated === undefined ? {} : { remote: annotated }),
    }
  }

  /**
   * Create or overwrite a UTF-8 text file directly through `ctx.fs`.
   * @param input - directory, path, sandbox mode, and content.
   * @returns operation kind, size summary, and new version.
   * @throws {@link FsUnavailableError} when no filesystem service is mounted.
   */
  async writeFile(input: FsWriteInput): Promise<FsWriteResult> {
    const port = this.requireFsPort()
    const remote = input.remote ?? this.remoteTargetForPath(input.cwd)
    const result = await port.writeFile({
      ...input,
      mode: input.mode ?? 'edit',
      ...(remote === undefined ? {} : { remote }),
    })
    const annotated = result.remote ?? remote
    return {
      ...result,
      ...(annotated === undefined ? {} : { remote: annotated }),
    }
  }

  /**
   * Stop one task, or report that there is nothing to stop.
   *
   * The branch order is load-bearing. A queued task is taken out of its lane and
   * recorded as cancelled immediately, because nothing has run and nobody is
   * waiting on a turn. A running task only has its attempt aborted: its own
   * `execute` settles the result, which is what keeps the reason and the
   * 0-tool-call hint in one place. A finished task is never overwritten —
   * overwriting a result the upstream may already have read is worse than
   * reporting that it is too late — and everything else is `unknown`.
   * @param taskId - task to stop.
   * @param reason - the upstream's own explanation, repeated in the result.
   * @returns which branch the task was found in.
   */
  cancelTask(taskId: string, reason?: string): CancelTaskResult {
    const removed = this.removeQueued(taskId)
    if (removed !== undefined) {
      const result: FinishedTaskResult = {
        taskId: removed.id,
        status: 'error',
        session_id: removed.sessionId,
        cwd: removed.cwd,
        duration_sec: 0,
        error: 'cancelled',
        body: this.truncate(withCancelReason(CANCELLED_BEFORE_START, reason)),
      }
      this.recordFinished(result)
      this.cancelledCount += 1
      this.publish(removed.id, { type: 'finished', taskId: removed.id, result })
      return { ok: true, outcome: 'cancelled_queued' }
    }
    const attempt = this.running.get(taskId)
    if (attempt !== undefined) {
      // The turn reports its own result through `execute`: this only starts the
      // stop. The reason is stashed on the attempt because the abort channel
      // carries only which of the two causes it was.
      attempt.cancelReason = reason
      attempt.abort.abort(CANCELLED_ABORT)
      return { ok: true, outcome: 'cancelling_running' }
    }
    if (this.finished.has(taskId)) return { ok: true, outcome: 'already_finished' }
    return {
      ok: false,
      outcome: 'unknown',
      error: `no task or finished result named ${JSON.stringify(taskId)} exists in this worker`,
    }
  }

  /**
   * Apply one decision to a pending approval.
   *
   * `delegate` is a real outcome, not a no-op: it hands the request to the
   * host's next answerer, which is how a deployment that does not want the
   * orchestrator deciding keeps its own window in charge.
   * @param approvalId - approval to settle.
   * @param input - the decision.
   * @returns whether the decision was applied.
   */
  answerApproval(approvalId: string, input: ApprovalDecisionInput): AnswerApprovalResult {
    const decision = input.decision
    if (!ENGINE_APPROVAL_DECISIONS.some(candidate => candidate === decision)) {
      return {
        ok: false,
        code: 'invalid_decision',
        error: `approval decision must be one of ${ENGINE_APPROVAL_DECISIONS.join(' | ')},`
          + ` got ${JSON.stringify(String(decision))}`,
      }
    }
    const entry = this.pendingApprovals.get(approvalId)
    if (entry === undefined) {
      return {
        ok: false,
        code: 'not_found',
        error: `no approval with id ${JSON.stringify(approvalId)} is pending;`
          + ' it was answered, withdrawn, or the task ended',
      }
    }
    this.resolveApproval(approvalId, decision)
    return { ok: true, outcome: 'applied', taskId: entry.payload.taskId }
  }

  /**
   * Apply one action to a pending question batch.
   *
   * A validation failure is returned *without* settling the question: the
   * orchestrator can fix the batch and try again under the same id, which is the
   * same promise the directory protocol makes when it refuses an answer file.
   * @param questionId - question batch to act on.
   * @param input - the action and, for `answer`, the batch it covers.
   * @returns whether the action was applied.
   */
  answerQuestion(questionId: string, input: QuestionAnswerInput): AnswerQuestionResult {
    const action = input.action
    if (!ENGINE_QUESTION_ACTIONS.some(candidate => candidate === action)) {
      return {
        ok: false,
        code: 'invalid_action',
        error: `question action must be one of ${ENGINE_QUESTION_ACTIONS.join(' | ')},`
          + ` got ${JSON.stringify(String(action))}`,
      }
    }
    const entry = this.pendingQuestions.get(questionId)
    if (entry === undefined) {
      return {
        ok: false,
        code: 'not_found',
        error: `no question with id ${JSON.stringify(questionId)} is pending;`
          + ' it was answered, withdrawn, or the task ended',
      }
    }
    if (action === 'answer') {
      const answers = input.answers ?? []
      const invalid = validateQuestionAnswers(entry.questions, answers)
      if (invalid !== undefined) {
        // The pending batch stays in place on purpose: the caller may resubmit.
        return { ok: false, code: 'invalid_answers', error: invalid }
      }
      this.resolveQuestion(questionId, { kind: 'answered', answers })
      return { ok: true, outcome: 'answered', taskId: entry.payload.taskId }
    }
    if (action === 'cancel') {
      this.resolveQuestion(questionId, {
        kind: 'cancelled',
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      })
      return { ok: true, outcome: 'cancelled', taskId: entry.payload.taskId }
    }
    this.resolveQuestion(questionId, { kind: 'delegate' })
    return { ok: true, outcome: 'delegated', taskId: entry.payload.taskId }
  }

  /**
   * Read one pending approval without settling it.
   * @param approvalId - approval identity.
   * @returns the payload, or `undefined` when nothing is pending under that id.
   */
  getPendingApproval(approvalId: string): PendingApprovalPayload | undefined {
    return this.pendingApprovals.get(approvalId)?.payload
  }

  /**
   * Read one pending question batch without settling it.
   * @param questionId - question identity.
   * @returns the payload, or `undefined` when nothing is pending under that id.
   */
  getPendingQuestion(questionId: string): PendingQuestionPayload | undefined {
    return this.pendingQuestions.get(questionId)?.payload
  }

  /**
   * Watch one task.
   *
   * The initial snapshot is delivered synchronously before this returns, so a
   * client that subscribes right after submitting cannot miss the race between
   * the submission and the event stream: whatever already happened is in the
   * snapshot, and everything later arrives as an event.
   * @param taskId - task to watch.
   * @param listener - sink for the snapshot and every later event.
   * @returns the disposer that stops delivery to this listener.
   */
  subscribeTask(taskId: string, listener: TaskEventListener): () => void {
    let listeners = this.subscribers.get(taskId)
    if (listeners === undefined) {
      listeners = new Set()
      this.subscribers.set(taskId, listeners)
    }
    listeners.add(listener)
    listener(this.snapshotEvent(taskId))
    return () => {
      const current = this.subscribers.get(taskId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.subscribers.delete(taskId)
    }
  }

  /**
   * Stop the worker.
   *
   * Queued lanes are dropped, every running attempt is aborted with
   * {@link ABORT_PLUGIN_STOPPED} so its own `execute` records `plugin-stopped`,
   * and every pending approval or question is withdrawn so no host turn waits on
   * an answer nobody can give anymore. Subscribers are released last, after the
   * aborted attempts settle, so a client still sees the final `finished` event.
   */
  async stop(): Promise<void> {
    this.lifetime.abort()
    for (const lane of this.lanes.values()) lane.queue.clear()
    this.lanes.clear()
    for (const approvalId of [...this.pendingApprovals.keys()]) this.resolveApproval(approvalId, 'cancelled')
    this.pendingApprovals.clear()
    for (const questionId of [...this.pendingQuestions.keys()]) {
      this.resolveQuestion(questionId, {
        kind: 'cancelled',
        reason: 'the worker stopped before the question was answered',
      })
    }
    this.pendingQuestions.clear()
    await Promise.allSettled([...this.executions])
    this.subscribers.clear()
  }

  /**
   * Check one submission and turn it into the dispatcher's task shape.
   * @param input - the submitted task.
   * @returns the accepted task, or the refusal.
   */
  private validateSubmission(input: SubmitTaskInput): SubmissionValidation {
    const hasCwd = input.cwd !== undefined
    const hasRemote = input.remote !== undefined
    if (hasCwd && hasRemote) {
      return {
        ok: false,
        code: 'invalid_request',
        error: 'cwd and remote are mutually exclusive; pass exactly one of them',
      }
    }
    let cwd: string
    if (hasRemote) {
      // Resolved synchronously because the remote service is: the anchor it
      // ensures is the local directory the task then runs in, validated below
      // exactly like a directly named `cwd`. A transport that resolves the
      // anchor itself (the HTTP surface, which can await) passes only `cwd`.
      const remote = input.remote as RemoteTargetInput
      const machine = typeof remote?.machine === 'string' ? remote.machine : ''
      const remotePath = typeof remote?.path === 'string' ? remote.path : ''
      if (machine.trim() === '' || remotePath.trim() === '') {
        return {
          ok: false,
          code: 'invalid_request',
          error: 'remote must name a non-empty "machine" and a non-empty "path"',
        }
      }
      const port = this.options.remoteDevelopment
      if (port === undefined || port.isAvailable?.() === false) {
        return {
          ok: false,
          code: 'remote-development-unavailable',
          error: 'remote-development-unavailable: this task names a remote machine but the'
            + ' remote-development service (dsh-remote-development) is not mounted in this composition',
        }
      }
      let dir: unknown
      try {
        const ensured = port.ensureAnchor(machine, remotePath) as EnsureAnchorResult | null
        dir = ensured?.dir
      } catch (error) {
        return { ok: false, code: 'invalid_request', error: describe(error) }
      }
      if (typeof dir !== 'string' || dir === '') {
        return {
          ok: false,
          code: 'invalid_request',
          error: 'remote-development ensureAnchor did not return an anchor directory',
        }
      }
      cwd = dir
    } else {
      const given = input.cwd
      if (typeof given !== 'string' || given === '') {
        return { ok: false, code: 'invalid_request', error: 'cwd is required and must be a non-empty string' }
      }
      cwd = given
    }
    if (cwd.includes('\0')) {
      return { ok: false, code: 'invalid_request', error: 'cwd must not contain NUL' }
    }
    if (!isAbsolute(cwd)) {
      return {
        ok: false,
        code: 'invalid_request',
        error: `cwd must be an absolute path, got ${JSON.stringify(cwd)}`,
      }
    }

    const mode = TASK_MODES.find(candidate => candidate === input.mode)
    if (mode === undefined) {
      return {
        ok: false,
        code: 'invalid_request',
        error: `mode must be one of ${TASK_MODES.join(' | ')}, got ${JSON.stringify(String(input.mode))}`,
      }
    }

    if (typeof input.body !== 'string' || input.body.trim() === '') {
      return { ok: false, code: 'invalid_request', error: 'body is required and must not be empty' }
    }

    const rawSessionId = input.session_id
    if (rawSessionId !== undefined && typeof rawSessionId !== 'string') {
      return { ok: false, code: 'invalid_request', error: 'session_id must be a string when present' }
    }
    const sessionId = (rawSessionId ?? '').trim()
    if (/\s/u.test(sessionId)) {
      return { ok: false, code: 'invalid_request', error: 'session_id must not contain whitespace' }
    }

    const compact = input.compact
    if (compact !== undefined && typeof compact !== 'boolean') {
      return { ok: false, code: 'invalid_request', error: 'compact must be a boolean when present' }
    }

    let id: string
    if (input.id === undefined) {
      id = this.newTaskId()
    } else {
      if (typeof input.id !== 'string' || input.id === '') {
        return { ok: false, code: 'invalid_request', error: 'id must be a non-empty string when present' }
      }
      if (!isFileId(input.id)) {
        return {
          ok: false,
          code: 'invalid_request',
          error: `id must match [A-Za-z0-9][A-Za-z0-9._-]*, got ${JSON.stringify(input.id)}`,
        }
      }
      id = input.id
    }

    if (this.isKnown(id)) {
      return {
        ok: false,
        code: 'duplicate_task_id',
        error: `task ${JSON.stringify(id)} is already queued, running, or finished in this worker;`
          + ' ids must be unique',
      }
    }

    return {
      ok: true,
      task: {
        id,
        cwd,
        sessionId,
        mode,
        compact: compact ?? false,
        body: input.body.trim(),
      },
    }
  }

  /**
   * Get or create the lane one task belongs on.
   * @param task - task to place.
   * @returns its lane.
   */
  private laneFor(task: InboxTask): Lane {
    const key = laneKey(task)
    const existing = this.lanes.get(key)
    if (existing !== undefined) return existing
    const lane: Lane = { queue: new TaskQueue(), draining: false }
    this.lanes.set(key, lane)
    return lane
  }

  /** @returns waiting task ids across all lanes. */
  private queuedIds(): string[] {
    const ids: string[] = []
    for (const lane of this.lanes.values()) ids.push(...lane.queue.waitingIds())
    return ids
  }

  /**
   * Test whether one task is waiting in any lane.
   * @param id - task id.
   * @returns whether it is queued.
   */
  private isQueued(id: string): boolean {
    for (const lane of this.lanes.values()) {
      if (lane.queue.has(id)) return true
    }
    return false
  }

  /**
   * Test whether this worker already knows one task id.
   * @param id - candidate task id.
   * @returns whether it is queued, running, or cached.
   */
  private isKnown(id: string): boolean {
    return this.running.has(id) || this.finished.has(id) || this.isQueued(id)
  }

  /**
   * Remove one waiting task from whichever lane holds it.
   * @param id - task id.
   * @returns the removed task, or `undefined` when it was not queued.
   */
  private removeQueued(id: string): InboxTask | undefined {
    for (const [key, lane] of this.lanes) {
      const removed = lane.queue.remove(id)
      if (removed !== undefined) {
        if (!lane.draining && lane.queue.size === 0) this.lanes.delete(key)
        return removed
      }
    }
    return undefined
  }

  /**
   * Execute queued tasks in one lane serially until that lane drains.
   * @param key - lane key.
   * @param lane - lane state.
   */
  private async drainLane(key: string, lane: Lane): Promise<void> {
    if (lane.draining) return
    lane.draining = true
    try {
      for (;;) {
        const task = lane.queue.dequeue()
        if (task === undefined) return
        const execution = this.execute(task)
        this.executions.add(execution)
        try {
          await execution
        } finally {
          this.executions.delete(execution)
        }
      }
    } finally {
      lane.draining = false
      if (lane.queue.size === 0 && this.lanes.get(key) === lane) this.lanes.delete(key)
    }
  }

  /**
   * Run one task and record its result.
   *
   * A host failure — no session controller, a refused prompt — is recorded as an
   * `error` result rather than thrown: the caller is waiting for an outcome, and
   * a silently vanished task would leave it waiting forever.
   * @param task - the task to run.
   */
  private async execute(task: InboxTask): Promise<void> {
    const startedAt = Date.now()
    const abort = new AbortController()
    const releaseAbort = forwardAbort(this.lifetime.signal, abort)
    // Progress is bound to this attempt, not to the worker: a query answered
    // after the result is recorded must not see this task's samples again.
    const attempt: Attempt = {
      task,
      abort,
      progress: new ProgressBuffer(startedAt),
      startedAt,
      cancelReason: undefined,
      pendingApprovalId: undefined,
      pendingQuestionId: undefined,
    }
    this.running.set(task.id, attempt)
    let outcome: DispatchOutcome
    try {
      outcome = await dispatchTask(this.options.port, task, {
        signal: abort.signal,
        onProgress: (event) => {
          attempt.progress.record(event)
          this.publish(task.id, {
            type: 'progress',
            taskId: task.id,
            progress: this.snapshotFor(attempt, PROGRESS_DEFAULT_LIMIT, 0),
          })
        },
        onApproval: request => this.requestApproval(attempt, request),
        onQuestion: request => this.requestQuestion(attempt, request),
      })
    } catch (error: unknown) {
      const message = describe(error)
      outcome = { sessionId: task.sessionId, status: 'error', body: message, error: message }
    }
    try {
      // Measured after the turn, not before: the number the caller wants is the
      // occupancy of the conversation it is about to continue.
      const measurement = await this.measuredContext(outcome.sessionId)
      const tokens = measurement?.contextTokens
      const window = measurement?.contextWindow
      const ratio = contextRatio(tokens, window)
      const body = outcome.error === 'cancelled'
        ? withCancelReason(outcome.body, attempt.cancelReason)
        : outcome.body
      const result: FinishedTaskResult = {
        taskId: task.id,
        status: outcome.status,
        session_id: outcome.sessionId,
        cwd: task.cwd,
        duration_sec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(tokens === undefined ? {} : { context_tokens: tokens }),
        ...(window === undefined ? {} : { context_window: window }),
        ...(ratio === undefined ? {} : { context_ratio: ratio }),
        ...(outcome.compacted === undefined ? {} : { compacted: outcome.compacted }),
        body: this.truncate(body),
      }
      this.recordFinished(result)
      if (result.error === 'cancelled') this.cancelledCount += 1
      this.publish(task.id, { type: 'finished', taskId: task.id, result })
    } finally {
      // A turn that ended while a permission or question was pending leaves no
      // one to answer it, so the blocked host promise is settled too.
      this.settleAttemptApprovals(attempt)
      this.settleAttemptQuestions(attempt)
      releaseAbort()
      // Released only once the result is recorded: a read in this window must
      // see `running` or `finished`, never `unknown`.
      if (this.running.get(task.id) === attempt) this.running.delete(task.id)
    }
  }

  /**
   * Read one conversation's context level for a finished result.
   * @param sessionId - conversation the attempt ran in, or empty when none was.
   * @returns the measurement, or `undefined` when no service answered.
   */
  private async measuredContext(sessionId: string): Promise<ContextMeasurement | undefined> {
    if (sessionId === '') return undefined
    try {
      return await this.options.port.measure?.(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Read one live conversation's context level, without failing the read.
   * @param sessionId - conversation to measure, when one is known.
   * @returns the measurement, or `undefined`.
   */
  private liveContext(sessionId: string | undefined): ContextMeasurement | undefined {
    if (sessionId === undefined) return undefined
    try {
      return this.options.port.liveContext?.(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Render the remote target one conversation was rooted under, when it was.
   *
   * The directory comes from the port's own per-session read when it has one,
   * else from its listing — either way without waking a cold conversation —
   * and a port that refuses both reads simply leaves the session unannotated.
   * @param sessionId - conversation to classify.
   * @returns `user@host:/path` text, or `undefined` for a local conversation.
   */
  private remoteTargetForSession(sessionId: string): string | undefined {
    let cwd: string | undefined
    try {
      cwd = this.options.port.sessionCwd?.(sessionId)
    } catch {
      cwd = undefined
    }
    if (cwd === undefined) {
      try {
        const summaries = this.options.port.listSessions?.() ?? []
        cwd = summaries.find(summary => summary.session_id === sessionId)?.cwd
      } catch {
        cwd = undefined
      }
    }
    return cwd === undefined ? undefined : this.remoteTargetForPath(cwd)
  }

  /**
   * Build one progress snapshot, including the live context level.
   * @param attempt - the attempt whose samples are read.
   * @param limit - samples to report.
   * @param windowSec - sample window in seconds; `0` means unlimited.
   * @returns the snapshot to embed in an answer, request, or event.
   */
  private snapshotFor(attempt: Attempt, limit: number, windowSec: number): ProgressSnapshot {
    const context = this.liveContext(attempt.progress.runningSessionId)
    return attempt.progress.snapshot({
      limit,
      windowSec,
      maxChars: this.options.config().maxProgressChars,
      ...(context === undefined ? {} : { context }),
    })
  }

  /**
   * Cut a result body to the configured budget.
   * @param body - complete body.
   * @returns the body, or its head plus the truncation marker.
   */
  private truncate(body: string): string {
    return truncateResult(body, this.options.config().maxResultChars)
  }

  /**
   * Store one finished result, evicting the oldest when the cache is full.
   *
   * The cache is a plain insertion-ordered map: a re-recorded id moves to the
   * newest position, and every read leaves the order alone, so eviction is
   * "oldest result first" without a second bookkeeping structure.
   * @param result - result to store.
   */
  private recordFinished(result: FinishedTaskResult): void {
    this.finished.delete(result.taskId)
    this.finished.set(result.taskId, result)
    this.finishedCount += 1
    this.last = { id: result.taskId, status: result.status }
    const max = Math.max(1, this.options.config().maxFinishedTasks ?? DEFAULT_MAX_FINISHED_TASKS)
    while (this.finished.size > max) {
      const oldest = this.finished.keys().next().value
      if (oldest === undefined) break
      this.finished.delete(oldest)
    }
  }

  /**
   * Deliver one event to every subscriber of a task.
   *
   * A listener that throws is reported and skipped: one broken client must not
   * take the event stream of the others down with it.
   * @param taskId - task the event belongs to.
   * @param event - the event.
   */
  private publish(taskId: string, event: TaskEvent): void {
    const listeners = this.subscribers.get(taskId)
    if (listeners === undefined) return
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: task listener for ${taskId} threw: ${describe(error)}`)
      }
    }
  }

  /**
   * Build the event a new subscriber receives first.
   * @param taskId - task being watched.
   * @returns its current snapshot.
   */
  private snapshotEvent(taskId: string): TaskEvent {
    const view = this.getTask(taskId)
    const approval = this.pendingApprovalForTask(taskId)
    const question = this.pendingQuestionForTask(taskId)
    return {
      type: 'snapshot',
      taskId,
      state: view.state,
      ...(view.progress === undefined ? {} : { progress: view.progress }),
      ...(view.result === undefined ? {} : { result: view.result }),
      ...(approval === undefined ? {} : { pendingApproval: approval }),
      ...(question === undefined ? {} : { pendingQuestion: question }),
    }
  }

  /**
   * Find the approval one task is blocked on, when one is.
   * @param taskId - task identity.
   * @returns the pending payload, or `undefined`.
   */
  private pendingApprovalForTask(taskId: string): PendingApprovalPayload | undefined {
    const attempt = this.running.get(taskId)
    const approvalId = attempt?.pendingApprovalId
    if (approvalId !== undefined) return this.pendingApprovals.get(approvalId)?.payload
    for (const entry of this.pendingApprovals.values()) {
      if (entry.payload.taskId === taskId) return entry.payload
    }
    return undefined
  }

  /**
   * Find the question one task is blocked on, when one is.
   * @param taskId - task identity.
   * @returns the pending payload, or `undefined`.
   */
  private pendingQuestionForTask(taskId: string): PendingQuestionPayload | undefined {
    const attempt = this.running.get(taskId)
    const questionId = attempt?.pendingQuestionId
    if (questionId !== undefined) return this.pendingQuestions.get(questionId)?.payload
    for (const entry of this.pendingQuestions.values()) {
      if (entry.payload.taskId === taskId) return entry.payload
    }
    return undefined
  }

  /**
   * Publish one permission request and wait for the orchestrator's decision.
   *
   * `forwardApprovals: false` delegates every request to the host's own
   * answerers; the switch is read per request, so a settings edit reaches a
   * running worker.
   * @param attempt - the attempt whose turn is blocked.
   * @param request - the host's request.
   * @returns the answer to give the host.
   */
  private requestApproval(attempt: Attempt, request: ApprovalRequestInfo): Promise<ApprovalAnswer> {
    if (!this.options.config().forwardApprovals) return Promise.resolve('delegate')
    if (request.signal.aborted) return Promise.resolve('cancelled')
    const progress = this.snapshotFor(attempt, REQUEST_PROGRESS_LIMIT, 0)
    const approvalId = this.newApprovalId()
    const payload: PendingApprovalPayload = {
      approvalId,
      taskId: attempt.task.id,
      // The progress buffer knows the session the dispatch created; the task may
      // have started with an empty `session_id`.
      sessionId: progress.session_id ?? attempt.task.sessionId,
      toolName: request.toolName,
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason }),
      ...(request.toolArguments === undefined ? {} : { toolArguments: request.toolArguments }),
      progress,
    }
    attempt.pendingApprovalId = approvalId
    attempt.progress.setPendingApproval({
      approval_id: approvalId,
      tool_name: request.toolName,
      reason: request.reason ?? null,
    })
    return new Promise<ApprovalAnswer>((resolve) => {
      let detach: () => void = () => {}
      const entry: PendingApproval = { payload, attempt, settle: resolve, detach: () => { detach() } }
      this.pendingApprovals.set(approvalId, entry)
      const onAbort = (): void => { this.resolveApproval(approvalId, 'cancelled') }
      request.signal.addEventListener('abort', onAbort, { once: true })
      detach = () => { request.signal.removeEventListener('abort', onAbort) }
      if (request.signal.aborted) {
        onAbort()
        return
      }
      this.publish(attempt.task.id, {
        type: 'approval_required',
        taskId: attempt.task.id,
        approval: payload,
      })
    })
  }

  /**
   * Settle one pending approval exactly once.
   * @param approvalId - approval to settle.
   * @param answer - what to tell the host.
   */
  private resolveApproval(approvalId: string, answer: ApprovalAnswer): void {
    const entry = this.pendingApprovals.get(approvalId)
    if (entry === undefined) return
    this.pendingApprovals.delete(approvalId)
    entry.detach()
    if (entry.attempt.pendingApprovalId === approvalId) {
      entry.attempt.pendingApprovalId = undefined
      entry.attempt.progress.clearPendingApproval()
    }
    entry.settle(answer)
  }

  /**
   * Withdraw every approval one attempt still has pending.
   * @param attempt - the attempt that ended.
   */
  private settleAttemptApprovals(attempt: Attempt): void {
    for (const [approvalId, entry] of [...this.pendingApprovals]) {
      if (entry.attempt === attempt) this.resolveApproval(approvalId, 'cancelled')
    }
  }

  /**
   * Publish one question batch and wait for the orchestrator's answer.
   *
   * `forwardQuestions: false` delegates every batch to the host's own answerers;
   * the switch is read per batch, so a settings edit reaches a running worker.
   * @param attempt - the attempt whose turn is blocked.
   * @param request - the host's request.
   * @returns the answer to give the host.
   */
  private requestQuestion(attempt: Attempt, request: QuestionRequestInfo): Promise<QuestionAnswerResult> {
    if (!this.options.config().forwardQuestions) return Promise.resolve({ kind: 'delegate' })
    if (request.signal.aborted) return Promise.resolve({ kind: 'cancelled' })
    if (request.questions.length === 0) {
      return Promise.resolve({
        kind: 'cancelled',
        reason: 'dsh-task-inbox was asked to forward an empty question batch',
      })
    }
    const progress = this.snapshotFor(attempt, REQUEST_PROGRESS_LIMIT, 0)
    const questionId = this.newQuestionId()
    const payload: PendingQuestionPayload = {
      questionId,
      taskId: attempt.task.id,
      sessionId: progress.session_id ?? attempt.task.sessionId,
      questions: request.questions,
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.timed === true ? { timed: true } : {}),
      progress,
    }
    const first = request.questions[0]
    attempt.pendingQuestionId = questionId
    attempt.progress.setPendingQuestion({
      question_id: questionId,
      question_count: request.questions.length,
      first_question: first?.question ?? '',
      intent: first?.intent?.kind ?? null,
    })
    return new Promise<QuestionAnswerResult>((resolve) => {
      let detach: () => void = () => {}
      const entry: PendingQuestion = {
        payload,
        attempt,
        questions: request.questions,
        settle: resolve,
        detach: () => { detach() },
      }
      this.pendingQuestions.set(questionId, entry)
      const onAbort = (): void => {
        this.resolveQuestion(questionId, {
          kind: 'cancelled',
          reason: 'the question was withdrawn before it was answered',
        })
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
      detach = () => { request.signal.removeEventListener('abort', onAbort) }
      if (request.signal.aborted) {
        onAbort()
        return
      }
      this.publish(attempt.task.id, {
        type: 'question_required',
        taskId: attempt.task.id,
        question: payload,
      })
    })
  }

  /**
   * Settle one pending question exactly once.
   * @param questionId - question to settle.
   * @param answer - what to tell the host.
   */
  private resolveQuestion(questionId: string, answer: QuestionAnswerResult): void {
    const entry = this.pendingQuestions.get(questionId)
    if (entry === undefined) return
    this.pendingQuestions.delete(questionId)
    entry.detach()
    if (entry.attempt.pendingQuestionId === questionId) {
      entry.attempt.pendingQuestionId = undefined
      entry.attempt.progress.clearPendingQuestion()
    }
    entry.settle(answer)
  }

  /**
   * Withdraw every question one attempt still has pending.
   * @param attempt - the attempt that ended.
   */
  private settleAttemptQuestions(attempt: Attempt): void {
    for (const [questionId, entry] of [...this.pendingQuestions]) {
      if (entry.attempt === attempt) {
        this.resolveQuestion(questionId, {
          kind: 'cancelled',
          reason: 'the task ended before the question was answered',
        })
      }
    }
  }

  /**
   * Generate a task id that is not already known to this worker.
   * @returns the new id.
   */
  private newTaskId(): string {
    for (;;) {
      const candidate = `t-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
      if (!this.isKnown(candidate)) return candidate
    }
  }

  /**
   * Generate an approval id that no pending request is using.
   * @returns the new id.
   */
  private newApprovalId(): string {
    for (;;) {
      const candidate = `ap-${randomBytes(6).toString('hex')}`
      if (!this.pendingApprovals.has(candidate)) return candidate
    }
  }

  /**
   * Generate a question id that no pending request is using.
   * @returns the new id.
   */
  private newQuestionId(): string {
    for (;;) {
      const candidate = `q-${randomBytes(6).toString('hex')}`
      if (!this.pendingQuestions.has(candidate)) return candidate
    }
  }
}
