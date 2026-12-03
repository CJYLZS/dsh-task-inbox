/**
 * The query and answer documents: the read-only half of the inbox.
 *
 * A task can only be observed by waiting for its result, which tells the
 * upstream nothing when no result is ever written. A query closes that gap: the
 * upstream writes `query-<id>.md`, and this plugin answers from its own state —
 * no model, no conversation, nothing queued behind a running turn — so the
 * answer arrives within one scan instead of within one task.
 *
 * Two consequences shape the format. Answers are JSON in the body, because the
 * upstream parses them rather than reads them. And every answer repeats
 * `worst_case_ms`: that number is the deadline after which the upstream should
 * treat the query as failed, so the contract for giving up travels with the
 * answer that is not coming.
 *
 * @module dsh-task-inbox/query
 */

import {
  isFileId,
  nonNegativeInteger,
  quoteScalar,
  splitFrontmatter,
  type ParseFailure,
  type ResultStatus,
} from './protocol.ts'
import {
  PROGRESS_DEFAULT_LIMIT,
  PROGRESS_MAX_LIMIT,
  type ProgressSnapshot,
} from './progress.ts'

/** The questions this plugin answers. */
export const QUERY_KINDS = ['status', 'task', 'session'] as const

/** One answerable question. */
export type QueryKind = typeof QUERY_KINDS[number]

/** Where a task stands, as far as the worker knows. */
export const TASK_STATES = ['unknown', 'queued', 'running', 'finished'] as const

/** One reported task state. */
export type TaskState = typeof TASK_STATES[number]

/**
 * The states a conversation can be reported in.
 *
 * `cold` covers every conversation this process holds no live Agent for — the
 * one that exists on disk and the one that never did. The distinction costs a
 * read this plugin does not own, and a `session` query never wakes a session to
 * learn it; the context numbers, which do come from that session's own log,
 * tell the caller whether there was anything to measure.
 */
export const SESSION_STATES = ['idle', 'running', 'cold'] as const

/** One reported conversation state. */
export type SessionState = typeof SESSION_STATES[number]

/** One query parsed out of a query file. */
export interface InboxQuery {
  /** Query identity, from the file name and confirmed by `query_id`. */
  readonly id: string
  /** Which question is asked. */
  readonly kind: QueryKind
  /** Task id a `task` query asks about, or session id a `session` query asks about; empty for `status`. */
  readonly target: string
  /**
   * Samples a `task` answer may carry, from `progress_limit`; already clamped
   * to {@link PROGRESS_MAX_LIMIT}.
   */
  readonly progressLimit: number
  /** Window a `task` answer may sample from, from `progress_window_sec`; `0` is unlimited. */
  readonly progressWindowSec: number
}

/** A parsed query or the reason it was rejected. */
export type QueryParseResult = { readonly ok: true; readonly query: InboxQuery } | ParseFailure

/** One result file as a `task` query reports it. */
export interface TaskResult {
  /** Terminal state the task reported. */
  readonly status: ResultStatus
  /** Session that ran the task. */
  readonly session_id: string
  /** Directory the task named. */
  readonly cwd: string
  /** Wall clock the attempt took. */
  readonly duration_sec: number
  /** Failure reason; `null` for a `done` result. */
  readonly error: string | null
  /** Estimated next-request tokens of the session, when the result recorded one. */
  readonly context_tokens?: number
  /** Routed context-window capacity, when the result recorded one. */
  readonly context_window?: number
  /** Window-occupancy fraction, when both figures are known. */
  readonly context_ratio?: number
  /** Whether a requested pre-dispatch compaction ran; omitted when none was asked for. */
  readonly compacted?: boolean
}

/**
 * What a `session` query reports.
 *
 * Read-only and answerable for a cold conversation: the measurement comes from
 * the session's own log, so asking what a conversation's context looks like
 * never wakes it. Numbers are omitted rather than zeroed when no service
 * answered, which is the same rule every other surface follows.
 */
export interface SessionPayload {
  /** Conversation the answer is about. */
  readonly session_id: string
  /** Live turn state, or `cold` when this process holds no Agent for it. */
  readonly status: SessionState
  /** Estimated tokens the next request would cost, when readable. */
  readonly context_tokens?: number
  /** Routed context-window capacity, when known. */
  readonly context_window?: number
  /** Window-occupancy fraction, when both figures are known. */
  readonly context_ratio?: number
}

/** What a `status` query reports. */
export interface StatusPayload {
  /** Watched directory; `null` while the worker is stopping. */
  readonly dir: string | null
  /** Task inside a turn right now (the earliest still running when concurrent), or `null`. */
  readonly running: string | null
  /**
   * All tasks currently inside a turn when more than one is running concurrently.
   *
   * Omitted when zero or one task is running so single-task answers stay byte
   * for byte identical to the single-lane format.
   */
  readonly running_ids?: readonly string[]
  /** Task ids waiting behind running ones, in arrival order within their lanes. */
  readonly queued: readonly string[]
  /** Most recently published result, as the worker remembers it. */
  readonly last: { readonly id: string; readonly status: ResultStatus } | null
}

/** What a `task` query reports. */
export interface TaskPayload {
  /** Where the task stands. `unknown` is the signal that a dispatch was lost. */
  readonly state: TaskState
  /** Published result, when there is one. */
  readonly result: TaskResult | null
  /** Result body, already truncated to the configured budget. */
  readonly body: string
  /**
   * What the running turn is doing, present exactly when `state` is `running`.
   *
   * Absent for every other state rather than `null`: a finished task already
   * has a result to read, and omitting the field keeps those answers byte for
   * byte what they were before progress existed.
   */
  readonly progress?: ProgressSnapshot
}

/** An answered query, as it is written to disk. */
export type InboxAnswer =
  | {
    readonly queryId: string
    readonly kind: QueryKind | ''
    readonly target: string
    readonly worstCaseMs: number
    readonly payload: StatusPayload | TaskPayload | SessionPayload
  }
  | {
    readonly queryId: string
    readonly kind: QueryKind | ''
    readonly target: string
    readonly worstCaseMs: number
    readonly error: string
  }

/**
 * Rejection with a message, used while parsing.
 * @param message - actionable explanation.
 * @returns the failure this module's callers write into an answer.
 */
function reject(message: string): ParseFailure {
  return { ok: false, error: message }
}

/**
 * Parse one query file into the question it asks.
 *
 * `kind` is required: the payload differs per kind, and a default here would
 * answer a question the upstream did not ask. A free-form body is ignored, so
 * an upstream may leave notes in the file it writes.
 *
 * A `task` query may also narrow the progress block with `progress_limit` and
 * `progress_window_sec`; both are optional, and both keep their defaults when a
 * file written before they existed omits them.
 * @param id - query id derived from the file name.
 * @param source - complete query file contents.
 * @returns the query, or the reason the file was refused.
 */
export function parseQuery(id: string, source: string): QueryParseResult {
  if (!isFileId(id)) return reject(`query file name does not encode a usable query id: ${JSON.stringify(id)}`)
  const block = splitFrontmatter(source, 'query')
  if ('ok' in block) return block

  const declared = block.fields.get('query_id')
  if (declared !== undefined && declared !== '' && declared !== id) {
    return reject(`frontmatter query_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`)
  }

  const kindRaw = (block.fields.get('kind') ?? '').trim()
  const kind = QUERY_KINDS.find(candidate => candidate === kindRaw)
  if (kind === undefined) {
    return reject(`frontmatter kind must be one of ${QUERY_KINDS.join(' | ')}, got ${JSON.stringify(kindRaw)}`)
  }

  const target = (block.fields.get('target') ?? '').trim()
  if (kind === 'task') {
    if (target === '') return reject('frontmatter target is required for a "task" query')
    if (!isFileId(target)) {
      return reject(`frontmatter target must be a task id, got ${JSON.stringify(target)}`)
    }
  }
  // A session id never becomes part of a file name, so it only has to be
  // present: refusing one for looking unlike a task id would reject a real
  // conversation the host itself named.
  if (kind === 'session' && target === '') {
    return reject('frontmatter target is required for a "session" query: name the session_id to report on')
  }

  const limitRaw = block.fields.get('progress_limit')
  let progressLimit = PROGRESS_DEFAULT_LIMIT
  if (limitRaw !== undefined && limitRaw !== '') {
    const parsed = nonNegativeInteger(limitRaw)
    if (parsed === undefined || parsed === 0) {
      return reject(`frontmatter progress_limit must be a positive whole number, got ${JSON.stringify(limitRaw)}`)
    }
    // Asking for more than the ceiling is honoured as the ceiling rather than
    // refused: the upstream gets a bounded answer either way, and the count it
    // did not receive is reported as `omitted_entries`.
    progressLimit = Math.min(parsed, PROGRESS_MAX_LIMIT)
  }

  const windowRaw = block.fields.get('progress_window_sec')
  let progressWindowSec = 0
  if (windowRaw !== undefined && windowRaw !== '') {
    const parsed = nonNegativeInteger(windowRaw)
    if (parsed === undefined) {
      return reject(`frontmatter progress_window_sec must be a whole number of seconds, got ${JSON.stringify(windowRaw)}`)
    }
    progressWindowSec = parsed
  }

  return { ok: true, query: { id, kind, target, progressLimit, progressWindowSec } }
}

/**
 * Format one answer file.
 *
 * A rejected query still gets an answer carrying its reason: an upstream that
 * graded the task wrong should read why, not wait for silence. The body is
 * always one JSON object, so a parser needs no special case.
 * @param answer - the answer to write.
 * @returns complete file contents, newline-terminated.
 */
export function formatAnswer(answer: InboxAnswer): string {
  const failed = 'error' in answer
  const body = failed
    ? JSON.stringify({ error: answer.error }, null, 2)
    : JSON.stringify(answer.payload, null, 2)
  const lines = [
    '---',
    `query_id: ${quoteScalar(answer.queryId)}`,
    `kind: ${quoteScalar(answer.kind)}`,
    `target: ${quoteScalar(answer.target)}`,
    `ok: ${quoteScalar(failed ? 'false' : 'true')}`,
    `worst_case_ms: ${String(answer.worstCaseMs)}`,
    ...(failed ? [`error: ${quoteScalar(answer.error)}`] : []),
    '---',
    '',
    body,
    '',
  ]
  return lines.join('\n')
}
