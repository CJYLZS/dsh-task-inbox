/**
 * The task vocabulary shared by the wire surface and the worker.
 *
 * What used to be a file contract is now JSON over loopback, so the names of
 * files and the frontmatter rules are gone. What remains is the part both sides
 * still have to agree on: the task shape, the two terminal states, the three
 * behaviours, the rule for a safe task id, and the result truncation marker.
 *
 * @module dsh-task-inbox/protocol
 */

import { truncateText } from './text.ts'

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
 * An id becomes part of a URL path and may still be interpolated into a file
 * name by a client that keeps its own log, so it is restricted to characters
 * that are portable across filesystems and never spell a traversal. A leading
 * `.` is excluded so an id can never produce a hidden file.
 */
const FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/** Suffix a file-protocol claim used to append; still refused so old ids never reappear. */
const LEGACY_CLAIM_SUFFIX = '.running'

/**
 * Test whether one string can be used as a task id.
 *
 * The rule is shared by every id the plugin generates or accepts, so one
 * validator decides what a client may name.
 * @param id - candidate id.
 * @returns whether the id is usable.
 */
export function isFileId(id: string): boolean {
  return FILE_ID_PATTERN.test(id) && !id.endsWith('.tmp') && !id.endsWith(LEGACY_CLAIM_SUFFIX)
}

/**
 * One task as the worker runs it.
 *
 * Field names are the dispatcher's camelCase shape rather than the wire's
 * snake_case; the HTTP surface converts on the way in.
 */
export interface InboxTask {
  /** Task identity. */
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

/**
 * Cut model output down to the budget a result may use.
 * @param text - complete model output.
 * @param maxChars - configured budget.
 * @returns the text, or its head plus a marker naming what was removed.
 */
export function truncateResult(text: string, maxChars: number): string {
  return truncateText(text, maxChars, '\n\n[truncated: {removed} characters omitted by dsh-task-inbox; raise maxResultChars to keep more]')
}
