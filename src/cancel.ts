/**
 * The cancel request and its acknowledgement: the control channel.
 *
 * A query asks a question and is safe to repeat, so a query file that arrives
 * twice is answered twice and nobody cares. Cancelling is not that kind of
 * operation — it changes what the worker does — so it gets its own channel
 * rather than a third query kind: `cancel-<id>.md` in, `cancel-ack-<id>.md`
 * back. Keeping the two apart is what lets the query side promise that
 * answering it never has a side effect.
 *
 * The acknowledgement repeats `worst_case_ms` for the same reason an answer
 * does: it is the deadline after which the upstream should stop waiting for one.
 * The body is JSON with the outcome, because the upstream branches on it.
 *
 * @module dsh-task-inbox/cancel
 */

import {
  RESERVED_CANCEL_ID_PREFIX,
  isFileId,
  quoteScalar,
  splitFrontmatter,
  type ParseFailure,
} from './protocol.ts'

/** Outcomes one cancel request can have. */
export const CANCEL_OUTCOMES = ['cancelled_queued', 'cancelling_running', 'already_finished', 'unknown'] as const

/** One reported cancel outcome. */
export type CancelOutcome = typeof CANCEL_OUTCOMES[number]

/** One cancel request parsed out of a file. */
export interface InboxCancel {
  /** Request identity, from the file name and confirmed by `cancel_id`. */
  readonly id: string
  /** Task whose work should be abandoned. */
  readonly target: string
  /** Why the upstream no longer wants the result; empty when it said nothing. */
  readonly reason: string
}

/** A parsed cancel request or the reason it was rejected. */
export type CancelParseResult = { readonly ok: true; readonly cancel: InboxCancel } | ParseFailure

/**
 * One acknowledgement written back for a cancel request.
 *
 * `ok` is the verdict on the request itself, so a refusal and an outcome are
 * never confused: a malformed request is `ok: false` with `outcome: "unknown"`,
 * because nothing was found to cancel.
 */
export interface CancelAck {
  /** Request this acknowledges. */
  readonly cancelId: string
  /** Task the request named; empty when the request could not be read. */
  readonly target: string
  /** Whether the request was understood and acted on. */
  readonly ok: boolean
  /** What happened to the task. */
  readonly outcome: CancelOutcome
  /** Longest an upstream should wait for this acknowledgement, in milliseconds. */
  readonly worstCaseMs: number
  /** Why the request was refused; present exactly when `ok` is `false`. */
  readonly error?: string
}

/**
 * Rejection with a message, used while parsing.
 * @param message - actionable explanation.
 * @returns the failure this module's callers write into an acknowledgement.
 */
function reject(message: string): ParseFailure {
  return { ok: false, error: message }
}

/**
 * Parse one cancel request into the task it targets.
 *
 * `target` is the only required field: a cancel says which task to abandon, and
 * the reason is for the human reading the result afterwards. The body is
 * ignored, so an upstream may leave notes in the file it writes.
 * @param id - cancel id derived from the file name.
 * @param source - complete cancel file contents.
 * @returns the request, or the reason the file was refused.
 */
export function parseCancel(id: string, source: string): CancelParseResult {
  if (!isFileId(id)) return reject(`cancel file name does not encode a usable cancel id: ${JSON.stringify(id)}`)
  if (id.startsWith(RESERVED_CANCEL_ID_PREFIX)) {
    return reject(`cancel id must not start with ${JSON.stringify(RESERVED_CANCEL_ID_PREFIX)},`
      + ' because that name belongs to another request\'s acknowledgement')
  }
  const block = splitFrontmatter(source, 'cancel')
  if ('ok' in block) return block

  const declared = block.fields.get('cancel_id')
  if (declared !== undefined && declared !== '' && declared !== id) {
    return reject(`frontmatter cancel_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`)
  }

  const target = (block.fields.get('target') ?? '').trim()
  if (target === '') return reject('frontmatter target is required: name the task id to cancel')
  if (!isFileId(target)) return reject(`frontmatter target must be a task id, got ${JSON.stringify(target)}`)

  return { ok: true, cancel: { id, target, reason: (block.fields.get('reason') ?? '').trim() } }
}

/**
 * Format one cancel acknowledgement.
 *
 * The frontmatter carries what a shell reader needs; the body carries the one
 * field a program branches on. A refused request is still acknowledged, because
 * silence leaves the upstream waiting for a file that will never appear.
 * @param ack - the acknowledgement to write.
 * @returns complete file contents, newline-terminated.
 */
export function formatCancelAck(ack: CancelAck): string {
  const lines = [
    '---',
    `cancel_id: ${quoteScalar(ack.cancelId)}`,
    `target: ${quoteScalar(ack.target)}`,
    `ok: ${quoteScalar(ack.ok ? 'true' : 'false')}`,
    `worst_case_ms: ${String(ack.worstCaseMs)}`,
    ...(ack.error === undefined ? [] : [`error: ${quoteScalar(ack.error)}`]),
    '---',
    '',
    JSON.stringify({ outcome: ack.outcome }, null, 2),
    '',
  ]
  return lines.join('\n')
}
