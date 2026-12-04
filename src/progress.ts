/**
 * What the running task is doing right now, kept in memory for `task` queries.
 *
 * A result file answers "what happened" and a `status` query answers "is the
 * worker busy", but neither says whether the turn inside is progressing,
 * stuck, or off on the wrong file. That is the one question an orchestrator
 * cannot answer from the inbox alone, so this module keeps a small sample of
 * what the model has said and which tools it has called.
 *
 * Three rules keep the sample cheap and safe. It never leaves this process's
 * memory: nothing is written to disk and nothing is replayed. It records only
 * assistant text — never reasoning, never tool arguments, never tool output,
 * because a sample exists to show the *direction* of the work and tool traffic
 * is both the bulkiest and the least trustworthy thing to forward. And every
 * sample is capped twice, per entry and in total, so one long summary cannot
 * turn a millisecond-scale query into a transcript dump.
 *
 * @module dsh-task-inbox/progress
 */

import { contextRatio, type ContextMeasurement } from './measure.ts'
import { truncateText } from './text.ts'

/**
 * Samples the buffer keeps.
 *
 * Fifty is a memory bound, not a budget: the answer is capped separately, and
 * an upstream asking for the default five still gets the newest five out of a
 * history long enough to cover a turn that has been running for an hour.
 */
export const PROGRESS_BUFFER_CAPACITY = 50

/** Samples a `task` query returns when it asks for none. */
export const PROGRESS_DEFAULT_LIMIT = 5

/** Hard ceiling on `progress_limit`, whatever a query asks for. */
export const PROGRESS_MAX_LIMIT = 20

/**
 * Characters one sample keeps.
 *
 * Sampled real turns: assistant text between tool calls is usually a one-line
 * decision of 30–100 characters, while the long messages are end-of-turn
 * summaries of 1–6 k characters whose first sentence still carries the verdict.
 * Cutting at the head therefore keeps the useful part of both, and 300 covers a
 * whole short message without letting a summary through whole.
 */
export const PROGRESS_ENTRY_CHARS = 300

/** Marker appended to a sample cut by the per-entry or total budget. */
const PROGRESS_CUT_MARKER = ' …[+{removed} chars]'

/**
 * One lightweight fact the port reports while a turn runs.
 *
 * `at` is the observation time in epoch milliseconds, taken where the event was
 * seen rather than where it is counted, so a slow consumer cannot shift the
 * reported offsets.
 */
export type ProgressEvent =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'text'; readonly at: number; readonly text: string }
  | { readonly kind: 'tool'; readonly at: number; readonly name: string }

/**
 * The approval a running task is currently blocked on.
 *
 * Present only while a decision is pending: it tells a `task` query — and the
 * request file built from the same snapshot — that the turn is not stalled but
 * waiting for the orchestrator to answer a permission question.
 */
export interface PendingApprovalSummary {
  /** Approval id the decision file must name. */
  readonly approval_id: string
  /** Tool whose operation needs the decision. */
  readonly tool_name: string
  /** Why the host is asking, or `null` when it supplied none. */
  readonly reason: string | null
}

/**
 * The question a running task is currently blocked on.
 *
 * Present only while an answer is pending: it tells a `task` query — and the
 * request file built from the same snapshot — that the turn is not stalled but
 * waiting for the orchestrator to answer the model's own question.
 */
export interface PendingQuestionSummary {
  /** Question id the answer file must name. */
  readonly question_id: string
  /** How many questions the batch carries. */
  readonly question_count: number
  /** First question's text, so a status line says what is being asked. */
  readonly first_question: string
  /** Presentation intent of the first question, or `null` when it has none. */
  readonly intent: string | null
}

/** One sample as an answer reports it. */
export interface ProgressSample {
  /** Seconds from the start of the task to this sample. */
  readonly at_sec: number
  /** Assistant text, already cut to the per-entry budget. */
  readonly text: string
}

/**
 * The progress block of a `task` answer.
 *
 * `omitted_entries` counts the samples the window allowed but the answer did
 * not carry, so `recent.length + omitted_entries` is what the window held. A
 * sample older than the window is not omitted: the caller asked not to see it.
 */
export interface ProgressSnapshot {
  /** Session running the task, or `null` in the window before a new one is created. */
  readonly session_id: string | null
  /** Seconds since the task started. */
  readonly elapsed_sec: number
  /** Seconds since the last sampled text or tool call; small means alive. */
  readonly last_activity_sec_ago: number
  /** Tool calls seen during this turn. */
  readonly tool_calls: number
  /** Most recent tool name, or `null` when the turn has called none. */
  readonly last_tool: string | null
  /** Window the caller asked for, in seconds; `0` means unlimited. */
  readonly window_sec: number
  /** Samples the window held but the answer left out. */
  readonly omitted_entries: number
  /** Samples in chronological order, newest last. */
  readonly recent: readonly ProgressSample[]
  /** Approval the turn is blocked on; omitted when none is pending. */
  readonly pending_approval?: PendingApprovalSummary
  /** Question the turn is blocked on; omitted when none is pending. */
  readonly pending_question?: PendingQuestionSummary
  /**
   * Estimated tokens the running session's next request would cost.
   *
   * Omitted when the attempt's conversation is not live or the composition has
   * no meter: a `task` query never wakes a conversation to measure it.
   */
  readonly context_tokens?: number
  /** Routed context-window capacity of that conversation, when known. */
  readonly context_window?: number
  /** How full the window is, as a three-decimal fraction, when both figures are known. */
  readonly context_ratio?: number
}

/** What one snapshot is limited by. */
export interface ProgressSnapshotOptions {
  /** Samples to return at most, from 1 to {@link PROGRESS_MAX_LIMIT}. */
  readonly limit: number
  /** Only samples this recent, in seconds; `0` means no window. */
  readonly windowSec: number
  /** Characters the `recent` texts may use together. */
  readonly maxChars: number
  /** Observation time; defaults to now, and tests pin it. */
  readonly now?: number
  /**
   * Context level of the running conversation, read synchronously by the caller.
   *
   * Passed in rather than read here so this module stays a value object: the
   * worker owns the port, and the buffer never learns about the host.
   */
  readonly context?: ContextMeasurement
}

/** One recorded sample, kept with its observation time. */
interface RecordedSample {
  readonly at: number
  readonly text: string
}

/**
 * The running task's progress, sampled as it happens.
 *
 * Owned by one attempt: the worker creates one when it starts a task and drops
 * it when the result is published, so a later query can never read the previous
 * task's progress as if it belonged to the current one.
 */
export class ProgressBuffer {
  private readonly samples: RecordedSample[] = []
  private readonly startedAt: number
  private sessionId: string | undefined
  private toolCalls = 0
  private lastTool: string | undefined
  private lastActivityAt: number
  private pendingApproval: PendingApprovalSummary | undefined
  private pendingQuestion: PendingQuestionSummary | undefined

  /**
   * @param startedAt - when the task started, in epoch milliseconds.
   */
  constructor(startedAt = Date.now()) {
    this.startedAt = startedAt
    this.lastActivityAt = startedAt
  }

  /**
   * The conversation this attempt is running in.
   *
   * Reported by the port before the turn starts, so a `task` query answered
   * while the task is still queued has nothing to report: the session does not
   * exist yet.
   * @returns the session identity, or `undefined` before one was reported.
   */
  get runningSessionId(): string | undefined {
    return this.sessionId
  }

  /**
   * Record one reported fact.
   *
   * Text is trimmed and an empty message is dropped: a message carrying only
   * tool calls contributes nothing an upstream could judge the work by, and
   * counting it as activity would make a stuck turn look alive.
   * @param event - what the port saw.
   */
  record(event: ProgressEvent): void {
    const kind: string = event.kind
    switch (event.kind) {
      case 'session':
        this.sessionId = event.sessionId
        return
      case 'tool':
        this.toolCalls += 1
        this.lastTool = event.name
        this.touch(event.at)
        return
      case 'text': {
        const text = event.text.trim()
        if (text === '') return
        this.touch(event.at)
        this.samples.push({ at: event.at, text: truncateText(text, PROGRESS_ENTRY_CHARS, PROGRESS_CUT_MARKER) })
        if (this.samples.length > PROGRESS_BUFFER_CAPACITY) this.samples.shift()
        return
      }
      default:
        throw new Error(`progress event kind ${JSON.stringify(kind)} has no handler`)
    }
  }

  /**
   * Record the approval this turn is blocked on.
   *
   * Called when the request file is published, so a `task` query answered while
   * the decision is pending says "waiting for approval" instead of looking like
   * a quiet turn. The summary deliberately carries no tool arguments: the
   * request file already has them, and a millisecond-scale query must stay
   * small.
   * @param summary - the pending approval.
   */
  setPendingApproval(summary: PendingApprovalSummary): void {
    this.pendingApproval = summary
  }

  /**
   * Forget the pending approval, once a decision, a cancel, or a shutdown
   * settles it.
   */
  clearPendingApproval(): void {
    this.pendingApproval = undefined
  }

  /**
   * Record the question this turn is blocked on.
   *
   * Called when the request file is published, so a `task` query answered while
   * the answer is pending says "waiting for an answer" instead of looking like a
   * quiet turn. The summary carries the first question only: the request file
   * already has the whole batch, and a millisecond-scale query must stay small.
   * @param summary - the pending question.
   */
  setPendingQuestion(summary: PendingQuestionSummary): void {
    this.pendingQuestion = summary
  }

  /**
   * Forget the pending question, once an answer, a cancel, or a shutdown
   * settles it.
   */
  clearPendingQuestion(): void {
    this.pendingQuestion = undefined
  }

  /**
   * Read the progress block one answer reports.
   *
   * Newest samples win every budget: the window filters first, then the entry
   * limit and the character budget both drop from the oldest end, because the
   * recent end is what tells an upstream whether the turn is still moving.
   * @param options - entry limit, window, total budget, and observation time.
   * @returns the snapshot to embed in an answer.
   */
  snapshot(options: ProgressSnapshotOptions): ProgressSnapshot {
    const now = options.now ?? Date.now()
    const windowMs = Math.max(0, options.windowSec) * 1000
    const eligible = windowMs === 0
      ? this.samples
      : this.samples.filter(sample => now - sample.at <= windowMs)
    const recent: ProgressSample[] = []
    let used = 0
    for (let index = eligible.length - 1; index >= 0 && recent.length < options.limit; index -= 1) {
      const sample = eligible[index]
      if (sample === undefined) break
      if (used + sample.text.length <= options.maxChars) {
        recent.push({ at_sec: this.secondsSince(sample.at), text: sample.text })
        used += sample.text.length
        continue
      }
      if (recent.length === 0) {
        // The newest sample alone is over the total budget, which only a
        // deployment that set `maxProgressChars` below one entry can cause. One
        // cut sample still answers "what is it doing"; nothing would not.
        const cut = truncateText(sample.text, options.maxChars, PROGRESS_CUT_MARKER)
        recent.push({ at_sec: this.secondsSince(sample.at), text: cut })
      }
      break
    }
    recent.reverse()
    const tokens = options.context?.contextTokens
    const window = options.context?.contextWindow
    const ratio = contextRatio(tokens, window)
    return {
      session_id: this.sessionId ?? null,
      elapsed_sec: this.secondsSince(now),
      last_activity_sec_ago: Math.max(0, Math.round((now - this.lastActivityAt) / 1000)),
      tool_calls: this.toolCalls,
      last_tool: this.lastTool ?? null,
      window_sec: Math.max(0, options.windowSec),
      omitted_entries: eligible.length - recent.length,
      recent,
      ...(this.pendingApproval === undefined ? {} : { pending_approval: this.pendingApproval }),
      ...(this.pendingQuestion === undefined ? {} : { pending_question: this.pendingQuestion }),
      ...(tokens === undefined ? {} : { context_tokens: tokens }),
      ...(window === undefined ? {} : { context_window: window }),
      ...(ratio === undefined ? {} : { context_ratio: ratio }),
    }
  }

  /**
   * Mark one observation as the latest sign of life.
   * @param at - observation time in epoch milliseconds.
   */
  private touch(at: number): void {
    if (at > this.lastActivityAt) this.lastActivityAt = at
  }

  /**
   * Convert an instant to whole seconds from the start of the task.
   * @param at - instant in epoch milliseconds.
   * @returns whole seconds, never negative.
   */
  private secondsSince(at: number): number {
    return Math.max(0, Math.round((at - this.startedAt) / 1000))
  }
}
