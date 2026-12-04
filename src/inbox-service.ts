/**
 * The worker: one directory, one lane per conversation, concurrent across sessions.
 *
 * Everything that decides *whether* a task runs lives here, and everything that
 * decides *where* it runs lives in `dispatch.ts`. Keeping them apart is what
 * makes the routing rule testable: this module can be driven with a fake
 * directory and a fake port.
 *
 * Tasks targeting the same `session_id` share a serial FIFO lane so instructions
 * never interleave inside one conversation. Tasks targeting different sessions —
 * or starting fresh conversations with an empty `session_id` — run in separate
 * lanes concurrently, even when they work in the same repository directory.
 *
 * The same scan also answers queries and acts on cancels. Neither joins a task
 * queue: a query is a read of this worker's own state, so it must not wait
 * behind a task that may run for minutes, and a cancel exists precisely because
 * waiting for that task is no longer wanted. Both are answered from memory and
 * from the directory, never from a model.
 *
 * Finished files are optionally archived by age, for an upstream that forgets
 * to clean up after itself. Nothing a request still needs is ever moved, and the
 * upstream may archive on its own instead — the consumer is the only one that
 * knows a file was fully read.
 *
 * @module dsh-task-inbox/inbox-service
 */

import type { InboxDirectory } from './inbox-directory.ts'
import { InboxDirectory as Directory, PUBLISH_RENAME_BUDGET_MS, WATCH_DEBOUNCE_MS } from './inbox-directory.ts'
import { TaskQueue } from './queue.ts'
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
} from './dispatch.ts'
import {
  formatApprovalAck,
  formatApprovalRequest,
  makeApprovalId,
  parseApprovalDecision,
  type ApprovalAck,
  type InboxApprovalRequest,
} from './approval.ts'
import {
  formatQuestionAck,
  formatQuestionRequest,
  makeQuestionId,
  parseQuestionAnswer,
  validateQuestionAnswers,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionItem,
  type InboxQuestionRequest,
  type QuestionAck,
} from './question.ts'
import {
  formatResult,
  parseResult,
  parseTask,
  truncateResult,
  type InboxResult,
  type InboxTask,
  type ResultStatus,
} from './protocol.ts'
import {
  formatCancelAck,
  parseCancel,
  type CancelAck,
  type InboxCancel,
} from './cancel.ts'
import {
  formatAnswer,
  parseQuery,
  type InboxAnswer,
  type InboxQuery,
  type SessionPayload,
  type StatusPayload,
  type TaskPayload,
  type TaskResult,
} from './query.ts'
import { ProgressBuffer, type ProgressSnapshot } from './progress.ts'
import { contextRatio, type ContextMeasurement } from './measure.ts'
import type { InboxConfig } from './config.ts'

/** What the last finished task reported. */
export interface LastResult {
  /** Task identity. */
  readonly id: string
  /** State it reported. */
  readonly status: ResultStatus
}

/** Observable state of the worker. */
export interface InboxStatus {
  /** Whether a directory is being watched. */
  readonly watching: boolean
  /** Watched directory, when one is bound. */
  readonly dir: string | undefined
  /** Task ids waiting behind running ones, in arrival order within their lanes. */
  readonly queuedIds: readonly string[]
  /** Earliest task currently being executed, or `undefined` when idle. */
  readonly running: string | undefined
  /** All tasks currently being executed, in start order. */
  readonly runningIds: readonly string[]
  /** Most recently published result. */
  readonly last: LastResult | undefined
  /** Queries answered since this watcher started. */
  readonly answered: number
  /** Cancel requests acknowledged since this watcher started. */
  readonly cancels: number
  /** Longest a query can wait for its answer, in milliseconds. */
  readonly answerBoundMs: number
}

/**
 * Bound one query answer can take, in milliseconds.
 *
 * A scan is triggered either by `fs.watch` after the debounce or by the fallback
 * interval, so a query waits at most one interval plus the debounce. The answer
 * is then written under a `.tmp` name and renamed, which may spend the rename
 * retry budget. The sum is the deadline an upstream should apply before calling
 * a query failed: past it, the plugin is not watching the directory at all.
 * @param sweepIntervalMs - configured fallback scan interval.
 * @returns the worst case, in milliseconds.
 */
export function answerBoundMs(sweepIntervalMs: number): number {
  return sweepIntervalMs + WATCH_DEBOUNCE_MS + PUBLISH_RENAME_BUDGET_MS
}

/** Narrow logging surface, so tests need no cordis logger. */
export interface InboxLogger {
  /**
   * Record one non-fatal problem.
   * @param message - what failed.
   */
  warn(message: string): void
}

/** Collaborators one worker needs. */
export interface InboxServiceOptions {
  /** Host capabilities for running a task. */
  readonly port: SessionPort
  /** Current configuration; read per use so a settings edit takes effect. */
  readonly config: () => InboxConfig
  /** Non-fatal problem reporting. */
  readonly logger: InboxLogger
}

/**
 * How often an archive sweep may run, in milliseconds.
 *
 * Age is measured in hours, so a sweep every ten minutes is already far more
 * often than needed; the interval exists only to keep a large directory from
 * being re-`stat`ed once per scan.
 */
export const ARCHIVE_SWEEP_INTERVAL_MS = 10 * 60_000

/** Message written for a task the upstream cancelled before it started. */
const CANCELLED_BEFORE_START = 'The upstream agent cancelled this task before it started; nothing ran'
  + ' and no conversation was opened. Dispatch it again if it is wanted after all.'

/** Message written for a task a restart interrupted. */
const INTERRUPTED_MESSAGE = 'interrupted by a harness restart before this task wrote its result;'
  + ' re-dispatch it to retry. The task file was not restored, because re-running an edit'
  + ' on a half-applied tree is worse than asking for a fresh attempt.'

/** One serial execution lane, keyed by session or ephemeral task id. */
interface Lane {
  readonly queue: TaskQueue
  draining: boolean
}

/** Per-attempt state for a task currently inside a turn. */
interface RunningAttempt {
  readonly task: InboxTask
  readonly abort: AbortController
  readonly progress: ProgressBuffer
  cancelReason: string | undefined
  /** Approval this attempt is blocked on, while one is pending. */
  pendingApprovalId: string | undefined
  /** Question this attempt is blocked on, while one is pending. */
  pendingQuestionId: string | undefined
}

/**
 * One permission request waiting for the orchestrator.
 *
 * The entry owns the promise the host's turn is blocked on and the cleanup of
 * the published request file. Every settle path — a decision, a cancel, the
 * turn ending, the plugin stopping — goes through {@link InboxService.resolveApproval}
 * so the file, the progress summary, and the promise cannot disagree.
 */
interface PendingApproval {
  readonly approvalId: string
  readonly task: InboxTask
  readonly attempt: RunningAttempt
  readonly directory: InboxDirectory
  readonly settle: (answer: ApprovalAnswer) => void
  /** Remove the abort listener the request installed. */
  readonly detach: () => void
}

/**
 * One question batch waiting for the orchestrator's answer.
 *
 * The entry owns the questions the answer must cover, the promise the host's
 * turn is blocked on, and the cleanup of the published request file. Every
 * settle path — an answer, a cancel, the turn ending, the plugin stopping —
 * goes through {@link InboxService.resolveQuestion} so the file, the progress
 * summary, and the promise cannot disagree.
 */
interface PendingQuestion {
  readonly questionId: string
  readonly task: InboxTask
  readonly attempt: RunningAttempt
  readonly directory: InboxDirectory
  /** Questions the answer must cover, kept for validation after the file is read. */
  readonly questions: readonly AskUserQuestionItem[]
  readonly settle: (answer: QuestionAnswerResult) => void
  /** Remove the abort listener the request installed. */
  readonly detach: () => void
}

/** How many approval ids this process remembers, so a late decision reads `expired`. */
const SEEN_APPROVAL_LIMIT = 200

/** How many question ids this process remembers, so a late answer reads `expired`. */
const SEEN_QUESTION_LIMIT = 200

/**
 * Derive the serial lane key for one task.
 *
 * Tasks naming the same `session_id` share a lane so they run one after another;
 * tasks with an empty `session_id` open a brand new conversation, so each gets
 * its own ephemeral lane and starts immediately without waiting on other tasks.
 * @param task - parsed task.
 * @returns lane key.
 */
function laneKey(task: InboxTask): string {
  return task.sessionId === '' ? `ephemeral:${task.id}` : `session:${task.sessionId}`
}

/** One inbox worker. */
export class InboxService {
  private readonly options: InboxServiceOptions
  private directory: InboxDirectory | undefined
  private stopWatching: (() => void) | undefined
  private readonly lanes = new Map<string, Lane>()
  private readonly handled = new Set<string>()
  private readonly runningTasks = new Map<string, RunningAttempt>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly seenApprovals = new Set<string>()
  private readonly pendingQuestions = new Map<string, PendingQuestion>()
  private readonly seenQuestions = new Set<string>()
  private scanning = false
  private last: LastResult | undefined
  private answeredQueries = 0
  private answeredCancels = 0
  private lastArchiveAt = 0
  private lifetime = new AbortController()

  /**
   * Bind this worker to its collaborators.
   * @param options - port, configuration source, and logger.
   */
  constructor(options: InboxServiceOptions) {
    this.options = options
  }

  /** @returns the watched directory, when one is bound. */
  get dir(): string | undefined {
    return this.directory?.dir
  }

  /**
   * Read the worker's observable state.
   * @returns the status a command reports.
   */
  status(): InboxStatus {
    const runningIds = [...this.runningTasks.keys()]
    return {
      watching: this.stopWatching !== undefined,
      dir: this.dir,
      queuedIds: this.queuedIds(),
      running: runningIds[0],
      runningIds,
      last: this.last,
      answered: this.answeredQueries,
      cancels: this.answeredCancels,
      answerBoundMs: answerBoundMs(this.options.config().sweepIntervalMs),
    }
  }

  /**
   * Bind a directory and start working through what is already in it.
   *
   * Recovery runs before the watcher: a claim file left by a previous process
   * is reported as interrupted, so the upstream learns its task did not finish
   * instead of waiting for a result that will never be written. Queries left by
   * a previous process are answered by the first scan instead, because their
   * answer is a read that did not go stale.
   * @param dir - absolute inbox directory.
   */
  async start(dir: string): Promise<void> {
    await this.stop()
    const directory = new Directory(dir)
    await directory.ensure()
    this.directory = directory
    this.lifetime = new AbortController()
    this.lastArchiveAt = 0
    await this.recoverInterrupted(directory)
    this.stopWatching = directory.watch(() => { void this.scan() }, this.options.config().sweepIntervalMs)
    await this.scan()
    this.maybeArchive()
  }

  /** Stop watching, drop what is queued, and cancel all running turns. */
  async stop(): Promise<void> {
    this.stopWatching?.()
    this.stopWatching = undefined
    this.lifetime.abort()
    for (const lane of this.lanes.values()) lane.queue.clear()
    this.lanes.clear()
    this.handled.clear()
    // A stopped worker has nobody left to answer a pending permission, so every
    // published request is withdrawn and its blocked promise settled.
    for (const approvalId of [...this.pendingApprovals.keys()]) {
      await this.resolveApproval(approvalId, 'cancelled')
    }
    this.pendingApprovals.clear()
    this.seenApprovals.clear()
    // A question is answered by the same rule: nobody is left to take the
    // answer, so the published request is withdrawn and the host's turn told
    // the question can no longer be answered.
    for (const questionId of [...this.pendingQuestions.keys()]) {
      await this.resolveQuestion(questionId, { kind: 'cancelled' })
    }
    this.pendingQuestions.clear()
    this.seenQuestions.clear()
    this.directory = undefined
    this.runningTasks.clear()
    this.answeredQueries = 0
    this.answeredCancels = 0
  }

  /**
   * Act on every cancel, apply every decision and question answer, answer every
   * query, then accept every claimable task.
   *
   * The order is the order of urgency. A cancel decides what *not* to do, so it
   * runs before this scan can start a task the upstream just abandoned, and
   * before a query that would report a state about to change. A decision and a
   * question answer both unblock a turn that is waiting on the orchestrator, so
   * they come before queries and new work. Queries come next so an answer never
   * waits for a task that arrived in the same scan. A scan failure is logged
   * rather than thrown: the interval will try again, and a transient directory
   * error must not take the watcher down with it.
   */
  async scan(): Promise<void> {
    // Overlapping scans would answer the same query twice and race for the same
    // claim. The next interval re-runs whatever this pass skipped.
    if (this.scanning) return
    this.scanning = true
    try {
      const directory = this.directory
      if (directory === undefined) return
      await this.answerCancels(directory)
      // A decision is the most urgent thing in the directory: a task is blocked
      // on it, and the orchestrator measured its wait in the request file. It
      // runs after cancels (never grant a permission to a task already
      // abandoned) and before queries and new work.
      await this.answerApprovalDecisions(directory)
      // A question answer unblocks a turn just as urgently: the model is
      // waiting on the same seam, and a question left unanswered looks like a
      // stall to everyone reading progress.
      await this.answerQuestionAnswers(directory)
      await this.answerQueries(directory)
      await this.acceptTasks(directory)
      this.maybeArchive()
    } finally {
      this.scanning = false
    }
  }

  /**
   * Move finished files nobody has read into `archive/YYYY-MM/`.
   *
   * Runs on its own schedule rather than inline with every scan, and only when
   * `archiveAfterHours` is set. A file that moves here stops answering a `task`
   * query, because that query reads the result file: archiving trades a stale
   * answer for a directory that does not grow without bound.
   * @returns how many files moved.
   */
  async archiveExpired(): Promise<number> {
    const directory = this.directory
    const hours = this.options.config().archiveAfterHours
    if (directory === undefined || hours <= 0) return 0
    try {
      return (await directory.archiveExpired(hours * 3_600_000)).length
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot archive finished files in ${directory.dir}: ${describe(error)}`)
      return 0
    }
  }

  /** Run an archive sweep when the configured age and the sweep interval allow one. */
  private maybeArchive(): void {
    if (this.options.config().archiveAfterHours <= 0) return
    const now = Date.now()
    if (now - this.lastArchiveAt < ARCHIVE_SWEEP_INTERVAL_MS) return
    this.lastArchiveAt = now
    void this.archiveExpired()
  }

  /**
   * Accept every published task file.
   * @param directory - bound directory.
   */
  private async acceptTasks(directory: InboxDirectory): Promise<void> {
    let ids: string[]
    try {
      ids = await directory.listTasks()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list ${directory.dir}: ${describe(error)}`)
      return
    }
    for (const id of ids) await this.accept(directory, id)
  }

  /**
   * Publish one permission request and wait for the orchestrator's decision.
   *
   * The request file embeds the task's progress snapshot and the arguments of
   * the call that asked, so the orchestrator can judge scope without spending a
   * `task` query. While it waits the attempt's progress reports the pending
   * approval, which is what keeps a blocked turn from looking stalled.
   *
   * `forwardApprovals: false` delegates every request to the host's own
   * answerers; that switch is read here, per request, so a settings edit reaches
   * a running worker.
   * @param attempt - the attempt whose turn is blocked.
   * @param request - the host's request.
   * @returns the answer to give the host.
   */
  private async requestApproval(attempt: RunningAttempt, request: ApprovalRequestInfo): Promise<ApprovalAnswer> {
    if (!this.options.config().forwardApprovals) return 'delegate'
    const directory = this.directory
    if (directory === undefined) return 'delegate'
    if (request.signal.aborted) return 'cancelled'
    const progress = this.snapshotFor(attempt.progress, 10, 0)
    const approvalId = makeApprovalId(attempt.task.id)
    const document: InboxApprovalRequest = {
      approvalId,
      taskId: attempt.task.id,
      // The progress buffer knows the session the dispatch created; the task
      // may have started with an empty `session_id`.
      sessionId: progress.session_id ?? attempt.task.sessionId,
      toolName: request.toolName,
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason }),
      ...(request.toolArguments === undefined ? {} : { toolArguments: request.toolArguments }),
      progress,
    }
    try {
      await directory.publishApproval(approvalId, formatApprovalRequest(document))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish approval ${approvalId}: ${describe(error)}`)
      // Fail closed: the operation the permission would unlock stays undone.
      return 'cancelled'
    }
    this.rememberApproval(approvalId)
    attempt.pendingApprovalId = approvalId
    attempt.progress.setPendingApproval({
      approval_id: approvalId,
      tool_name: request.toolName,
      reason: request.reason ?? null,
    })
    return await new Promise<ApprovalAnswer>((resolve) => {
      let detach: () => void = () => {}
      const entry: PendingApproval = {
        approvalId,
        task: attempt.task,
        attempt,
        directory,
        settle: resolve,
        detach: () => { detach() },
      }
      this.pendingApprovals.set(approvalId, entry)
      const onAbort = (): void => { void this.resolveApproval(approvalId, 'cancelled') }
      request.signal.addEventListener('abort', onAbort, { once: true })
      detach = () => { request.signal.removeEventListener('abort', onAbort) }
      if (request.signal.aborted) onAbort()
    })
  }

  /**
   * Settle one pending approval exactly once.
   *
   * The file is withdrawn, the progress summary cleared, and the blocked promise
   * resolved in that order, so a `task` query or a client watching the directory
   * never sees the three disagree. Every path that ends a pending approval goes
   * through here, which is what makes a decision racing a cancel harmless.
   * @param approvalId - approval to settle.
   * @param answer - what to tell the host.
   */
  private async resolveApproval(approvalId: string, answer: ApprovalAnswer): Promise<void> {
    const entry = this.pendingApprovals.get(approvalId)
    if (entry === undefined) return
    this.pendingApprovals.delete(approvalId)
    entry.detach()
    if (entry.attempt.pendingApprovalId === approvalId) {
      entry.attempt.pendingApprovalId = undefined
      entry.attempt.progress.clearPendingApproval()
    }
    try {
      await entry.directory.dropApproval(approvalId)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot withdraw approval ${approvalId}: ${describe(error)}`)
    }
    entry.settle(answer)
  }

  /**
   * Withdraw every approval one attempt still has pending.
   *
   * Called when its turn is over: the operation can no longer proceed, so the
   * request file must not stay around to be answered.
   * @param attempt - the attempt that ended.
   */
  private async settleAttemptApprovals(attempt: RunningAttempt): Promise<void> {
    for (const [approvalId, entry] of [...this.pendingApprovals]) {
      if (entry.attempt === attempt) await this.resolveApproval(approvalId, 'cancelled')
    }
  }

  /**
   * Remember one published approval id, so a late decision reads `expired`
   * rather than `unknown`.
   * @param approvalId - id this worker generated.
   */
  private rememberApproval(approvalId: string): void {
    this.seenApprovals.add(approvalId)
    if (this.seenApprovals.size <= SEEN_APPROVAL_LIMIT) return
    const oldest = this.seenApprovals.values().next().value
    if (oldest !== undefined) this.seenApprovals.delete(oldest)
  }

  /**
   * Apply every approval decision the directory holds.
   *
   * Claimed decisions come first: a claim file is this worker's own leftover
   * from an acknowledgement that did not finish. A decision whose approval is no
   * longer pending is still acknowledged — silence would leave the client
   * waiting for a receipt that is not coming.
   * @param directory - bound directory.
   */
  private async answerApprovalDecisions(directory: InboxDirectory): Promise<void> {
    let claimed: string[] = []
    try {
      claimed = await directory.listClaimedApprovalDecisions()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list claimed approval decisions: ${describe(error)}`)
    }
    for (const id of claimed) await this.answerApprovalDecision(directory, id)
    let published: string[] = []
    try {
      published = await directory.listApprovalDecisions()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list approval decisions: ${describe(error)}`)
      return
    }
    for (const id of published) {
      try {
        if (await directory.hasApprovalAck(id)) continue
        if (!await directory.claimApprovalDecision(id)) continue
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot take approval decision ${id}: ${describe(error)}`)
        continue
      }
      await this.answerApprovalDecision(directory, id)
    }
  }

  /**
   * Apply one claimed decision, acknowledge it, then release the claim.
   *
   * Acknowledgement comes before release for the same reason as every other
   * channel: a failed write keeps the claim so the next scan retries, while a
   * silent failure would leave the client blocked.
   * @param directory - bound directory.
   * @param id - approval id.
   */
  private async answerApprovalDecision(directory: InboxDirectory, id: string): Promise<void> {
    let source: string
    try {
      source = await directory.readClaimedApprovalDecision(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot read approval decision ${id}: ${describe(error)}`)
      return
    }
    try {
      if (await directory.hasApprovalAck(id)) {
        await directory.dropApprovalDecisionClaim(id)
        return
      }
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot inspect the acknowledgement for ${id}: ${describe(error)}`)
      return
    }
    const { ack, answer } = this.approvalAckFor(id, source)
    try {
      await directory.publishApprovalAck(id, formatApprovalAck(ack))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish the acknowledgement for ${id}: ${describe(error)}`)
      return
    }
    // The decision is on disk before the turn resumes: a client that sees its
    // receipt can trust that the permission took effect.
    if (answer !== undefined) await this.resolveApproval(id, answer)
    try {
      await directory.dropApprovalDecisionClaim(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`)
    }
  }

  /**
   * Build the acknowledgement one decision deserves.
   *
   * A malformed decision, a duplicate, and a decision for an approval this
   * process never generated all get a receipt; only the pending case produces
   * an answer for the blocked turn.
   * @param id - approval id.
   * @param source - complete decision file contents.
   * @returns the acknowledgement, plus what to tell the host when it applies.
   */
  private approvalAckFor(
    id: string,
    source: string,
  ): { readonly ack: ApprovalAck; readonly answer?: ApprovalAnswer } {
    const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs)
    const parsed = parseApprovalDecision(id, source)
    if (!parsed.ok) {
      return {
        ack: { approvalId: id, taskId: '', ok: false, outcome: 'unknown', worstCaseMs, error: parsed.error },
      }
    }
    const decision = parsed.decision
    const pending = this.pendingApprovals.get(id)
    if (pending === undefined) {
      const known = this.seenApprovals.has(id)
      return {
        ack: {
          approvalId: id,
          taskId: decision.taskId ?? '',
          ok: false,
          outcome: known ? 'expired' : 'unknown',
          worstCaseMs,
          error: known
            ? 'this approval is no longer pending: the task finished, was cancelled, or the decision already applied'
            : 'this worker never published an approval with that id',
        },
      }
    }
    return {
      ack: {
        approvalId: id,
        taskId: pending.task.id,
        ok: true,
        outcome: decision.decision === 'allow' ? 'allowed' : 'rejected',
        worstCaseMs,
      },
      answer: decision.decision === 'allow' ? 'allowed-once' : 'rejected',
    }
  }

  /**
   * Publish one question batch and wait for the orchestrator's answer.
   *
   * The request file embeds the task's progress snapshot and the whole batch, so
   * the orchestrator can answer without spending a `task` query. While it waits
   * the attempt's progress reports the pending question, which is what keeps a
   * blocked turn from looking stalled.
   *
   * `forwardQuestions: false` delegates every batch to the host's own
   * answerers; that switch is read here, per request, so a settings edit reaches
   * a running worker.
   * @param attempt - the attempt whose turn is blocked.
   * @param request - the host's request.
   * @returns the answer to give the host.
   */
  private async requestQuestion(attempt: RunningAttempt, request: QuestionRequestInfo): Promise<QuestionAnswerResult> {
    if (!this.options.config().forwardQuestions) return { kind: 'delegate' }
    const directory = this.directory
    if (directory === undefined) return { kind: 'delegate' }
    if (request.signal.aborted) return { kind: 'cancelled' }
    if (request.questions.length === 0) {
      return { kind: 'cancelled', reason: 'dsh-task-inbox was asked to forward an empty question batch' }
    }
    const progress = this.snapshotFor(attempt.progress, 10, 0)
    const questionId = makeQuestionId(attempt.task.id)
    const first = request.questions[0]
    const intent = first?.intent?.kind
    const document: InboxQuestionRequest = {
      questionId,
      taskId: attempt.task.id,
      // The progress buffer knows the session the dispatch created; the task
      // may have started with an empty `session_id`.
      sessionId: progress.session_id ?? attempt.task.sessionId,
      questions: request.questions,
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.timed === true ? { timed: true } : {}),
      ...(intent === undefined ? {} : { intent }),
      progress,
    }
    try {
      await directory.publishQuestion(questionId, formatQuestionRequest(document))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish question ${questionId}: ${describe(error)}`)
      // Fail closed: the model gets its question withdrawn rather than silence.
      return { kind: 'cancelled', reason: `the question could not be published: ${describe(error)}` }
    }
    this.rememberQuestion(questionId)
    attempt.pendingQuestionId = questionId
    attempt.progress.setPendingQuestion({
      question_id: questionId,
      question_count: request.questions.length,
      first_question: first?.question ?? '',
      intent: intent ?? null,
    })
    return await new Promise<QuestionAnswerResult>((resolve) => {
      let detach: () => void = () => {}
      const entry: PendingQuestion = {
        questionId,
        task: attempt.task,
        attempt,
        directory,
        questions: request.questions,
        settle: resolve,
        detach: () => { detach() },
      }
      this.pendingQuestions.set(questionId, entry)
      const onAbort = (): void => {
        void this.resolveQuestion(questionId, { kind: 'cancelled', reason: 'the question was withdrawn before it was answered' })
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
      detach = () => { request.signal.removeEventListener('abort', onAbort) }
      if (request.signal.aborted) onAbort()
    })
  }

  /**
   * Settle one pending question exactly once.
   *
   * The file is withdrawn, the progress summary cleared, and the blocked promise
   * resolved in that order, so a `task` query or a client watching the directory
   * never sees the three disagree. Every path that ends a pending question goes
   * through here, which is what makes an answer racing a cancel harmless.
   * @param questionId - question to settle.
   * @param answer - what to tell the host.
   */
  private async resolveQuestion(questionId: string, answer: QuestionAnswerResult): Promise<void> {
    const entry = this.pendingQuestions.get(questionId)
    if (entry === undefined) return
    this.pendingQuestions.delete(questionId)
    entry.detach()
    if (entry.attempt.pendingQuestionId === questionId) {
      entry.attempt.pendingQuestionId = undefined
      entry.attempt.progress.clearPendingQuestion()
    }
    try {
      await entry.directory.dropQuestion(questionId)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot withdraw question ${questionId}: ${describe(error)}`)
    }
    entry.settle(answer)
  }

  /**
   * Withdraw every question one attempt still has pending.
   *
   * Called when its turn is over: nobody is left to answer, so the request file
   * must not stay around to be filled in too late.
   * @param attempt - the attempt that ended.
   */
  private async settleAttemptQuestions(attempt: RunningAttempt): Promise<void> {
    for (const [questionId, entry] of [...this.pendingQuestions]) {
      if (entry.attempt === attempt) {
        await this.resolveQuestion(questionId, {
          kind: 'cancelled',
          reason: 'the task ended before the question was answered',
        })
      }
    }
  }

  /**
   * Remember one published question id, so a late answer reads `expired`
   * rather than `unknown`.
   * @param questionId - id this worker generated.
   */
  private rememberQuestion(questionId: string): void {
    this.seenQuestions.add(questionId)
    if (this.seenQuestions.size <= SEEN_QUESTION_LIMIT) return
    const oldest = this.seenQuestions.values().next().value
    if (oldest !== undefined) this.seenQuestions.delete(oldest)
  }

  /**
   * Apply every question answer the directory holds.
   *
   * Claimed answers come first: a claim file is this worker's own leftover from
   * an acknowledgement that did not finish. An answer whose question is no
   * longer pending is still acknowledged — silence would leave the client
   * waiting for a receipt that is not coming.
   * @param directory - bound directory.
   */
  private async answerQuestionAnswers(directory: InboxDirectory): Promise<void> {
    let claimed: string[] = []
    try {
      claimed = await directory.listClaimedQuestionAnswers()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list claimed question answers: ${describe(error)}`)
    }
    for (const id of claimed) await this.answerQuestion(directory, id)
    let published: string[] = []
    try {
      published = await directory.listQuestionAnswers()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list question answers: ${describe(error)}`)
      return
    }
    for (const id of published) {
      try {
        if (await this.questionAnswerSettled(directory, id)) continue
        if (!await directory.claimQuestionAnswer(id)) continue
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot take question answer ${id}: ${describe(error)}`)
        continue
      }
      await this.answerQuestion(directory, id)
    }
  }

  /**
   * Test whether one answer file is already reflected in a receipt.
   *
   * A refusal deliberately leaves the question pending so a corrected batch can
   * be resubmitted, so only a resolved question makes its acknowledgement final.
   * @param directory - bound directory.
   * @param id - question id.
   * @returns whether a new answer file should be ignored.
   */
  private async questionAnswerSettled(directory: InboxDirectory, id: string): Promise<boolean> {
    if (this.pendingQuestions.has(id)) return false
    return await directory.hasQuestionAck(id)
  }

  /**
   * Apply one claimed answer, acknowledge it, then release the claim.
   *
   * Acknowledgement comes before release for the same reason as every other
   * channel: a failed write keeps the claim so the next scan retries, while a
   * silent failure would leave the client blocked.
   * @param directory - bound directory.
   * @param id - question id.
   */
  private async answerQuestion(directory: InboxDirectory, id: string): Promise<void> {
    let source: string
    try {
      source = await directory.readClaimedQuestionAnswer(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot read question answer ${id}: ${describe(error)}`)
      return
    }
    try {
      if (await this.questionAnswerSettled(directory, id)) {
        await directory.dropQuestionAnswerClaim(id)
        return
      }
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot inspect the acknowledgement for ${id}: ${describe(error)}`)
      return
    }
    const { ack, result } = this.questionAnswerFor(id, source)
    try {
      await directory.publishQuestionAck(id, formatQuestionAck(ack))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish the acknowledgement for ${id}: ${describe(error)}`)
      return
    }
    // The answer is on disk before the turn resumes: a client that sees its
    // receipt can trust that the host received the batch.
    if (result !== undefined) await this.resolveQuestion(id, result)
    try {
      await directory.dropQuestionAnswerClaim(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`)
    }
  }

  /**
   * Build the acknowledgement one answer deserves.
   *
   * A malformed batch, a duplicate, and an answer for a question this process
   * never published all get a receipt; only a valid answer or cancel produces a
   * result for the blocked turn. An invalid answer is refused *without*
   * withdrawing the pending request, so the orchestrator can fix it and
   * resubmit under the same id.
   * @param id - question id.
   * @param source - complete answer file contents.
   * @returns the acknowledgement, plus what to tell the host when it applies.
   */
  private questionAnswerFor(
    id: string,
    source: string,
  ): { readonly ack: QuestionAck; readonly result?: QuestionAnswerResult } {
    const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs)
    const parsed = parseQuestionAnswer(id, source)
    if (!parsed.ok) {
      return {
        ack: { questionId: id, taskId: '', ok: false, outcome: 'unknown', worstCaseMs, error: parsed.error },
      }
    }
    const answer = parsed.answer
    const pending = this.pendingQuestions.get(id)
    if (pending === undefined) {
      const known = this.seenQuestions.has(id)
      return {
        ack: {
          questionId: id,
          taskId: answer.taskId ?? '',
          ok: false,
          outcome: known ? 'expired' : 'unknown',
          worstCaseMs,
          error: known
            ? 'this question is no longer pending: the task finished, was cancelled, or the answer already applied'
            : 'this worker never published a question with that id',
        },
      }
    }
    if (answer.action === 'cancel') {
      return {
        ack: { questionId: id, taskId: pending.task.id, ok: true, outcome: 'cancelled', worstCaseMs },
        result: {
          kind: 'cancelled',
          ...(answer.reason === undefined ? {} : { reason: answer.reason }),
        },
      }
    }
    const validation = validateQuestionAnswers(pending.questions, answer.answers ?? [])
    if (validation !== undefined) {
      return {
        ack: {
          questionId: id,
          taskId: pending.task.id,
          ok: false,
          outcome: 'unknown',
          worstCaseMs,
          error: validation,
        },
      }
    }
    const answers: readonly AskUserQuestionAnswerItem[] = answer.answers ?? []
    return {
      ack: { questionId: id, taskId: pending.task.id, ok: true, outcome: 'answered', worstCaseMs },
      result: { kind: 'answered', answers },
    }
  }

  /**
   * Act on every cancel request the directory holds.
   *
   * Claimed requests come first for the same reason as queries: a claim file is
   * this worker's own leftover from an acknowledgement that did not finish, and
   * acting on a cancel twice is harmless — the second look finds the task gone.
   * @param directory - bound directory.
   */
  private async answerCancels(directory: InboxDirectory): Promise<void> {
    let claimed: string[] = []
    try {
      claimed = await directory.listClaimedCancels()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list claimed cancels in ${directory.dir}: ${describe(error)}`)
    }
    for (const id of claimed) await this.cancelClaimed(directory, id)
    let published: string[] = []
    try {
      published = await directory.listCancels()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list cancels in ${directory.dir}: ${describe(error)}`)
      return
    }
    for (const id of published) {
      try {
        // An acknowledged request is one this worker already acted on; acting
        // again would rewrite the acknowledgement with a later outcome.
        if (await directory.hasCancelAck(id)) continue
        if (!await directory.claimCancel(id)) continue
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot take cancel ${id}: ${describe(error)}`)
        continue
      }
      await this.cancelClaimed(directory, id)
    }
  }

  /**
   * Act on one claimed cancel request and release its claim.
   *
   * The claim is released only once the acknowledgement is on disk, so a failed
   * write is retried by the next scan. Until then the upstream keeps waiting for
   * a file it has a deadline for — which is the failure mode it can act on.
   * @param directory - bound directory.
   * @param id - cancel id.
   */
  private async cancelClaimed(directory: InboxDirectory, id: string): Promise<void> {
    let source: string
    try {
      source = await directory.readClaimedCancel(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot read cancel ${id}: ${describe(error)}`)
      return
    }
    const ack = await this.cancelFor(directory, id, source)
    try {
      await directory.publishCancelAck(id, formatCancelAck(ack))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish the acknowledgement for ${id}: ${describe(error)}`)
      return
    }
    this.answeredCancels += 1
    try {
      await directory.dropCancelClaim(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`)
    }
  }

  /**
   * Build one acknowledgement, turning an internal failure into a refusal the
   * upstream can read instead of a file that never arrives.
   * @param directory - bound directory.
   * @param id - cancel id.
   * @param source - complete request file contents.
   * @returns the acknowledgement to write.
   */
  private async cancelFor(directory: InboxDirectory, id: string, source: string): Promise<CancelAck> {
    const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs)
    const parsed = parseCancel(id, source)
    if (!parsed.ok) {
      return { cancelId: id, target: '', ok: false, outcome: 'unknown', worstCaseMs, error: parsed.error }
    }
    try {
      return await this.applyCancel(directory, parsed.cancel, worstCaseMs)
    } catch (error: unknown) {
      return {
        cancelId: id,
        target: parsed.cancel.target,
        ok: false,
        outcome: 'unknown',
        worstCaseMs,
        error: `cannot cancel this task: ${describe(error)}`,
      }
    }
  }

  /**
   * Stop one task, or report that there is nothing to stop.
   *
   * The three real cases are mutually exclusive and each leaves the upstream
   * with something different to do: a queued task becomes a published result
   * immediately, a running one gets its turn cancelled and reports through the
   * ordinary result path, and a finished one is left alone because overwriting a
   * result the upstream may already have read would be worse than doing nothing.
   * @param directory - bound directory.
   * @param cancel - the request.
   * @param worstCaseMs - deadline to repeat in the acknowledgement.
   * @returns the acknowledgement to write.
   */
  private async applyCancel(
    directory: InboxDirectory,
    cancel: InboxCancel,
    worstCaseMs: number,
  ): Promise<CancelAck> {
    const base = { cancelId: cancel.id, target: cancel.target, worstCaseMs }
    const removed = this.removeQueued(cancel.target)
    if (removed !== undefined) {
      const written = await this.publishCancelled(directory, removed, cancel.reason)
      return {
        ...base,
        ok: written,
        outcome: 'cancelled_queued',
        ...written
          ? {}
          : {
            error: 'the task was taken out of the queue but its result could not be written;'
              + ' it will be reported as interrupted the next time the inbox starts',
          },
      }
    }
    const attempt = this.runningTasks.get(cancel.target)
    if (attempt !== undefined) {
      // The turn reports its own result through `execute`: this only starts the
      // stop, so the acknowledgement can be published within one scan instead of
      // waiting for a conversation to unwind. The reason is stashed on the
      // attempt because the abort channel carries only which of the two causes
      // it was; `execute` reads it while settling and discards the attempt.
      attempt.cancelReason = cancel.reason
      attempt.abort.abort(CANCELLED_ABORT)
      return { ...base, ok: true, outcome: 'cancelling_running' }
    }
    if (await directory.hasResult(cancel.target)) {
      return { ...base, ok: true, outcome: 'already_finished' }
    }
    const unstarted = await this.claimUnstarted(directory, cancel.target)
    if (unstarted !== undefined) {
      const parsed = parseTask(cancel.target, unstarted)
      // A task that cannot be parsed is still one the upstream does not want;
      // reporting the parse failure would answer a question it stopped asking.
      const task: InboxTask = parsed.ok
        ? parsed.task
        : { id: cancel.target, cwd: '', sessionId: '', mode: 'read-only', compact: false, body: '' }
      const written = await this.publishCancelled(directory, task, cancel.reason)
      return {
        ...base,
        ok: written,
        outcome: 'cancelled_queued',
        ...written
          ? {}
          : {
            error: 'the task was claimed but its result could not be written;'
              + ' it will be reported as interrupted the next time the inbox starts',
          },
      }
    }
    return { ...base, ok: true, outcome: 'unknown' }
  }

  /**
   * Take a published task nobody has admitted yet.
   *
   * A task file written but not scanned is cancellable, and the claim rename is
   * what makes that safe: a task claimed here cannot be admitted afterwards,
   * because no worker lists it any more. Losing the rename means someone else
   * owns it, which turns the cancel into a question about them — answered by the
   * branches above on the next scan.
   * @param directory - bound directory.
   * @param id - task id named by the request.
   * @returns the task file contents when this worker won the claim, otherwise
   *   `undefined`.
   */
  private async claimUnstarted(directory: InboxDirectory, id: string): Promise<string | undefined> {
    let source: string
    try {
      source = await directory.readTask(id)
    } catch {
      // Not published: already claimed, or never dispatched at all.
      return undefined
    }
    return await directory.claim(id) ? source : undefined
  }

  /**
   * Publish the result of a task that will never run.
   *
   * Used both for a task taken out of the queue and for one claimed out of the
   * directory before admission; in either case the upstream asked for it to be
   * abandoned, and what it needs back is the same file.
   * @param directory - bound directory.
   * @param task - the task that will not run.
   * @param reason - the upstream's own explanation, repeated in the body.
   * @returns whether the result reached the directory.
   */
  private async publishCancelled(directory: InboxDirectory, task: InboxTask, reason: string): Promise<boolean> {
    const written = await this.publish(directory, {
      taskId: task.id,
      status: 'error',
      sessionId: task.sessionId,
      cwd: task.cwd,
      durationSec: 0,
      error: 'cancelled',
      body: withCancelReason(CANCELLED_BEFORE_START, reason),
    })
    if (!written) return false
    this.last = { id: task.id, status: 'error' }
    try {
      await directory.dropClaim(task.id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${task.id}: ${describe(error)}`)
    }
    return true
  }

  /**
   * Answer every query the directory holds.
   *
   * Claimed queries are answered first: a claim file is this worker's own
   * leftover from a write that did not finish, and unlike a task, re-reading the
   * state it asked about is exactly what the upstream still wants.
   * @param directory - bound directory.
   */
  private async answerQueries(directory: InboxDirectory): Promise<void> {
    let claimed: string[] = []
    try {
      claimed = await directory.listClaimedQueries()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list claimed queries in ${directory.dir}: ${describe(error)}`)
    }
    for (const id of claimed) await this.answerClaimed(directory, id)
    let published: string[] = []
    try {
      published = await directory.listQueries()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list queries in ${directory.dir}: ${describe(error)}`)
      return
    }
    for (const id of published) {
      try {
        // A query whose answer already exists is the upstream's own re-dispatch
        // of an id it reused; answering it again would overwrite the record.
        if (await directory.hasAnswer(id)) continue
        // The claim is the whole ownership decision, exactly as for tasks: of
        // two workers that both saw this query, one wins and one skips.
        if (!await directory.claimQuery(id)) continue
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot take query ${id}: ${describe(error)}`)
        continue
      }
      await this.answerClaimed(directory, id)
    }
  }

  /**
   * Answer one claimed query and release its claim.
   *
   * A failed write keeps the claim on purpose: the next scan finds the query
   * again and retries, which is what makes an answer eventual rather than
   * best-effort. The claim is only released once the answer is on disk.
   * @param directory - bound directory.
   * @param id - query id.
   */
  private async answerClaimed(directory: InboxDirectory, id: string): Promise<void> {
    let source: string
    try {
      source = await directory.readClaimedQuery(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot read query ${id}: ${describe(error)}`)
      return
    }
    try {
      if (await directory.hasAnswer(id)) {
        await directory.dropQueryClaim(id)
        return
      }
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot inspect the answer for ${id}: ${describe(error)}`)
      return
    }
    const answer = await this.answerFor(directory, id, source)
    try {
      await directory.publishAnswer(id, formatAnswer(answer))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish the answer for ${id}: ${describe(error)}`)
      return
    }
    this.answeredQueries += 1
    try {
      await directory.dropQueryClaim(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`)
    }
  }

  /**
   * Build one answer, turning an internal failure into a refusal the upstream
   * can read instead of an answer that never arrives.
   * @param directory - bound directory.
   * @param id - query id.
   * @param source - complete query file contents.
   * @returns the answer to write.
   */
  private async answerFor(directory: InboxDirectory, id: string, source: string): Promise<InboxAnswer> {
    const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs)
    const parsed = parseQuery(id, source)
    if (!parsed.ok) return { queryId: id, kind: '', target: '', worstCaseMs, error: parsed.error }
    const query = parsed.query
    try {
      switch (query.kind) {
        case 'status':
          return { queryId: id, kind: query.kind, target: '', worstCaseMs, payload: this.statusPayload() }
        case 'task':
          return {
            queryId: id,
            kind: query.kind,
            target: query.target,
            worstCaseMs,
            payload: await this.taskPayload(directory, query),
          }
        case 'session':
          return {
            queryId: id,
            kind: query.kind,
            target: query.target,
            worstCaseMs,
            payload: await this.sessionPayload(query.target),
          }
        default:
          // QUERY_KINDS is closed and parseQuery refuses anything outside it, so
          // this is unreachable until a kind is added in one place but not here.
          throw new Error(`query kind ${JSON.stringify(String(query.kind))} has no answer`)
      }
    } catch (error: unknown) {
      return {
        queryId: id,
        kind: query.kind,
        target: query.target,
        worstCaseMs,
        error: `cannot answer this query: ${describe(error)}`,
      }
    }
  }

  /** @returns the state a `status` query reports. */
  private statusPayload(): StatusPayload {
    const status = this.status()
    return {
      dir: status.dir ?? null,
      running: status.running ?? null,
      ...status.runningIds.length > 1 ? { running_ids: status.runningIds } : {},
      queued: status.queuedIds,
      last: status.last === undefined ? null : { id: status.last.id, status: status.last.status },
    }
  }

  /**
   * Read one conversation's live state and context level.
   *
   * This is a read of a session's own log, not of this worker's memory: a
   * conversation that is cold is measured without being woken, which is what
   * makes the query safe to ask about a conversation nobody is using. A session
   * this process holds no Agent for is reported `cold` — including an id that
   * never existed, because telling those apart would need a durable read this
   * query deliberately does not depend on.
   * @param sessionId - conversation the query named.
   * @returns the reported state and whatever numbers could be read.
   */
  private async sessionPayload(sessionId: string): Promise<SessionPayload> {
    const live = this.options.port.status(sessionId)
    const measurement = await this.measuredContext(sessionId)
    const tokens = measurement?.contextTokens
    const window = measurement?.contextWindow
    const ratio = contextRatio(tokens, window)
    return {
      session_id: sessionId,
      status: live ?? 'cold',
      ...(tokens === undefined ? {} : { context_tokens: tokens }),
      ...(window === undefined ? {} : { context_window: window }),
      ...(ratio === undefined ? {} : { context_ratio: ratio }),
    }
  }

  /**
   * Read where one task stands.
   *
   * The answer order is the lifecycle order: a task this worker is holding is
   * `running` even while its result is being written, then a published result
   * makes it `finished`, and everything this worker never saw is `unknown` —
   * which is the signal that a dispatch was lost and should be sent again.
   *
   * Only a running task carries progress, and it is read from memory: the
   * buffer belongs to the attempt, so a finished task cannot report the progress
   * of the one that replaced it.
   * @param directory - bound directory.
   * @param query - the `task` query, whose target and progress parameters are read.
   * @returns the reported state.
   * @throws when the result file exists but cannot be read.
   */
  private async taskPayload(directory: InboxDirectory, query: InboxQuery): Promise<TaskPayload> {
    const target = query.target
    const attempt = this.runningTasks.get(target)
    if (attempt !== undefined) {
      const progress = this.progressSnapshot(attempt.progress, query)
      return { state: 'running', result: null, body: '', progress }
    }
    if (this.hasQueued(target)) return { state: 'queued', result: null, body: '' }
    const text = await directory.readResult(target)
    if (text === undefined) return { state: 'unknown', result: null, body: '' }
    const published = parseResult(text)
    if (published === undefined) {
      // A result file this plugin did not write. Reporting `finished` with no
      // fields is still more useful than pretending the task never ran.
      return {
        state: 'finished',
        result: null,
        body: truncateResult(text.trim(), this.options.config().maxResultChars),
      }
    }
    // Recomputed when the file carries the two inputs but no stored fraction,
    // so a result written by an older build answers the same question.
    const ratio = published.contextRatio ?? contextRatio(published.contextTokens, published.contextWindow)
    const result: TaskResult = {
      status: published.status,
      session_id: published.sessionId,
      cwd: published.cwd,
      duration_sec: published.durationSec,
      error: published.error ?? null,
      ...(published.contextTokens === undefined ? {} : { context_tokens: published.contextTokens }),
      ...(published.contextWindow === undefined ? {} : { context_window: published.contextWindow }),
      ...ratio === undefined ? {} : { context_ratio: ratio },
      ...(published.compacted === undefined ? {} : { compacted: published.compacted }),
    }
    return {
      state: 'finished',
      result,
      body: truncateResult(published.body, this.options.config().maxResultChars),
    }
  }

  /**
   * Read the running attempt's progress through the query's own limits.
   *
   * The character budget is a deployment setting and the entry limit and window
   * are the query's; neither can grow the answer past what the configuration
   * allows, because the total budget is applied last and drops the oldest
   * samples first.
   * @param progress - the attempt's in-memory progress buffer.
   * @param query - the `task` query that asked.
   * @returns the block to report.
   */
  private progressSnapshot(progress: ProgressBuffer, query: InboxQuery): ProgressSnapshot {
    return this.snapshotFor(progress, query.progressLimit, query.progressWindowSec)
  }

  /**
   * Build one progress snapshot, including the live context level.
   *
   * The context read is the port's synchronous one, taken from the live Agent's
   * own meter: a `task` query must answer in milliseconds, and an asynchronous
   * projection read would either delay the answer or wake a conversation. The
   * same block feeds a checkpoint report and an approval request, so a blocked
   * or long-running task tells the orchestrator how full its context is without
   * an extra query.
   * @param progress - the attempt's in-memory progress buffer.
   * @param limit - samples to report.
   * @param windowSec - sample window in seconds; `0` means unlimited.
   * @returns the snapshot to embed in an answer or approval request.
   */
  private snapshotFor(progress: ProgressBuffer, limit: number, windowSec: number): ProgressSnapshot {
    const context = this.liveContext(progress.runningSessionId)
    return progress.snapshot({
      limit,
      windowSec,
      maxChars: this.options.config().maxProgressChars,
      ...(context === undefined ? {} : { context }),
    })
  }

  /**
   * Read one live conversation's context level, without failing the answer.
   *
   * A port that cannot measure — a fake in a test, or a deployment with no
   * meter — leaves the fields out, and a port that throws on this session
   * loses a number rather than the whole query.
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
   * Read one conversation's context level for a result file.
   *
   * Unlike {@link liveContext} this may read a cold session's log, which is the
   * whole point: the conversation that just ran a task is usually still live,
   * but a task that ended in a cancelled turn may already have been released,
   * and its occupancy is still what the next dispatch needs to know.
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
   * Read, claim, and admit one task.
   * @param directory - bound directory.
   * @param id - task id found by a scan.
   */
  private async accept(directory: InboxDirectory, id: string): Promise<void> {
    if (this.handled.has(id)) return
    this.handled.add(id)
    try {
      if (await directory.hasResult(id)) return
      const source = await directory.readTask(id)
      // The claim is the ownership decision: whoever wins the rename runs it,
      // and a lost race looks exactly like a file that was never there.
      if (!await directory.claim(id)) return
      const parsed = parseTask(id, source)
      if (!parsed.ok) {
        await this.publish(directory, {
          taskId: id,
          status: 'error',
          sessionId: '',
          cwd: '',
          durationSec: 0,
          error: parsed.error,
          body: parsed.error,
        })
        await directory.dropClaim(id)
        return
      }
      this.enqueueAndDrain(parsed.task)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot accept task ${id}: ${describe(error)}`)
    }
  }

  /**
   * Place one task onto its session lane and start draining that lane.
   * @param task - parsed task.
   */
  private enqueueAndDrain(task: InboxTask): void {
    const key = laneKey(task)
    let lane = this.lanes.get(key)
    if (lane === undefined) {
      lane = { queue: new TaskQueue(), draining: false }
      this.lanes.set(key, lane)
    }
    lane.queue.enqueue(task)
    void this.drainLane(key, lane)
  }

  /** @returns waiting task ids across all lanes. */
  private queuedIds(): string[] {
    const ids: string[] = []
    for (const lane of this.lanes.values()) ids.push(...lane.queue.waitingIds())
    return ids
  }

  /** @returns whether one task id is waiting in any lane. */
  private hasQueued(id: string): boolean {
    for (const lane of this.lanes.values()) {
      if (lane.queue.has(id)) return true
    }
    return false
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
        await this.execute(task)
      }
    } finally {
      lane.draining = false
      if (lane.queue.size === 0 && this.lanes.get(key) === lane) this.lanes.delete(key)
    }
  }

  /**
   * Run one task and publish its result.
   *
   * A host failure — no session controller, a refused prompt, a directory that
   * vanished — is reported as an `error` result rather than thrown: the
   * upstream agent is blocked on a file, and a silent failure would leave it
   * waiting forever.
   * @param task - parsed task.
   */
  private async execute(task: InboxTask): Promise<void> {
    const directory = this.directory
    if (directory === undefined) return
    const started = Date.now()
    // One controller per task, fed by the plugin's lifetime and by the cancel
    // channel. Which of the two aborted it is what the result file reports, so
    // the port has to see the reason rather than a shared "stopped" flag.
    const taskAbort = new AbortController()
    const releaseAbort = forwardAbort(this.lifetime.signal, taskAbort)
    // Progress is bound to this attempt, not to the worker: a query answered
    // after the result is published must not see this task's samples again.
    const attempt: RunningAttempt = {
      task,
      abort: taskAbort,
      progress: new ProgressBuffer(started),
      cancelReason: undefined,
      pendingApprovalId: undefined,
      pendingQuestionId: undefined,
    }
    this.runningTasks.set(task.id, attempt)
    let outcome: DispatchOutcome
    try {
      outcome = await dispatchTask(this.options.port, task, {
        signal: taskAbort.signal,
        onProgress: event => { attempt.progress.record(event) },
        onApproval: request => this.requestApproval(attempt, request),
        onQuestion: request => this.requestQuestion(attempt, request),
      })
    } catch (error: unknown) {
      const message = describe(error)
      outcome = { sessionId: task.sessionId, status: 'error', body: message, error: message }
    }
    // Measured after the turn, not before: the number the upstream wants is the
    // occupancy of the conversation it is about to continue, and the turn just
    // changed it. A port with no measurement service contributes nothing.
    const measurement = await this.measuredContext(outcome.sessionId)
    const tokens = measurement?.contextTokens
    const window = measurement?.contextWindow
    const ratio = contextRatio(tokens, window)
    const result: InboxResult = {
      taskId: task.id,
      status: outcome.status,
      sessionId: outcome.sessionId,
      cwd: task.cwd,
      durationSec: Math.max(0, Math.round((Date.now() - started) / 1000)),
      ...outcome.error === undefined ? {} : { error: outcome.error },
      ...(tokens === undefined ? {} : { contextTokens: tokens }),
      ...(window === undefined ? {} : { contextWindow: window }),
      ...(ratio === undefined ? {} : { contextRatio: ratio }),
      ...(outcome.compacted === undefined ? {} : { compacted: outcome.compacted }),
      body: truncateResult(
        // The upstream's own words, repeated where a human reads the outcome.
        outcome.error === 'cancelled' ? withCancelReason(outcome.body, attempt.cancelReason) : outcome.body,
        this.options.config().maxResultChars,
      ),
    }
    try {
      await this.publish(directory, result)
      await directory.dropClaim(task.id)
      this.last = { id: task.id, status: outcome.status }
    } finally {
      // A turn that ended while a permission was pending leaves no one to
      // answer it; withdraw the request rather than leaving a control file the
      // orchestrator would act on too late. A pending question is the same case.
      await this.settleAttemptApprovals(attempt)
      await this.settleAttemptQuestions(attempt)
      releaseAbort()
      // Released only once the result is on disk: a `task` query that arrives in
      // this window must see `running`, never `unknown`.
      if (this.runningTasks.get(task.id) === attempt) this.runningTasks.delete(task.id)
    }
  }

  /**
   * Write one result file, reporting a failure instead of throwing it.
   * @param directory - bound directory.
   * @param result - result to publish.
   * @returns whether the result reached the directory.
   */
  private async publish(directory: InboxDirectory, result: InboxResult): Promise<boolean> {
    try {
      await directory.publishResult(result.taskId, formatResult(result))
      return true
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish result for ${result.taskId}: ${describe(error)}`)
      return false
    }
  }

  /**
   * Report tasks a previous process claimed but never finished.
   * @param directory - bound directory.
   */
  private async recoverInterrupted(directory: InboxDirectory): Promise<void> {
    let ids: string[]
    try {
      ids = await directory.listInterrupted()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list interrupted tasks: ${describe(error)}`)
      return
    }
    for (const id of ids) {
      this.handled.add(id)
      try {
        if (!await directory.hasResult(id)) {
          await this.publish(directory, {
            taskId: id,
            status: 'error',
            sessionId: '',
            cwd: '',
            durationSec: 0,
            error: INTERRUPTED_MESSAGE,
            body: INTERRUPTED_MESSAGE,
          })
        }
        await directory.dropClaim(id)
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot recover interrupted task ${id}: ${describe(error)}`)
      }
    }
    // A pending approval belongs to the turn that asked. The old process is
    // gone, so nobody can honour a decision on it; leaving the file would make
    // the orchestrator answer a request whose task no longer exists.
    let approvals: string[]
    try {
      approvals = await directory.listApprovals()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list pending approvals: ${describe(error)}`)
      return
    }
    for (const id of approvals) {
      try {
        await directory.dropApproval(id)
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot clear stale approval ${id}: ${describe(error)}`)
      }
    }
    // A pending question belongs to the turn that asked. The old process is
    // gone, so nobody can honour an answer on it; leaving the file would make
    // the orchestrator answer a question whose task no longer exists.
    let questions: string[]
    try {
      questions = await directory.listQuestions()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list pending questions: ${describe(error)}`)
      return
    }
    for (const id of questions) {
      try {
        await directory.dropQuestion(id)
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot clear stale question ${id}: ${describe(error)}`)
      }
    }
  }
}

/**
 * Forward the plugin's lifetime abort into one task's controller.
 *
 * A composite signal would be shorter, but it cannot answer the question the
 * port actually asks — *why* did this attempt end — and `AbortSignal.any` leaves
 * a listener on the long-lived lifetime signal for every task ever run. An
 * explicit listener does one thing and is released when the task settles.
 * @param lifetime - the plugin's own signal.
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
 * Repeat the upstream's own explanation under a cancellation body.
 *
 * Both cancellation paths — dequeued before it started, and stopped mid-turn —
 * write fixed prose that says what the state means, and the one thing that
 * makes it specific is the reason the request carried. Appending it keeps the
 * fixed part intact while answering "why did this stop" where a human looks.
 * @param body - fixed cancellation text.
 * @param reason - the request's `reason`; empty or absent when it gave none.
 * @returns the body, with the reason below it when there is one.
 */
function withCancelReason(body: string, reason: string | undefined): string {
  if (reason === undefined || reason === '') return body
  return `${body}\n\nReason: ${reason}`
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param error - thrown value.
 * @returns a message safe to log and to write into a result file.
 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable thrown value>'
  }
}
