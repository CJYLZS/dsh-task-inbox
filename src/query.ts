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
  quoteScalar,
  splitFrontmatter,
  type ParseFailure,
  type ResultStatus,
} from './protocol.ts'

/** The questions this plugin answers. */
export const QUERY_KINDS = ['status', 'task'] as const

/** One answerable question. */
export type QueryKind = typeof QUERY_KINDS[number]

/** Where a task stands, as far as the worker knows. */
export const TASK_STATES = ['unknown', 'queued', 'running', 'finished'] as const

/** One reported task state. */
export type TaskState = typeof TASK_STATES[number]

/** One query parsed out of a query file. */
export interface InboxQuery {
  /** Query identity, from the file name and confirmed by `query_id`. */
  readonly id: string
  /** Which question is asked. */
  readonly kind: QueryKind
  /** Task id a `task` query asks about; empty for `status`. */
  readonly target: string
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
}

/** What a `status` query reports. */
export interface StatusPayload {
  /** Watched directory; `null` while the worker is stopping. */
  readonly dir: string | null
  /** Task inside a turn right now, or `null`. */
  readonly running: string | null
  /** Task ids waiting behind it, in arrival order. */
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
}

/** An answered query, as it is written to disk. */
export type InboxAnswer =
  | {
    readonly queryId: string
    readonly kind: QueryKind | ''
    readonly target: string
    readonly worstCaseMs: number
    readonly payload: StatusPayload | TaskPayload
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

  return { ok: true, query: { id, kind, target } }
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
