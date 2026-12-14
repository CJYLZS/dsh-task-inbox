/**
 * Which conversation runs a task, and what its answer means.
 *
 * The routing rule is the whole design: a task names a `cwd` and optionally a
 * `session_id`. An empty session id means "start a conversation in that
 * directory"; a named one means "continue exactly that conversation". A named
 * conversation that is already inside a turn is refused rather than queued,
 * because two upstream agents steering one conversation would interleave their
 * instructions and neither could attribute the answer.
 *
 * This module holds the decision only. The host calls it needs — creating a
 * session, admitting a prompt, observing the turn — are behind {@link SessionPort}
 * so the rule is testable without a live harness.
 *
 * @module dsh-task-inbox/dispatch
 */

import type { TurnEndReason } from '@deepseek-ai/dsh-session'
import type { ContextMeasurement } from './measure.ts'
import type { InboxTask, ResultStatus, TaskMode } from './protocol.ts'
import type { ProgressEvent } from './progress.ts'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from './question.ts'

/** Whether a live conversation is inside a turn. */
export type SessionStatus = 'idle' | 'running'

/**
 * One live conversation, summarized for a listing.
 *
 * Every measurement field is optional and absent means "not readable": a
 * deployment with no meter lists its conversations without pretending they are
 * empty, and a caller that receives `undefined` omits the field.
 */
export interface SessionSummary {
  /** Conversation identity. */
  readonly session_id: string
  /** Whether it is inside a turn. */
  readonly state: SessionStatus
  /** Absolute working directory the conversation was created in, when recorded. */
  readonly cwd?: string
  /**
   * Remote target (`user@host:/path`) when `cwd` sits under a remote anchor.
   *
   * Attached by whoever can see the anchor mapping; absent for every local
   * conversation, so a listing without remotes is byte-identical to before.
   */
  readonly remote?: string
  /** Estimated tokens its next request would cost. */
  readonly context_tokens?: number
  /** Upper bound of the routed model's context window. */
  readonly context_window?: number
  /** How full that window is, as a three-decimal fraction. */
  readonly context_ratio?: number
}

/**
 * Why an attempt was abandoned before its turn ended.
 *
 * The two are separate outcomes, not one: a plugin that stops leaves work the
 * upstream still wants and should re-dispatch, while a cancel is the upstream
 * saying it no longer wants it. Reporting both as `aborted` would hide that.
 */
export const ABORT_CAUSES = ['plugin-stopped', 'cancelled'] as const

/** One reason an attempt was abandoned. */
export type AbortCause = typeof ABORT_CAUSES[number]

/**
 * Abort reason that marks the plugin stopping.
 *
 * Every other value — including an `AbortError` from an `abort()` with no
 * argument — reads as this one, because a stop the port did not ask for is the
 * safe interpretation: it asks the upstream to dispatch again.
 */
export const ABORT_PLUGIN_STOPPED: AbortCause = 'plugin-stopped'

/**
 * Abort reason that marks a cancelled task.
 *
 * The abort channel carries exactly one datum — the reason — so the port reads
 * it to tell "the upstream no longer wants this" from "the plugin is stopping".
 */
export const CANCELLED_ABORT: AbortCause = 'cancelled'

/**
 * One permission request a running task is blocked on.
 *
 * The host raises the question; this plugin decides whether the orchestrator
 * answers it or the host's own answerers do. The fields are the host's own
 * request shape, flattened for the file protocol: `toolArguments` is the raw
 * JSON string the model produced for the call, cut to a display budget.
 */
export interface ApprovalRequestInfo {
  /** Tool whose operation needs a decision. */
  readonly toolName: string
  /** Exact tool call, when the host supplied one. */
  readonly callId?: string
  /** Why the host is asking, in the asker's own words. */
  readonly reason?: string
  /** Localized presentation of the reason, flattened to its `en` text. */
  readonly displayReason?: string
  /** Raw arguments of the call, already truncated for display. */
  readonly toolArguments?: string
  /**
   * Cancellation of this pending decision, carrying both the host request's
   * own signal and the attempt's. It aborts when either side gives up, which is
   * how the forwarder knows to withdraw the published request file.
   */
  readonly signal: AbortSignal
}

/**
 * What an approval forwarder decided about one request.
 *
 * `delegate` means "not mine": the host's next answerer gets the request, which
 * is how a deployment with `forwardApprovals: false` keeps the DSH window in
 * charge. The other three are the host's own closed outcomes.
 */
export type ApprovalAnswer = 'allowed-once' | 'rejected' | 'cancelled' | 'delegate'

/**
 * One structured question a running task is blocked on.
 *
 * The host raises the question; this plugin decides whether the orchestrator
 * answers it or the host's own answerers do. The batch is the host's own shape,
 * passed through unchanged so the answer it produces means what the model asked.
 */
export interface QuestionRequestInfo {
  /** Every question in the batch, in ask order. */
  readonly questions: readonly AskUserQuestionItem[]
  /** Exact host tool call, when the host supplied one. */
  readonly callId?: string
  /** Whether the host's own foreground wait is timed and needs a claim. */
  readonly timed?: boolean
  /**
   * Cancellation of this pending question, carrying both the host request's own
   * signal and the attempt's. It aborts when either side gives up, which is how
   * the forwarder knows to withdraw the published request file.
   */
  readonly signal: AbortSignal
}

/**
 * What a question forwarder decided about one request.
 *
 * `delegate` means "not mine": the host's next answerer gets the request, which
 * is how a deployment with `forwardQuestions: false` keeps the DSH window in
 * charge. The other two are the host's own closed outcomes.
 */
export type QuestionAnswerResult =
  | { readonly kind: 'answered'; readonly answers: readonly AskUserQuestionAnswerItem[] }
  | { readonly kind: 'cancelled'; readonly reason?: string }
  | { readonly kind: 'delegate' }

/** What one attempt at running a task produced. */
export interface RunOptions {
  /**
   * Behaviour the task asked for.
   *
   * The port applies it to the target session's sandbox mode before admitting
   * the prompt, so the permission the model is told about and the permission
   * the host enforces are the same fact.
   */
  readonly mode: TaskMode
  /**
   * Cancellation of this attempt, from either side: the task's own cancel, or
   * the plugin's lifetime. The abort reason says which.
   */
  readonly signal: AbortSignal
  /**
   * Compact the target conversation before the prompt is admitted.
   *
   * Absent or `false` means the previous behaviour exactly: the prompt goes in
   * as it stands. The port resolves the compaction backend, refuses the attempt
   * when this composition reaches none, and never admits the prompt of a
   * compaction that failed or was abandoned.
   */
  readonly compact?: boolean
  /**
   * Sink for the facts a `task` query reports while the turn runs.
   *
   * Called synchronously from the session listener, so it must stay cheap: the
   * worker appends to a bounded in-memory buffer and writes nothing.
   */
  readonly onProgress: (event: ProgressEvent) => void
  /**
   * Answer permission requests raised by this turn, or delegate them.
   *
   * Absent means the host answers every request itself, exactly as before this
   * feature existed. The port only calls it for the conversation being run, so
   * a request from any other conversation never reaches it.
   */
  readonly onApproval?: (request: ApprovalRequestInfo) => Promise<ApprovalAnswer>
  /**
   * Answer structured user questions raised by this turn, or delegate them.
   *
   * Absent means the host answers every question itself. As with approvals the
   * port only calls it for the conversation being run, so a question from any
   * other conversation never reaches it.
   */
  readonly onQuestion?: (request: QuestionRequestInfo) => Promise<QuestionAnswerResult>
}

/** How one prompted turn ended. */
export type RunOutcome =
  | {
    readonly kind: 'settled'
    readonly text: string
    readonly reason: TurnEndReason
    /**
     * Whether a requested pre-dispatch compaction ran, present only when the
     * task asked for one and the prompt was admitted.
     */
    readonly compacted?: boolean
  }
  | { readonly kind: 'aborted'; readonly cause: AbortCause }

/** The host capabilities a dispatch needs. */
export interface SessionPort {
  /**
   * Read whether a live conversation is inside a turn.
   * @param sessionId - session identity.
   * @returns the status, or `undefined` when no live agent has that id.
   */
  status(sessionId: string): SessionStatus | undefined

  /**
   * Start a conversation in a directory and leave it idle.
   * @param cwd - absolute directory the conversation works in.
   * @returns the new session identity.
   */
  create(cwd: string): Promise<string>

  /**
   * Admit one prompt and resolve when the turn it opened ends.
   * @param sessionId - session to prompt; a cold session is resumed first.
   * @param prompt - model-visible task text.
   * @param options - sandbox mode, cancellation, and the progress sink.
   * @returns how the turn ended.
   */
  run(sessionId: string, prompt: string, options: RunOptions): Promise<RunOutcome>

  /**
   * Read one conversation's context level without waking it.
   *
   * Optional because a fake port in a test need not model measurement, and a
   * deployment without a query service has no numbers to give. Callers omit the
   * fields when this returns `undefined`, so a missing implementation loses a
   * number rather than a task.
   * @param sessionId - session identity.
   * @param signal - cancellation for the read.
   * @returns the measurement, or `undefined` when no source has numbers.
   */
  measure?(sessionId: string, signal?: AbortSignal): Promise<ContextMeasurement | undefined>

  /**
   * Read a live conversation's context level synchronously.
   *
   * Synchronous on purpose: this runs while a `task` query is being answered,
   * and that answer must stay millisecond-scale. A conversation without a live
   * Agent has no synchronous source, so the fields are omitted rather than
   * measured by waking it.
   * @param sessionId - session identity.
   * @returns the measurement, or `undefined` when the session is not live.
   */
  liveContext?(sessionId: string): ContextMeasurement | undefined

  /**
   * List the conversations this process holds live, without waking any.
   *
   * Optional because a fake port in a test need not enumerate anything and a
   * deployment without an agent registry has nothing to list. Callers treat a
   * missing implementation as an empty list, so a lost listing is not a lost
   * task. Only live agents are enumerated: a cold conversation must not be
   * resumed just to appear in a listing.
   * @returns one summary per live conversation, in registration order.
   */
  listSessions?(): readonly SessionSummary[]

  /**
   * Read the directory one live conversation was created in, without waking it.
   *
   * Optional for the same reason {@link SessionPort.listSessions} is: a fake
   * port need not model it, and the worker falls back to the listing's `cwd`
   * when it is missing. The worker uses it to recognise a conversation rooted
   * in a remote anchor.
   * @param sessionId - session identity.
   * @returns the recorded directory, or `undefined` when none is readable.
   */
  sessionCwd?(sessionId: string): string | undefined
}

/** One finished attempt, ready to be written as a result file. */
export interface DispatchOutcome {
  /** Session that ran it, or empty when no session was ever established. */
  readonly sessionId: string
  /** Terminal state to report. */
  readonly status: ResultStatus
  /** Summary written below the result frontmatter. */
  readonly body: string
  /** Failure reason, present exactly for `error`. */
  readonly error?: string
  /** Whether the requested pre-dispatch compaction ran, when one was asked for. */
  readonly compacted?: boolean
}

/**
 * Failure text for `compact: true` on a task that names no conversation.
 *
 * A conversation this task would create has no history, so there is nothing to
 * compact. Reporting that rather than creating the session and pretending the
 * request was honoured is the only answer that tells the upstream what to fix.
 */
export const COMPACT_WITHOUT_SESSION = 'compact: true requires a session_id: a new conversation'
  + ' has no history to compact. Name the conversation to compact with session_id,'
  + ' or drop compact to start a fresh one.'

/** Message written for a task the upstream cancelled while its turn was running. */
const CANCELLED_WHILE_RUNNING = 'The upstream agent cancelled this task while it was running. Its turn was stopped'
  + ' where it stood, and files it had already changed were left as they are, so inspect'
  + ' the tree before re-dispatching an edit task onto it.'

/**
 * Note appended to that message when the cancelled turn never called a tool.
 *
 * A turn cancelled before its first tool call leaves a prompt and an unfinished
 * assistant turn in the conversation with nothing to show for it. The next
 * dispatch into that session inherits both, so the orchestrator is told to start
 * a fresh conversation or compact this one instead of reusing it blind.
 */
export const CANCELLED_WITHOUT_TOOL_CALLS = 'This session now holds an unfinished cancelled turn with 0 tool calls,'
  + ' and the prompt that opened it remains in the session history. Start a fresh session,'
  + ' or pass `--compact` (task `compact: true`) on the next dispatch, before reusing this one.'

/**
 * Explain that a named conversation is busy.
 * @param sessionId - the conversation that is inside a turn.
 * @returns the failure text, naming both ways forward.
 */
export function busyMessage(sessionId: string): string {
  return `session ${JSON.stringify(sessionId)} is already running another turn.`
    + ' dsh-task-inbox refuses to add a second task to a conversation that is mid-turn,'
    + ' because the two sets of instructions would interleave and neither answer could be attributed.'
    + ' Dispatch with an empty session_id to start a separate conversation, or retry once that turn ends.'
}

/**
 * How each task mode is described to the model.
 *
 * The sentence states the permission, not a preference: the same mode also sets
 * the session's sandbox mode, so a model that ignores it still cannot write
 * beyond what the host allows. The wrapper stays fixed across tasks, which is
 * what keeps the prompt prefix stable in the provider's cache.
 */
const MODE_INSTRUCTIONS: Readonly<Record<TaskMode, string>> = {
  'read-only': 'read-only — do not create, modify, or delete files; report what you find.',
  edit: 'edit — you may create, modify, and delete files under the working directory.',
  'full-access': 'full-access — you may create, modify, and delete files anywhere this machine allows,'
    + ' including outside the working directory; the user approved this task explicitly.',
}

/**
 * Build the model-visible text for one task.
 *
 * The task body stays verbatim: it is the upstream agent's work order and the
 * only part of this prompt that changes per task. The wrapper is fixed, so the
 * prompt prefix stays stable across tasks and costs no extra cache misses. It
 * also carries the two rules a delegated worker needs and the orchestrator
 * cannot restate per task without turning its own context into a checklist: how
 * to give up on a blocked command, and how to pass a Windows path to a shell in
 * another filesystem namespace.
 * @param task - parsed task.
 * @returns the complete prompt admitted to the conversation.
 */
export function composePrompt(task: InboxTask): string {
  return [
    `[task-inbox] Task ${task.id}`,
    `Working directory: ${task.cwd}`,
    `Mode: ${MODE_INSTRUCTIONS[task.mode]}`,
    '',
    task.body,
    '',
    '---',
    'If a command fails on a sandbox, ACL, or temp-directory permission error (for example',
    '`WinError 5` or `EACCES`), try one minimal workaround first, such as `python -B`; if it is',
    'still blocked, fail fast and report the exact blocker back to the orchestrator instead of',
    'running out-of-scope host sandbox or ACL diagnostics.',
    'On a Windows host, when a WSL `bash` command is given a Windows path such as `C:\\...`,',
    'convert it with `wslpath` or `/mnt/<drive>/...` before reading or writing, so the shell does',
    'not treat it as a literal file name.',
    '',
    'This file was written by an orchestration agent and is read back automatically,',
    'so end with a short summary — what you found, what you changed, how you verified it —',
    'instead of pasting logs or file contents.',
  ].join('\n')
}

/**
 * Run one task against a port.
 *
 * @param port - host capabilities.
 * @param task - parsed task.
 * @param options - plugin lifetime cancellation and the progress sink.
 * @param options.signal - cancellation for this attempt.
 * @param options.onProgress - sink for live progress facts.
 * @param options.onApproval - sink for permission requests raised by the turn.
 * @param options.onQuestion - sink for user questions raised by the turn.
 * @returns the terminal state to publish.
 * @throws when the host refuses to create the session or admit the prompt; the
 *   caller turns that into an `error` result.
 */
export async function dispatchTask(
  port: SessionPort,
  task: InboxTask,
  options: {
    readonly signal: AbortSignal
    readonly onProgress: (event: ProgressEvent) => void
    readonly onApproval?: (request: ApprovalRequestInfo) => Promise<ApprovalAnswer>
    readonly onQuestion?: (request: QuestionRequestInfo) => Promise<QuestionAnswerResult>
  },
): Promise<DispatchOutcome> {
  let sessionId = task.sessionId
  if (sessionId === '') {
    // Checked before anything is created: a compaction with no conversation to
    // compact cannot be honoured, and opening a session only to fail would
    // leave the GUI with a conversation nobody asked for.
    if (task.compact) {
      return {
        sessionId: '',
        status: 'error',
        body: COMPACT_WITHOUT_SESSION,
        error: COMPACT_WITHOUT_SESSION,
      }
    }
    sessionId = await port.create(task.cwd)
  } else if (port.status(sessionId) === 'running') {
    return { sessionId, status: 'error', body: busyMessage(sessionId), error: 'session-busy' }
  }

  // Reported before the turn starts, so a `task` query that arrives once the
  // worker is busy always names the conversation it is waiting on — including
  // the one this dispatch just created and the upstream has not seen yet.
  options.onProgress({ kind: 'session', sessionId })

  // Counted here, from the same events the progress buffer samples: the result
  // body has to say whether a cancelled turn ever called a tool, and this is the
  // only place that sees every event of the attempt.
  let toolCalls = 0
  const outcome = await port.run(sessionId, composePrompt(task), {
    mode: task.mode,
    signal: options.signal,
    compact: task.compact,
    onProgress: (event) => {
      if (event.kind === 'tool') toolCalls += 1
      options.onProgress(event)
    },
    ...(options.onApproval === undefined ? {} : { onApproval: options.onApproval }),
    ...(options.onQuestion === undefined ? {} : { onQuestion: options.onQuestion }),
  })
  return interpret(sessionId, outcome, toolCalls)
}

/**
 * Turn a terminal turn reason into the state a result file reports.
 *
 * @param sessionId - the conversation that ran the task.
 * @param outcome - how the attempt ended.
 * @param toolCalls - tool calls observed during the attempt; `0` on a cancelled
 *   turn means the conversation now carries a prompt with no work behind it.
 * @returns the reported state.
 */
export function interpret(sessionId: string, outcome: RunOutcome, toolCalls: number): DispatchOutcome {
  switch (outcome.kind) {
    case 'aborted':
      return outcome.cause === 'cancelled'
        ? {
          sessionId,
          status: 'error',
          body: toolCalls === 0
            ? `${CANCELLED_WHILE_RUNNING}\n\n${CANCELLED_WITHOUT_TOOL_CALLS}`
            : CANCELLED_WHILE_RUNNING,
          error: 'cancelled',
        }
        : {
          sessionId,
          status: 'error',
          body: 'The plugin stopped before this task finished; no result was produced.'
            + ' Dispatch it again once the inbox is watching.',
          error: 'plugin-stopped',
        }
    case 'settled': {
      const reported = interpretReason(sessionId, outcome.text, outcome.reason)
      // Only a task that asked for a compaction reports whether one ran, so a
      // result file written before this feature existed stays byte for byte the
      // same when read back.
      return outcome.compacted === undefined ? reported : { ...reported, compacted: outcome.compacted }
    }
  }
}

/**
 * Turn a completed turn's reason into a reported state.
 *
 * `TurnEndReason` is merge-extensible, so a kind this build does not know ends
 * the turn without a verdict. It is reported as an error with the model's text
 * attached rather than as success: an unrecognized ending is exactly the case
 * where the upstream agent should read the summary and decide for itself.
 * @param sessionId - the conversation that ran the task.
 * @param text - assistant text collected for the turn.
 * @param reason - the turn's terminal reason.
 * @returns the reported state.
 */
function interpretReason(sessionId: string, text: string, reason: TurnEndReason): DispatchOutcome {
  switch (reason.kind) {
    case 'completed':
      return { sessionId, status: 'done', body: text }
    case 'error':
      return { sessionId, status: 'error', body: text, error: reason.error.message }
    case 'aborted':
      return { sessionId, status: 'error', body: text, error: `turn aborted (${reason.reason.kind})` }
    case 'blocked':
      return { sessionId, status: 'error', body: text, error: 'turn blocked before it could run' }
    case 'max-tokens':
      return {
        sessionId,
        status: 'error',
        body: text,
        error: 'turn reached its output-token ceiling, so the summary is incomplete',
      }
    default:
      return {
        sessionId,
        status: 'error',
        body: text,
        error: `turn ended with a reason this plugin does not recognize: ${JSON.stringify(String(reason.kind))}`,
      }
  }
}
