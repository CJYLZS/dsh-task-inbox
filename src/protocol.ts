/**
 * The file contract between an upstream agent and this plugin.
 *
 * One directory holds both directions and three channels: `task-<id>.md`
 * written by the upstream with `result-<id>.md` written here, `query-<id>.md`
 * written by the upstream with `answer-<id>.md` written here, and
 * `cancel-<id>.md` written by the upstream with `cancel-ack-<id>.md` written
 * here. This module owns every name and the task document; `query.ts` owns the
 * query and answer documents, `cancel.ts` the cancel and acknowledgement
 * documents. Every rule here is read by the other side, so none of it is
 * configurable.
 *
 * Two rules make concurrent readers safe. Writers publish by renaming a `.tmp`
 * file, and readers only accept a name that does not contain `.tmp`. And a worker
 * claims a task by renaming it to `task-<id>.md.running`, which is a single
 * directory operation: of any number of workers and processes, exactly one wins,
 * and a lost race looks like a missing file.
 *
 * @module dsh-task-inbox/protocol
 */

import { isAbsolute } from 'node:path'
import { contextRatio } from './measure.ts'
import { truncateText } from './text.ts'

/** Prefix of a task file name. */
export const TASK_PREFIX = 'task-'

/** Prefix of a result file name. */
export const RESULT_PREFIX = 'result-'

/** Prefix of a query file name. */
export const QUERY_PREFIX = 'query-'

/** Prefix of an answer file name. */
export const ANSWER_PREFIX = 'answer-'

/** Prefix of a cancel request file name. */
export const CANCEL_PREFIX = 'cancel-'

/** Prefix of a cancel acknowledgement file name. */
export const CANCEL_ACK_PREFIX = 'cancel-ack-'

/** Prefix of a pending approval request written by this plugin. */
export const APPROVAL_PREFIX = 'approval-'

/** Prefix of an approval decision written by the upstream agent. */
export const APPROVAL_DECISION_PREFIX = 'approval-decision-'

/** Prefix of an approval acknowledgement written by this plugin. */
export const APPROVAL_ACK_PREFIX = 'approval-ack-'

/** Prefix of a pending user-question request written by this plugin. */
export const QUESTION_PREFIX = 'question-'

/** Prefix of a question answer written by the upstream agent. */
export const QUESTION_ANSWER_PREFIX = 'question-answer-'

/** Prefix of a question acknowledgement written by this plugin. */
export const QUESTION_ACK_PREFIX = 'question-ack-'

/**
 * Prefixes a question id may not use.
 *
 * A question id becomes `question-<id>.md`, so an id starting with `answer-` or
 * `ack-` would produce exactly the name of an answer or an acknowledgement.
 * Refusing the id is cheaper than teaching every reader to disambiguate the
 * three names, and listing the pending channel filters the same fragments out.
 */
export const RESERVED_QUESTION_ID_PREFIXES = ['answer-', 'ack-'] as const

/**
 * Prefixes an approval id may not use.
 *
 * An approval id becomes `approval-<id>.md`, so an id starting with `decision-`
 * or `ack-` would produce exactly the name of a decision or an acknowledgement.
 * Refusing the id is cheaper than teaching every reader to disambiguate the
 * three names, and listing the pending channel filters the same fragments out.
 */
export const RESERVED_APPROVAL_ID_PREFIXES = ['decision-', 'ack-'] as const

/**
 * Prefix a cancel id may not use.
 *
 * A cancel id becomes `cancel-<id>.md`, so an id starting with `ack-` would
 * produce exactly the name of another request's acknowledgement. Refusing the
 * id is cheaper than teaching every reader to disambiguate the two names, and
 * listing the cancel channel filters the same fragment out.
 */
export const RESERVED_CANCEL_ID_PREFIX = 'ack-'

/**
 * Subdirectory finished files are moved into.
 *
 * On the protocol side because both sides write it: the consumer archives what
 * it has read, and this plugin archives what nobody has read by the configured
 * age. Neither side may pick its own name for the same directory.
 */
export const ARCHIVE_DIR_NAME = 'archive'

/** Suffix the claim rename appends, so a claimed file no longer matches its published name. */
export const CLAIM_SUFFIX = '.running'

/**
 * The behaviours a task may ask for.
 *
 * A mode is not only a prompt directive: it also sets the sandbox mode of the
 * session that runs the task, so the permission the model is told about and the
 * permission the host enforces are the same fact. `read-only` is confined to
 * reading, `edit` writes inside the session's workspace, and `full-access` may
 * write anywhere the harness process itself can.
 */
export const TASK_MODES = ['read-only', 'edit', 'full-access'] as const

/** One requested task behaviour. */
export type TaskMode = typeof TASK_MODES[number]

/** The two states a completed task reports. */
export const RESULT_STATUSES = ['done', 'error'] as const

/** One reported task state. */
export type ResultStatus = typeof RESULT_STATUSES[number]

/**
 * Characters an id may contain.
 *
 * An id becomes part of a file name on both channels, so it is restricted to
 * characters that are portable across filesystems and never spell a traversal.
 * Leading `.` is excluded so an id can never produce a hidden file.
 */
const FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/**
 * Test whether one string can be used as a file-id fragment.
 *
 * Tasks, results, queries, and answers each interpolate an id into a file name,
 * so they share one rule. A query id and a task id may be equal: the prefixes
 * keep the four namespaces apart.
 * @param id - candidate id, without a prefix or `.md` suffix.
 * @returns whether the id is usable as a file-name fragment.
 */
export function isFileId(id: string): boolean {
  return FILE_ID_PATTERN.test(id) && !id.endsWith('.tmp') && !id.endsWith(CLAIM_SUFFIX)
}

/**
 * Test whether one string is usable as an approval id.
 *
 * An approval id names three files — the request, the decision, and the
 * acknowledgement — so it must be a file id and must not begin with the part of
 * a name that belongs to the decision or the acknowledgement. The generated form
 * is `${taskId}-${shortRandomHex}`, which always passes.
 * @param id - candidate approval id, without a prefix or `.md` suffix.
 * @returns whether the id is usable.
 */
export function isApprovalId(id: string): boolean {
  if (!isFileId(id)) return false
  return !RESERVED_APPROVAL_ID_PREFIXES.some(prefix => id.startsWith(prefix))
}

/**
 * Test whether one string is usable as a question id.
 *
 * A question id names three files — the request, the answer, and the
 * acknowledgement — so it must be a file id and must not begin with the part of
 * a name that belongs to the answer or the acknowledgement. The generated form
 * is `${taskId}-${shortRandomHex}`, which always passes.
 * @param id - candidate question id, without a prefix or `.md` suffix.
 * @returns whether the id is usable.
 */
export function isQuestionId(id: string): boolean {
  if (!isFileId(id)) return false
  return !RESERVED_QUESTION_ID_PREFIXES.some(prefix => id.startsWith(prefix))
}

/**
 * Build the file name a task arrives under.
 * @param id - task id.
 * @returns the file name inside the inbox directory.
 */
export function taskFileName(id: string): string {
  return `${TASK_PREFIX}${id}.md`
}

/**
 * Build the file name a result is published under.
 * @param id - task id.
 * @returns the file name inside the inbox directory.
 */
export function resultFileName(id: string): string {
  return `${RESULT_PREFIX}${id}.md`
}

/**
 * Build the file name a query arrives under.
 * @param id - query id.
 * @returns the file name inside the inbox directory.
 */
export function queryFileName(id: string): string {
  return `${QUERY_PREFIX}${id}.md`
}

/**
 * Build the file name an answer is published under.
 * @param id - query id.
 * @returns the file name inside the inbox directory.
 */
export function answerFileName(id: string): string {
  return `${ANSWER_PREFIX}${id}.md`
}

/**
 * Build the file name a cancel request arrives under.
 * @param id - cancel id.
 * @returns the file name inside the inbox directory.
 */
export function cancelFileName(id: string): string {
  return `${CANCEL_PREFIX}${id}.md`
}

/**
 * Build the file name a cancel acknowledgement is published under.
 * @param id - cancel id.
 * @returns the file name inside the inbox directory.
 */
export function cancelAckFileName(id: string): string {
  return `${CANCEL_ACK_PREFIX}${id}.md`
}

/**
 * Build the file name a pending approval is published under.
 * @param id - approval id.
 * @returns the file name inside the inbox directory.
 */
export function approvalFileName(id: string): string {
  return `${APPROVAL_PREFIX}${id}.md`
}

/**
 * Build the file name a decision on one approval arrives under.
 * @param id - approval id.
 * @returns the file name inside the inbox directory.
 */
export function approvalDecisionFileName(id: string): string {
  return `${APPROVAL_DECISION_PREFIX}${id}.md`
}

/**
 * Build the file name an approval acknowledgement is published under.
 * @param id - approval id.
 * @returns the file name inside the inbox directory.
 */
export function approvalAckFileName(id: string): string {
  return `${APPROVAL_ACK_PREFIX}${id}.md`
}

/**
 * Build the file name a pending question is published under.
 * @param id - question id.
 * @returns the file name inside the inbox directory.
 */
export function questionFileName(id: string): string {
  return `${QUESTION_PREFIX}${id}.md`
}

/**
 * Build the file name an answer to one question arrives under.
 * @param id - question id.
 * @returns the file name inside the inbox directory.
 */
export function questionAnswerFileName(id: string): string {
  return `${QUESTION_ANSWER_PREFIX}${id}.md`
}

/**
 * Build the file name a question acknowledgement is published under.
 * @param id - question id.
 * @returns the file name inside the inbox directory.
 */
export function questionAckFileName(id: string): string {
  return `${QUESTION_ACK_PREFIX}${id}.md`
}

/**
 * Build the intermediate name an atomic publish writes first.
 * @param name - final file name.
 * @returns the `.tmp` name readers ignore.
 */
export function temporaryFileName(name: string): string {
  return name.endsWith('.md') ? `${name.slice(0, -3)}.tmp.md` : `${name}.tmp`
}

/** One task parsed out of a task file. */
export interface InboxTask {
  /** Task identity, from the file name and confirmed by `task_id`. */
  readonly id: string
  /** Absolute directory the work happens in; the sandbox boundary of the worker session. */
  readonly cwd: string
  /** Exact session to run in, or empty to create a new one. */
  readonly sessionId: string
  /** Requested behaviour: carried into the prompt and applied as the session's sandbox mode. */
  readonly mode: TaskMode
  /**
   * Compact the conversation before this task's prompt is admitted.
   *
   * Only meaningful together with a named `sessionId`: a conversation this task
   * is about to create has no history to compact, so the pair is refused rather
   * than silently ignored.
   */
  readonly compact: boolean
  /** Markdown body, already trimmed. */
  readonly body: string
}

/** Why an inbox document could not be accepted. */
export interface ParseFailure {
  readonly ok: false
  /** Actionable explanation, written into the matching result or answer file. */
  readonly error: string
}

/** A parsed task or the reason it was rejected. */
export type TaskParseResult = { readonly ok: true; readonly task: InboxTask } | ParseFailure

/** One result written back for a task. */
export interface InboxResult {
  /** Task the result answers. */
  readonly taskId: string
  /** Terminal state. */
  readonly status: ResultStatus
  /** Session that ran the task, or empty when none was started. */
  readonly sessionId: string
  /** Directory the task named, echoed so the upstream need not re-read the task file. */
  readonly cwd: string
  /** Wall clock the attempt took. */
  readonly durationSec: number
  /** Why the attempt failed; present exactly for `error`. */
  readonly error?: string
  /** Model summary, already truncated to the configured budget. */
  readonly body: string
  /**
   * Estimated tokens the session's next request would cost, when it was
   * readable. Omitted rather than zero when no measurement service answered.
   */
  readonly contextTokens?: number
  /** Routed context-window capacity of that session, when known. */
  readonly contextWindow?: number
  /**
   * How full the window was, as a three-decimal fraction.
   *
   * Derived from the two figures above, and omitted exactly when either is
   * missing: a ratio without a denominator would be invented.
   */
  readonly contextRatio?: number
  /**
   * Whether the requested pre-dispatch compaction ran.
   *
   * Present only for a task that asked with `compact: true`: `false` means the
   * backend found no safe range and the prompt was admitted as it stood.
   */
  readonly compacted?: boolean
}

/** One frontmatter block and the body that follows it. */
interface FrontmatterBlock {
  readonly fields: ReadonlyMap<string, string>
  readonly body: string
}

/** Rejection with a message, used while parsing. */
function reject(message: string): ParseFailure {
  return { ok: false, error: message }
}

/**
 * Split a leading frontmatter block from its body.
 *
 * Only the flat `key: value` subset this protocol uses is accepted. A line
 * without a colon is rejected rather than skipped: a silently dropped `cwd`
 * line would run the task in the wrong directory, which is worse than refusing
 * the task.
 * @param source - complete file contents.
 * @param subject - noun used in the failure message, so a rejected query does
 *   not blame a task file.
 * @returns the fields and body, or a failure message.
 */
export function splitFrontmatter(source: string, subject = 'task'): FrontmatterBlock | ParseFailure {
  const text = source.startsWith('\uFEFF') ? source.slice(1) : source
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text)
  if (match === null) {
    return reject(`${subject} file must start with a YAML frontmatter block delimited by "---" lines`)
  }
  const fields = new Map<string, string>()
  for (const line of (match[1] ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) return reject(`frontmatter line is not "key: value": ${JSON.stringify(trimmed)}`)
    const key = trimmed.slice(0, colon).trim()
    fields.set(key, unquote(trimmed.slice(colon + 1).trim()))
  }
  return { fields, body: text.slice(match[0].length) }
}

/**
 * Remove one layer of matching quotes from a scalar.
 *
 * A double-quoted scalar is read as a JSON string literal, because that is how
 * this plugin writes one: a value containing a quote, backslash, or newline must
 * read back unchanged, and stripping the delimiters alone would leave the
 * escapes in place.
 * @param value - raw scalar as written.
 * @returns the unquoted value.
 */
function unquote(value: string): string {
  if (value.length < 2) return value
  const quote = value[0]
  if (quote !== '"' && quote !== "'") return value
  if (value.at(-1) !== quote) return value
  if (quote === '"') {
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === 'string') return parsed
    } catch {
      // Not a JSON string literal — a hand-written value with an unescaped
      // quote inside it. The delimiters are still the producer's intent, so the
      // fallback below reads it the lenient way instead of refusing the task.
    }
  }
  return value.slice(1, -1)
}

/**
 * Read a non-negative integer from a frontmatter scalar.
 *
 * Shared by every document that counts something — a duration, a number of
 * progress samples — so one rule decides what counts as a number in this
 * protocol.
 * @param raw - scalar as written.
 * @returns the number, or `undefined` when it is not a non-negative integer.
 */
export function nonNegativeInteger(raw: string): number | undefined {
  if (!/^\d+$/u.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * Read a non-negative decimal from a frontmatter scalar.
 *
 * Used by the one ratio field, which is a fraction rather than a count. The
 * leading-digit requirement is what refuses `NaN`, `Infinity`, and exponent
 * notation: this protocol writes a rounded plain decimal, so anything else is
 * a hand edit that should not be trusted into an answer.
 * @param raw - scalar as written.
 * @returns the number, or `undefined` when it is not a non-negative decimal.
 */
export function nonNegativeDecimal(raw: string): number | undefined {
  if (!/^\d+(?:\.\d+)?$/u.test(raw)) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * Parse one task file into the work order it describes.
 *
 * `cwd` and a non-empty body are required; `mode` defaults to `read-only` so a
 * producer that forgets the field gets the behaviour that cannot damage a tree,
 * and `compact` defaults to `false` so a producer that predates it gets exactly
 * the behaviour it had before. Unknown keys are ignored, so a newer upstream may
 * add its own metadata — and an older one may still send `timeout_sec`, which
 * this plugin no longer interprets: a task runs until its turn ends or the
 * upstream cancels it.
 * @param id - task id derived from the file name.
 * @param source - complete task file contents.
 * @returns the task, or the reason the file was refused.
 */
export function parseTask(id: string, source: string): TaskParseResult {
  if (!isFileId(id)) return reject(`task file name does not encode a usable task id: ${JSON.stringify(id)}`)
  const block = splitFrontmatter(source)
  if ('ok' in block) return block

  const declared = block.fields.get('task_id')
  if (declared !== undefined && declared !== '' && declared !== id) {
    return reject(`frontmatter task_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`)
  }

  const cwd = block.fields.get('cwd')
  if (cwd === undefined || cwd === '') return reject('frontmatter cwd is required')
  if (cwd.includes('\0')) return reject('frontmatter cwd must not contain NUL')
  if (!isAbsolute(cwd)) return reject(`frontmatter cwd must be absolute, got ${JSON.stringify(cwd)}`)

  const sessionId = (block.fields.get('session_id') ?? '').trim()
  if (/\s/u.test(sessionId)) return reject('frontmatter session_id must not contain whitespace')

  const modeRaw = (block.fields.get('mode') ?? 'read-only').trim()
  const mode = TASK_MODES.find(candidate => candidate === modeRaw)
  if (mode === undefined) {
    return reject(`frontmatter mode must be one of ${TASK_MODES.join(' | ')}, got ${JSON.stringify(modeRaw)}`)
  }

  // An unknown spelling is refused rather than read as `false`: a producer that
  // wrote `compact: yes` meant to compact, and admitting the prompt uncompacted
  // would silently do the opposite of what it asked.
  const compactRaw = (block.fields.get('compact') ?? 'false').trim()
  if (compactRaw !== 'true' && compactRaw !== 'false') {
    return reject(`frontmatter compact must be true or false, got ${JSON.stringify(compactRaw)}`)
  }
  const compact = compactRaw === 'true'

  const body = block.body.trim()
  if (body === '') return reject('task body is empty; put the work order below the frontmatter block')

  return { ok: true, task: { id, cwd, sessionId, mode, compact, body } }
}

/**
 * Quote one frontmatter scalar.
 *
 * JSON string escaping is a subset of the YAML double-quoted form, so a value
 * containing a quote, backslash, or newline still reads back unchanged.
 * @param value - scalar to write.
 * @returns the quoted scalar.
 */
export function quoteScalar(value: string): string {
  return JSON.stringify(value)
}

/**
 * Format one result file.
 *
 * Every result repeats the session identity and the directory the task named:
 * the upstream stores one `session_id` and reuses it on the next task to keep a
 * conversation going, and it never has to re-open the task file it may already
 * have archived.
 *
 * The context fields are optional on purpose. A composition with no measurement
 * service writes none of them, so a result file stays byte for byte what an
 * older reader expects; a reader that knows them gets the occupancy of the
 * conversation it is about to continue, which is the number that decides
 * whether the next dispatch should ask for a compaction.
 * @param result - the completed attempt.
 * @returns complete file contents, newline-terminated.
 */
export function formatResult(result: InboxResult): string {
  const ratio = result.contextRatio ?? contextRatio(result.contextTokens, result.contextWindow)
  const lines = [
    '---',
    `task_id: ${quoteScalar(result.taskId)}`,
    `status: ${quoteScalar(result.status)}`,
    `session_id: ${quoteScalar(result.sessionId)}`,
    `cwd: ${quoteScalar(result.cwd)}`,
    `duration_sec: ${String(result.durationSec)}`,
    ...(result.error === undefined ? [] : [`error: ${quoteScalar(result.error)}`]),
    ...(result.contextTokens === undefined ? [] : [`context_tokens: ${String(result.contextTokens)}`]),
    ...(result.contextWindow === undefined ? [] : [`context_window: ${String(result.contextWindow)}`]),
    ...(ratio === undefined ? [] : [`context_ratio: ${String(ratio)}`]),
    ...(result.compacted === undefined ? [] : [`compacted: ${quoteScalar(result.compacted ? 'true' : 'false')}`]),
    '---',
    '',
    result.body.trim(),
    '',
  ]
  return lines.join('\n')
}

/**
 * One result read back from disk.
 *
 * `body` is the text as written, not the budgeted text a result is limited to:
 * whoever reads it decides how much survives into its own answer.
 */
export interface PublishedResult {
  /** Terminal state the task reported. */
  readonly status: ResultStatus
  /** Session that ran the task. */
  readonly sessionId: string
  /** Directory the task named. */
  readonly cwd: string
  /** Wall clock the attempt took. */
  readonly durationSec: number
  /** Failure reason, present exactly for `error` results. */
  readonly error?: string
  /** Estimated next-request tokens, when the result recorded one. */
  readonly contextTokens?: number
  /** Routed context-window capacity, when the result recorded one. */
  readonly contextWindow?: number
  /** Stored window-occupancy fraction, when the result recorded one. */
  readonly contextRatio?: number
  /** Whether the requested pre-dispatch compaction ran. */
  readonly compacted?: boolean
  /** Result body as written. */
  readonly body: string
}

/**
 * Read one published result back into the facts it reported.
 *
 * A field this plugin always writes is required, and an unrecognized `status`
 * refuses the file: a query that guessed would report a state the result never
 * claimed. A file that fails here is still reported as published; only its
 * fields are withheld.
 * @param source - complete result file contents.
 * @returns the reported facts, or `undefined` when the file is not a usable result.
 */
export function parseResult(source: string): PublishedResult | undefined {
  const block = splitFrontmatter(source, 'result')
  if ('ok' in block) return undefined
  const status = RESULT_STATUSES.find(candidate => candidate === block.fields.get('status'))
  if (status === undefined) return undefined
  const sessionId = block.fields.get('session_id')
  const cwd = block.fields.get('cwd')
  const durationRaw = block.fields.get('duration_sec')
  if (sessionId === undefined || cwd === undefined || durationRaw === undefined) return undefined
  const durationSec = nonNegativeInteger(durationRaw)
  if (durationSec === undefined) return undefined
  const error = block.fields.get('error')
  const tokensRaw = block.fields.get('context_tokens')
  const windowRaw = block.fields.get('context_window')
  const ratioRaw = block.fields.get('context_ratio')
  const compactedRaw = block.fields.get('compacted')
  const contextTokens = tokensRaw === undefined ? undefined : nonNegativeInteger(tokensRaw)
  const contextWindow = windowRaw === undefined ? undefined : nonNegativeInteger(windowRaw)
  // The stored ratio is preferred when it is readable, and recomputed when only
  // its two inputs are: a file written before the field existed still answers
  // the same question.
  const contextStored = ratioRaw === undefined ? undefined : nonNegativeDecimal(ratioRaw)
  const storedRatio = contextStored ?? contextRatio(contextTokens, contextWindow)
  let compacted: boolean | undefined
  if (compactedRaw === 'true') compacted = true
  else if (compactedRaw === 'false') compacted = false
  return {
    status,
    sessionId,
    cwd,
    durationSec,
    ...(error === undefined || error === '' ? {} : { error }),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(storedRatio === undefined ? {} : { contextRatio: storedRatio }),
    ...(compacted === undefined ? {} : { compacted }),
    body: block.body.trim(),
  }
}

/**
 * Cut model output down to the budget a result file is allowed.
 * @param text - complete model output.
 * @param maxChars - configured budget.
 * @returns the text, or its head plus a marker naming what was removed.
 */
export function truncateResult(text: string, maxChars: number): string {
  return truncateText(text, maxChars, '\n\n[truncated: {removed} characters omitted by dsh-task-inbox; raise maxResultChars to keep more]')
}
