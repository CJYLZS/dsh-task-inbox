/**
 * The approval channel: a permission request, the decision on it, and the
 * receipt that says what happened.
 *
 * A task can hit a host permission boundary mid-turn — a command outside its
 * sandbox, a write outside its workspace. The host asks its `approval/request`
 * answerers, and without one the request fails closed and the task stalls. This
 * plugin answers only for tasks it is itself running: it publishes
 * `approval-<id>.md` with everything the upstream agent needs to decide, and the
 * decision comes back as `approval-decision-<id>.md` with an
 * `approval-ack-<id>.md` receipt.
 *
 * The request embeds the running task's progress snapshot and the tool call's
 * arguments, so the orchestrator can judge "is this permission in scope, and
 * why is it asking" without spending an extra query round trip. The approval id
 * is `${taskId}-${shortRandomHex}`: a client waiting on one task can match
 * `approval-<taskId>-*` without being woken by another task's request.
 *
 * @module dsh-task-inbox/approval
 */

import { randomBytes } from 'node:crypto'
import {
  APPROVAL_ACK_PREFIX,
  APPROVAL_DECISION_PREFIX,
  APPROVAL_PREFIX,
  isApprovalId,
  isFileId,
  quoteScalar,
  splitFrontmatter,
  type ParseFailure,
} from './protocol.ts'
import { PROGRESS_PHASES, type ProgressPhase, type ProgressSnapshot } from './progress.ts'

/** The decisions a client may write into a decision file. */
export const APPROVAL_DECISIONS = ['allow', 'reject'] as const

/** One answer to a pending approval. */
export type ApprovalDecision = typeof APPROVAL_DECISIONS[number]

/** The outcomes an acknowledgement reports. */
export const APPROVAL_ACK_OUTCOMES = ['allowed', 'rejected', 'expired', 'unknown'] as const

/** What became of one decision. */
export type ApprovalAckOutcome = typeof APPROVAL_ACK_OUTCOMES[number]

/** One pending approval, as the request file describes it. */
export interface InboxApprovalRequest {
  /** Approval identity, from the file name and confirmed by `approval_id`. */
  readonly approvalId: string
  /** Task whose turn is blocked on this decision. */
  readonly taskId: string
  /** Session running that task. */
  readonly sessionId: string
  /** Tool whose operation needs the decision. */
  readonly toolName: string
  /** Exact tool call, when the host supplied one. */
  readonly callId?: string
  /** Why the host is asking, in the asker's own words. */
  readonly reason?: string
  /** Localized presentation of the reason, flattened to the `en` text. */
  readonly displayReason?: string
  /** Tool arguments as the model produced them, cut to the request budget. */
  readonly toolArguments?: string
  /** Progress of the blocked task at the moment it asked. */
  readonly progress?: ProgressSnapshot
}

/** A parsed request or the reason it was rejected. */
export type ApprovalRequestParseResult =
  | { readonly ok: true; readonly request: InboxApprovalRequest }
  | ParseFailure

/** One decision read back from a decision file. */
export interface InboxApprovalDecision {
  /** Approval the decision answers. */
  readonly approvalId: string
  /** What the client decided. */
  readonly decision: ApprovalDecision
  /** Why the client decided that; empty when it said nothing. */
  readonly reason: string
  /** Task the approval belonged to, when the client knew it. */
  readonly taskId?: string
}

/** A parsed decision or the reason it was rejected. */
export type ApprovalDecisionParseResult =
  | { readonly ok: true; readonly decision: InboxApprovalDecision }
  | ParseFailure

/**
 * One acknowledgement written back for a decision.
 *
 * `ok` is the verdict on the decision itself, so a refusal and an outcome are
 * never confused: a decision this worker cannot apply is `ok: false`, while a
 * well-formed decision has an outcome even when its verdict was `reject`.
 */
export interface ApprovalAck {
  /** Approval this acknowledges. */
  readonly approvalId: string
  /** Task the approval belonged to; empty when it could not be determined. */
  readonly taskId: string
  /** Whether the decision was understood and applied. */
  readonly ok: boolean
  /** What became of the pending approval. */
  readonly outcome: ApprovalAckOutcome
  /** Longest an upstream should wait for this acknowledgement, in milliseconds. */
  readonly worstCaseMs: number
  /** Why the decision was refused; present exactly when `ok` is `false`. */
  readonly error?: string
}

/**
 * Build the id one approval is published under.
 *
 * The task id prefix is what lets a client waiting on that task distinguish its
 * request from any other task's request in the same directory; the random tail
 * keeps two requests of the same task apart.
 * @param taskId - task whose turn is blocked.
 * @param random - hex tail source; tests may pin it.
 * @returns an id usable for all three approval files.
 */
export function makeApprovalId(taskId: string, random: () => string = () => randomBytes(3).toString('hex')): string {
  return `${taskId}-${random()}`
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
 * Format one pending approval file.
 *
 * The frontmatter carries the identity a shell reader needs, while the body is
 * one JSON object with the full payload: display text, tool arguments, and the
 * progress snapshot taken when the permission was asked for. A human can read
 * the top of the file; the orchestrator parses the body.
 * @param request - the pending approval.
 * @returns complete file contents, newline-terminated.
 */
export function formatApprovalRequest(request: InboxApprovalRequest): string {
  const body = {
    approval_id: request.approvalId,
    task_id: request.taskId,
    session_id: request.sessionId,
    tool_name: request.toolName,
    call_id: request.callId ?? null,
    reason: request.reason ?? null,
    display_reason: request.displayReason ?? null,
    tool_arguments: request.toolArguments ?? null,
    progress: request.progress ?? null,
  }
  const lines = [
    '---',
    `approval_id: ${quoteScalar(request.approvalId)}`,
    `task_id: ${quoteScalar(request.taskId)}`,
    `session_id: ${quoteScalar(request.sessionId)}`,
    `tool_name: ${quoteScalar(request.toolName)}`,
    ...(request.callId === undefined ? [] : [`call_id: ${quoteScalar(request.callId)}`]),
    ...(request.reason === undefined ? [] : [`reason: ${quoteScalar(request.reason)}`]),
    '---',
    '',
    JSON.stringify(body, null, 2),
    '',
  ]
  return lines.join('\n')
}

/**
 * Parse one pending approval file.
 *
 * The id comes from the file name and is confirmed by `approval_id` when the
 * producer wrote one. Identity fields are required because every branch that
 * consumes a request names the task it belongs to; the optional fields are
 * treated as optional even when the body carries them as `null`.
 * @param id - approval id derived from the file name.
 * @param source - complete request file contents.
 * @returns the request, or the reason the file was refused.
 */
export function parseApprovalRequest(id: string, source: string): ApprovalRequestParseResult {
  if (!isApprovalId(id)) return reject(approvalIdRefusal(id))
  const block = splitFrontmatter(source, 'approval')
  if ('ok' in block) return block

  const declared = block.fields.get('approval_id')
  if (declared !== undefined && declared !== '' && declared !== id) {
    return reject(`frontmatter approval_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`)
  }

  const taskId = (block.fields.get('task_id') ?? '').trim()
  if (taskId === '') return reject('frontmatter task_id is required: name the task whose turn is blocked')
  if (!isFileId(taskId)) return reject(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`)

  const toolName = (block.fields.get('tool_name') ?? '').trim()
  if (toolName === '') return reject('frontmatter tool_name is required: name the tool asking for permission')

  let payload: Record<string, unknown> = {}
  const bodyText = block.body.trim()
  if (bodyText !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      return reject('approval body must be a JSON object describing the pending permission')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return reject('approval body must be a JSON object describing the pending permission')
    }
    payload = parsed as Record<string, unknown>
  }

  const sessionId = stringField(payload.session_id) ?? (block.fields.get('session_id') ?? '').trim()
  const callId = stringField(payload.call_id) ?? block.fields.get('call_id')
  const reason = stringField(payload.reason) ?? block.fields.get('reason')
  const displayReason = displayReasonText(payload.display_reason)
  const toolArguments = stringField(payload.tool_arguments)
  const progress = parseProgress(payload.progress)

  return {
    ok: true,
    request: {
      approvalId: id,
      taskId,
      sessionId,
      toolName,
      ...(callId === undefined || callId === '' ? {} : { callId }),
      ...(reason === undefined || reason === '' ? {} : { reason }),
      ...(displayReason === undefined ? {} : { displayReason }),
      ...(toolArguments === undefined ? {} : { toolArguments }),
      ...(progress === undefined ? {} : { progress }),
    },
  }
}

/**
 * Format one decision file, as the client side of the protocol writes it.
 *
 * The plugin reads this; the client owns writing it. Provided here so both
 * sides of the contract are described by one module and the tests can build a
 * decision without hand-assembling YAML.
 * @param decision - the decision to write.
 * @returns complete file contents, newline-terminated.
 */
export function formatApprovalDecision(decision: InboxApprovalDecision): string {
  const lines = [
    '---',
    `approval_id: ${quoteScalar(decision.approvalId)}`,
    `decision: ${quoteScalar(decision.decision)}`,
    ...(decision.taskId === undefined ? [] : [`task_id: ${quoteScalar(decision.taskId)}`]),
    ...(decision.reason === '' ? [] : [`reason: ${quoteScalar(decision.reason)}`]),
    '---',
    '',
  ]
  return lines.join('\n')
}

/**
 * Parse one decision file.
 *
 * `decision` is the only field that changes behaviour, and an unrecognized
 * value is refused rather than guessed: a typo must not silently allow an
 * operation the orchestrator meant to stop.
 * @param id - approval id derived from the file name.
 * @param source - complete decision file contents.
 * @returns the decision, or the reason the file was refused.
 */
export function parseApprovalDecision(id: string, source: string): ApprovalDecisionParseResult {
  if (!isApprovalId(id)) return reject(approvalIdRefusal(id))
  const block = splitFrontmatter(source, 'approval decision')
  if ('ok' in block) return block

  const declared = block.fields.get('approval_id')
  if (declared !== undefined && declared !== '' && declared !== id) {
    return reject(`frontmatter approval_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`)
  }

  const raw = (block.fields.get('decision') ?? '').trim()
  const decision = APPROVAL_DECISIONS.find(candidate => candidate === raw)
  if (decision === undefined) {
    return reject(`frontmatter decision must be one of ${APPROVAL_DECISIONS.join(' | ')}, got ${JSON.stringify(raw)}`)
  }

  const taskId = (block.fields.get('task_id') ?? '').trim()
  if (taskId !== '' && !isFileId(taskId)) {
    return reject(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`)
  }

  return {
    ok: true,
    decision: {
      approvalId: id,
      decision,
      reason: (block.fields.get('reason') ?? '').trim(),
      ...(taskId === '' ? {} : { taskId }),
    },
  }
}

/**
 * Format one approval acknowledgement.
 * @param ack - the acknowledgement to write.
 * @returns complete file contents, newline-terminated.
 */
export function formatApprovalAck(ack: ApprovalAck): string {
  return [
    '---',
    `approval_id: ${quoteScalar(ack.approvalId)}`,
    `task_id: ${quoteScalar(ack.taskId)}`,
    `ok: ${quoteScalar(ack.ok ? 'true' : 'false')}`,
    `outcome: ${quoteScalar(ack.outcome)}`,
    `worst_case_ms: ${String(ack.worstCaseMs)}`,
    ...(ack.error === undefined ? [] : [`error: ${quoteScalar(ack.error)}`]),
    '---',
    '',
  ].join('\n')
}

/**
 * Explain why an approval id is unusable.
 * @param id - the refused id.
 * @returns the refusal message.
 */
function approvalIdRefusal(id: string): string {
  if (!isFileId(id)) return `approval file name does not encode a usable approval id: ${JSON.stringify(id)}`
  return `approval id must not start with ${APPROVAL_DECISION_PREFIX.slice(APPROVAL_PREFIX.length)}`
    + ` or ${APPROVAL_ACK_PREFIX.slice(APPROVAL_PREFIX.length)}, because those names belong to a decision or`
    + ' an acknowledgement'
}

/**
 * Read an optional string field without trusting its runtime type.
 * @param value - value from a parsed JSON body.
 * @returns the string, or `undefined` when it is absent or not a string.
 */
function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Flatten a display reason to its English text.
 *
 * The host's field is a locale map; the inbox protocol stores one string,
 * because the upstream agent reads one language and the map's other entries
 * would only be noise in a file it must parse.
 * @param value - value from a parsed JSON body.
 * @returns the `en` text, or `undefined` when there is none.
 */
function displayReasonText(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (typeof value !== 'object' || value === null) return undefined
  const en = (value as Record<string, unknown>).en
  return typeof en === 'string' && en !== '' ? en : undefined
}

/**
 * Read one progress snapshot out of a request body.
 *
 * The snapshot is produced by this plugin, but the file is on disk and may be
 * edited by hand, so every field is checked before it is trusted. A body
 * without a usable snapshot yields `undefined`: the approval itself is still
 * actionable, and refusing it over a missing sample would be worse.
 *
 * The streaming telemetry — phase, chunk heartbeat, token estimates, and the
 * tool trail — is additive, so a snapshot written by a build before it existed
 * still reads: absent fields take their neutral value (waiting, no chunk yet,
 * zero tokens, empty trail) instead of failing the request.
 * @param value - value from a parsed JSON body.
 * @returns the snapshot, or `undefined` when the value is not one.
 */
export function parseProgress(value: unknown): ProgressSnapshot | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const sessionId = record.session_id
  if (sessionId !== null && typeof sessionId !== 'string') return undefined
  const elapsedSec = record.elapsed_sec
  const lastActivitySecAgo = record.last_activity_sec_ago
  const toolCalls = record.tool_calls
  const windowSec = record.window_sec
  const omittedEntries = record.omitted_entries
  if (!isFiniteNumber(elapsedSec) || !isFiniteNumber(lastActivitySecAgo) || !isFiniteNumber(toolCalls)) return undefined
  if (!isFiniteNumber(windowSec) || !isFiniteNumber(omittedEntries)) return undefined
  const lastTool = record.last_tool
  if (lastTool !== null && typeof lastTool !== 'string') return undefined
  const recentRaw = record.recent
  if (!Array.isArray(recentRaw)) return undefined
  const recent: { readonly at_sec: number; readonly text: string }[] = []
  for (const sample of recentRaw) {
    if (typeof sample !== 'object' || sample === null) return undefined
    const entry = sample as Record<string, unknown>
    if (!isFiniteNumber(entry.at_sec) || typeof entry.text !== 'string') return undefined
    recent.push({ at_sec: entry.at_sec, text: entry.text })
  }
  const pending = parsePendingApproval(record.pending_approval)
  const pendingQuestion = parsePendingQuestion(record.pending_question)
  const contextTokens = optionalNumber(record.context_tokens)
  const contextWindow = optionalNumber(record.context_window)
  const contextRatioValue = optionalNumber(record.context_ratio)
  return {
    session_id: sessionId,
    elapsed_sec: elapsedSec,
    last_activity_sec_ago: lastActivitySecAgo,
    phase: parsePhase(record.phase),
    last_stream_chunk_sec_ago: optionalNumber(record.last_stream_chunk_sec_ago) ?? null,
    tool_calls: toolCalls,
    last_tool: lastTool,
    recent_tools: parseRecentTools(record.recent_tools),
    turn_reasoning_tokens: optionalNumber(record.turn_reasoning_tokens) ?? 0,
    turn_output_tokens: optionalNumber(record.turn_output_tokens) ?? 0,
    window_sec: windowSec,
    omitted_entries: omittedEntries,
    recent,
    ...(pending === undefined ? {} : { pending_approval: pending }),
    ...(pendingQuestion === undefined ? {} : { pending_question: pendingQuestion }),
    ...(contextTokens === undefined ? {} : { context_tokens: contextTokens }),
    ...(contextWindow === undefined ? {} : { context_window: contextWindow }),
    ...(contextRatioValue === undefined ? {} : { context_ratio: contextRatioValue }),
  }
}

/**
 * Read the reported phase, falling back to the start of a request.
 * @param value - value from a parsed progress object.
 * @returns the phase, or `waiting_api` when absent or unrecognized.
 */
function parsePhase(value: unknown): ProgressPhase {
  return PROGRESS_PHASES.find(phase => phase === value) ?? 'waiting_api'
}

/**
 * Read the recent-tool trail, dropping entries this build cannot read.
 *
 * A malformed entry is decoration lost, not a reason to refuse the request that
 * carried the snapshot; the rest of the trail still says what the turn touched.
 * @param value - value from a parsed progress object.
 * @returns the trail, oldest first; empty when absent or not an array.
 */
function parseRecentTools(value: unknown): ProgressSnapshot['recent_tools'] {
  if (!Array.isArray(value)) return []
  const trail: { readonly at_sec: number; readonly name: string; readonly hint?: string }[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const atSec = record.at_sec
    const name = record.name
    if (!isFiniteNumber(atSec) || typeof name !== 'string') continue
    const hint = record.hint
    trail.push({
      at_sec: atSec,
      name,
      ...(typeof hint === 'string' && hint !== '' ? { hint } : {}),
    })
  }
  return trail
}

/**
 * Read an optional number out of a progress block.
 *
 * A missing field and a malformed one read the same way — as absent — because
 * the occupancy is decoration on the snapshot: refusing the whole request over
 * it would block a turn on a cosmetic field.
 * @param value - value from the parsed JSON body.
 * @returns the number, or `undefined` when absent or unusable.
 */
function optionalNumber(value: unknown): number | undefined {
  return isFiniteNumber(value) ? value : undefined
}

/**
 * Read the optional pending-approval summary out of a progress block.
 * @param value - value from a parsed progress object.
 * @returns the summary, or `undefined` when absent or malformed.
 */
function parsePendingApproval(
  value: unknown,
): ProgressSnapshot['pending_approval'] {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const approvalId = record.approval_id
  const toolName = record.tool_name
  const reason = record.reason
  if (typeof approvalId !== 'string' || typeof toolName !== 'string') return undefined
  if (reason !== null && typeof reason !== 'string') return undefined
  return { approval_id: approvalId, tool_name: toolName, reason }
}

/**
 * Read the optional pending-question summary out of a progress block.
 *
 * Like the approval summary this is decoration on the snapshot: a malformed one
 * is omitted rather than used to refuse the request that carried it.
 * @param value - value from a parsed progress object.
 * @returns the summary, or `undefined` when absent or malformed.
 */
function parsePendingQuestion(
  value: unknown,
): ProgressSnapshot['pending_question'] {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const questionId = record.question_id
  const questionCount = record.question_count
  const firstQuestion = record.first_question
  const intent = record.intent
  if (typeof questionId !== 'string' || !isFiniteNumber(questionCount)) return undefined
  if (typeof firstQuestion !== 'string') return undefined
  if (intent !== null && typeof intent !== 'string') return undefined
  return {
    question_id: questionId,
    question_count: questionCount,
    first_question: firstQuestion,
    intent,
  }
}

/**
 * Test a value for a usable finite number.
 * @param value - value to check.
 * @returns whether it is a finite number.
 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
