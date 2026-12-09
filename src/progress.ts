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
 * assistant text, token counts, and a one-word clue about each tool call —
 * never reasoning text, never raw tool arguments, never tool output — because a
 * sample exists to show the *direction* of the work and tool traffic is both
 * the bulkiest and the least trustworthy thing to forward. And every sample is
 * capped, per entry and in total, so one long summary cannot turn a
 * millisecond-scale query into a transcript dump.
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
 * The phases one model call can be observed in.
 *
 * The list follows the request lifecycle: the call waits on the provider,
 * streams reasoning or output, and then the tool it asked for runs. A streamed
 * tool call's arguments are output too, and `retrying_api` marks a failed
 * request the loop re-issues — without it a retry looks exactly like a silent
 * hang.
 */
export const PROGRESS_PHASES = [
  'waiting_api',
  'reasoning',
  'responding',
  'tool_args_streaming',
  'tool_running',
  'retrying_api',
] as const

/** One observed phase of a running turn. */
export type ProgressPhase = typeof PROGRESS_PHASES[number]

/** The phases a streamed chunk can report: a request that is producing tokens. */
export type StreamPhase = 'reasoning' | 'responding' | 'tool_args_streaming'

/**
 * Tool calls the trail remembers.
 *
 * Five is a ring, not a budget: a reader asking "is this the same call on
 * repeat?" needs the recent shape of the work, while the whole turn is already
 * summarized by `tool_calls` and `last_tool`.
 */
export const PROGRESS_RECENT_TOOLS_CAPACITY = 5

/** Characters one tool-call hint keeps, so a trail line cannot grow into a blob. */
export const PROGRESS_TOOL_HINT_CHARS = 40

/** Characters per token assumed when a provider reports no exact count. */
const CHARS_PER_TOKEN = 4

/**
 * One sampled tool call, as the trail reports it.
 *
 * `hint` is a sanitized clue — a file's basename or a command's first words —
 * never the call's arguments: it exists to make a repeated call recognizable,
 * and the arguments themselves are the bulk this sample stays clear of.
 */
export interface RecentToolCall {
  /** Seconds from the start of the task to this call. */
  readonly at_sec: number
  /** Tool that was called. */
  readonly name: string
  /** Compact target of the call, when one could be read safely. */
  readonly hint?: string
}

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
  | {
    readonly kind: 'tool'
    readonly at: number
    readonly name: string
    /** Sanitized clue about the call's target, already cut to the hint budget. */
    readonly hint?: string
  }
  | { readonly kind: 'phase'; readonly at: number; readonly phase: ProgressPhase }
  | {
    readonly kind: 'stream'
    readonly at: number
    readonly phase: StreamPhase
    /** Reasoning characters observed since the previous flush. */
    readonly reasoningChars?: number
    /** Output characters (text or streamed tool arguments) since the previous flush. */
    readonly outputChars?: number
  }
  | {
    readonly kind: 'usage'
    readonly at: number
    /** Exact reasoning tokens of the model call, when the provider reported them. */
    readonly reasoningTokens?: number
    /** Exact output tokens of the model call, when the provider reported them. */
    readonly outputTokens?: number
  }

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
  /** What the turn is doing right now: waiting, producing tokens, or running a tool. */
  readonly phase: ProgressPhase
  /**
   * Seconds since the last streamed chunk, or `null` before any was observed.
   *
   * The distinction is the point: a turn that has never streamed and one that
   * streamed a while ago read differently, and only the second is a candidate
   * for a stalled provider connection.
   */
  readonly last_stream_chunk_sec_ago: number | null
  /** Tool calls seen during this turn. */
  readonly tool_calls: number
  /** Most recent tool name, or `null` when the turn has called none. */
  readonly last_tool: string | null
  /** Recent tool calls with their targets, oldest first. */
  readonly recent_tools: readonly RecentToolCall[]
  /**
   * Cumulative reasoning tokens of this turn.
   *
   * Exact when the provider reported a count for the call, otherwise estimated
   * from the reasoning characters that were streamed: a checkpoint must show
   * growth while the model is still thinking, before any step settles.
   */
  readonly turn_reasoning_tokens: number
  /** Cumulative output tokens of this turn, on the same estimated-or-exact rule. */
  readonly turn_output_tokens: number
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

/** One sampled tool call, kept with its observation time. */
interface RecordedToolCall {
  readonly at: number
  readonly name: string
  readonly hint: string | undefined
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
  private readonly toolTrail: RecordedToolCall[] = []
  private readonly startedAt: number
  private sessionId: string | undefined
  private phase: ProgressPhase = 'waiting_api'
  private lastStreamChunkAt: number | undefined
  private streamedReasoningChars = 0
  private streamedOutputChars = 0
  private exactReasoningTokens = 0
  private exactOutputTokens = 0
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
   * counting it as activity would make a stuck turn look alive. A streamed
   * chunk is activity in the same sense even though it carries no text: it is
   * the provider still producing, which is exactly what a checkpoint needs to
   * tell a long answer from a dead connection.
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
        this.phase = 'tool_running'
        this.touch(event.at)
        this.toolTrail.push({ at: event.at, name: event.name, hint: event.hint })
        if (this.toolTrail.length > PROGRESS_RECENT_TOOLS_CAPACITY) this.toolTrail.shift()
        return
      case 'text': {
        const text = event.text.trim()
        if (text === '') return
        this.touch(event.at)
        this.samples.push({ at: event.at, text: truncateText(text, PROGRESS_ENTRY_CHARS, PROGRESS_CUT_MARKER) })
        if (this.samples.length > PROGRESS_BUFFER_CAPACITY) this.samples.shift()
        return
      }
      case 'phase':
        this.phase = event.phase
        this.touch(event.at)
        return
      case 'stream':
        this.phase = event.phase
        this.lastStreamChunkAt = event.at
        this.touch(event.at)
        this.streamedReasoningChars += Math.max(0, event.reasoningChars ?? 0)
        this.streamedOutputChars += Math.max(0, event.outputChars ?? 0)
        return
      case 'usage':
        // The exact figures replace the character estimate of the call they
        // describe, so a turn that streams first and reports usage afterwards
        // does not count the same tokens twice.
        this.exactReasoningTokens += event.reasoningTokens ?? estimateTokens(this.streamedReasoningChars)
        this.exactOutputTokens += event.outputTokens ?? estimateTokens(this.streamedOutputChars)
        this.streamedReasoningChars = 0
        this.streamedOutputChars = 0
        return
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
      phase: this.phase,
      last_stream_chunk_sec_ago: this.lastStreamChunkAt === undefined
        ? null
        : Math.max(0, Math.round((now - this.lastStreamChunkAt) / 1000)),
      tool_calls: this.toolCalls,
      last_tool: this.lastTool ?? null,
      recent_tools: this.toolTrail.map(call => ({
        at_sec: this.secondsSince(call.at),
        name: call.name,
        ...(call.hint === undefined ? {} : { hint: call.hint }),
      })),
      turn_reasoning_tokens: this.exactReasoningTokens + estimateTokens(this.streamedReasoningChars),
      turn_output_tokens: this.exactOutputTokens + estimateTokens(this.streamedOutputChars),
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

/**
 * Estimate the tokens a streamed fragment's characters represent.
 *
 * Four characters per token is the coarse community average for English prose
 * and code; the figure exists so a checkpoint shows a growing count while the
 * stream is still open, and every provider-reported count replaces it at the
 * end of the call.
 * @param chars - characters streamed for one kind of output.
 * @returns the estimated tokens, never negative.
 */
function estimateTokens(chars: number): number {
  return Math.max(0, Math.ceil(chars / CHARS_PER_TOKEN))
}
