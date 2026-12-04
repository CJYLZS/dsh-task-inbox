/**
 * The question channel: the model's own question, the answer on it, and the
 * receipt that says what happened.
 *
 * A task can stop mid-turn because the model needs a decision or a missing
 * fact — `ask_user_question`, a plan review, an approval-style intent. The host
 * asks its `user-questions/request` answerers, and without one the call fails
 * with `NO_PROVIDER` (or blocks on a DSH window nobody is watching). This
 * plugin answers only for tasks it is itself running: it publishes
 * `question-<id>.md` with every question, its options, and the running task's
 * progress, and the answer comes back as `question-answer-<id>.md` with a
 * `question-ack-<id>.md` receipt.
 *
 * The id is `${taskId}-${shortRandomHex}` for the same reason an approval id is:
 * a client waiting on one task can match `question-<taskId>-*` without being
 * woken by another task's question.
 *
 * The answer encoding is the host's own (`{ id, selected, custom? }`), because
 * the host validates it before the model sees it. This module is the only place
 * that knows the file names and the JSON shape; `@deepseek-ai/dsh-user-questions`
 * is never imported, not even for a type, because it owns process-level state
 * and a second copy would fail only on first use.
 *
 * @module dsh-task-inbox/question
 */

import { randomBytes } from 'node:crypto'
import {
  QUESTION_ACK_PREFIX,
  QUESTION_ANSWER_PREFIX,
  QUESTION_PREFIX,
  isFileId,
  isQuestionId,
  nonNegativeInteger,
  quoteScalar,
  splitFrontmatter,
  type ParseFailure,
} from './protocol.ts'
import { parseProgress } from './approval.ts'
import type { ProgressSnapshot } from './progress.ts'

/** One selectable answer offered to the user. */
export interface AskUserQuestionOption {
  /** User-facing label. */
  readonly label: string
  /** Optional extra context rendered by capable UIs. */
  readonly description?: string
}

/**
 * A caller-declared presentation intent.
 *
 * Presentation only: the answer encoding is identical either way, and this
 * module preserves whatever the host sent rather than interpreting it.
 */
export type AskUserQuestionIntent = {
  /** A plan submitted for review; `detail` is the plan markdown. */
  readonly kind: 'plan-review'
  /** Option label that approves the plan; every other option declines it. */
  readonly approve: string
  /** Logged tool invocation whose arguments contain the reviewed plan. */
  readonly callId?: string
} | {
  /** A blocking permission decision with fixed actions and no free-text answer. */
  readonly kind: 'approval'
  /** Option label granting the requested scope. */
  readonly approve: string
  /** Option label refusing the requested access. */
  readonly reject: string
  /** Optional persistent grant offered only when the caller supports it. */
  readonly always?: string
  /** Metadata for human recognition; never an authorization identity. */
  readonly subject?: { readonly name: string; readonly icon?: string }
  /** Localized question and limited-grant label; option labels remain answer values. */
  readonly display?: {
    readonly question: { readonly en: string; readonly [locale: string]: string }
    readonly detail?: { readonly en: string; readonly [locale: string]: string }
    readonly approve?: { readonly en: string; readonly [locale: string]: string }
  }
}

/** One question in a user-question request. */
export interface AskUserQuestionItem {
  /** Stable caller-provided question id, echoed in the answer. */
  readonly id: string
  /** The question to display. */
  readonly question: string
  /** Optional supporting detail rendered with the question. */
  readonly detail?: string
  /** Optional short heading or group label. */
  readonly header?: string
  /** Optional choices the answerer can pick from. */
  readonly options?: readonly AskUserQuestionOption[]
  /** Whether more than one option may be selected; defaults to single-select. */
  readonly multiSelect?: boolean
  /** Optional presentation intent; absent asks for the generic option list. */
  readonly intent?: AskUserQuestionIntent
}

/** Answer to one question. */
export interface AskUserQuestionAnswerItem {
  /** The answered question id. */
  readonly id: string
  /** Selected option labels; may accompany custom text for a multi-select question. */
  readonly selected: readonly string[]
  /** Optional free-text answer. */
  readonly custom?: string
}

/** The shortcut name the dispatch contract uses for one answer item. */
export type QuestionAnswerItem = AskUserQuestionAnswerItem

/** The actions an upstream may write into an answer file. */
export const QUESTION_ACTIONS = ['answer', 'cancel'] as const

/** One action an answer file asks for. */
export type QuestionAction = typeof QUESTION_ACTIONS[number]

/** The outcomes a question acknowledgement reports. */
export const QUESTION_ACK_OUTCOMES = ['answered', 'cancelled', 'expired', 'unknown'] as const

/** What became of one answer. */
export type QuestionAckOutcome = typeof QUESTION_ACK_OUTCOMES[number]

/** One pending question, as the request file describes it. */
export interface InboxQuestionRequest {
  /** Question identity, from the file name and confirmed by `question_id`. */
  readonly questionId: string
  /** Task whose turn is blocked on the answer. */
  readonly taskId: string
  /** Session running that task. */
  readonly sessionId: string
  /** Every question in the batch, exactly as the host asked it. */
  readonly questions: readonly AskUserQuestionItem[]
  /** Exact host tool call, when the host supplied one. */
  readonly callId?: string
  /** Whether the host's own foreground wait is timed and needs a claim. */
  readonly timed?: boolean
  /** Presentation intent of the first question, when it declared one. */
  readonly intent?: string
  /** Progress of the blocked task at the moment it asked. */
  readonly progress?: ProgressSnapshot
}

/** A parsed request or the reason it was rejected. */
export type QuestionRequestParseResult =
  | { readonly ok: true; readonly request: InboxQuestionRequest }
  | ParseFailure

/** One answer read back from an answer file. */
export interface InboxQuestionAnswer {
  /** Question the answer belongs to. */
  readonly questionId: string
  /** Whether this answers the batch or withdraws it. */
  readonly action: QuestionAction
  /** Task the question belonged to, when the client knew it. */
  readonly taskId?: string
  /** Why the question was withdrawn; empty when the client said nothing. */
  readonly reason?: string
  /** One item per question, in any order; present exactly for `answer`. */
  readonly answers?: readonly AskUserQuestionAnswerItem[]
}

/** A parsed answer or the reason it was rejected. */
export type QuestionAnswerParseResult =
  | { readonly ok: true; readonly answer: InboxQuestionAnswer }
  | ParseFailure

/**
 * One acknowledgement written back for an answer.
 *
 * `ok` is the verdict on the answer itself, so a refusal and an outcome are
 * never confused: an answer that cannot be applied is `ok: false` with
 * `outcome: "unknown"`, while a well-formed answer has an outcome even when it
 * cancelled the question.
 */
export interface QuestionAck {
  /** Question this acknowledges. */
  readonly questionId: string
  /** Task the question belonged to; empty when it could not be determined. */
  readonly taskId: string
  /** Whether the answer was understood and applied. */
  readonly ok: boolean
  /** What became of the pending question. */
  readonly outcome: QuestionAckOutcome
  /** Longest an upstream should wait for this acknowledgement, in milliseconds. */
  readonly worstCaseMs: number
  /** Why the answer was refused; present exactly when `ok` is `false`. */
  readonly error?: string
}

/**
 * Build the id one question batch is published under.
 *
 * The task id prefix is what lets a client waiting on that task distinguish its
 * request from any other task's request in the same directory; the random tail
 * keeps two questions of the same task apart.
 * @param taskId - task whose turn is blocked.
 * @param random - hex tail source; tests may pin it.
 * @returns an id usable for all three question files.
 */
export function makeQuestionId(taskId: string, random: () => string = () => randomBytes(3).toString('hex')): string {
  return `${taskId}-${random()}`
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
 * Format one pending question file.
 *
 * The frontmatter carries the identity a shell reader needs, while the body is
 * one JSON object with the whole batch: every question with its options and
 * intent, and the progress snapshot taken when the question was asked. A human
 * can read the top of the file; the orchestrator parses the body.
 * @param request - the pending question.
 * @returns complete file contents, newline-terminated.
 */
export function formatQuestionRequest(request: InboxQuestionRequest): string {
  const firstIntent = request.questions[0]?.intent
  const intent = request.intent ?? (firstIntent === undefined ? undefined : firstIntent.kind)
  const body = {
    question_id: request.questionId,
    task_id: request.taskId,
    session_id: request.sessionId,
    call_id: request.callId ?? null,
    timed: request.timed === true,
    questions: request.questions,
    progress: request.progress ?? null,
  }
  const lines = [
    '---',
    `question_id: ${quoteScalar(request.questionId)}`,
    `task_id: ${quoteScalar(request.taskId)}`,
    `session_id: ${quoteScalar(request.sessionId)}`,
    `question_count: ${String(request.questions.length)}`,
    ...(intent === undefined ? [] : [`intent: ${quoteScalar(intent)}`]),
    ...(request.callId === undefined ? [] : [`call_id: ${quoteScalar(request.callId)}`]),
    ...(request.timed === true ? ['timed: "true"'] : []),
    '---',
    '',
    JSON.stringify(body, null, 2),
    '',
  ]
  return lines.join('\n')
}

/**
 * Parse one pending question file.
 *
 * The id comes from the file name and is confirmed by `question_id` when the
 * producer wrote one. Identity fields are required because every branch that
 * consumes a request names the task it belongs to; the body is required because
 * the questions themselves only live there. Optional fields are treated as
 * optional even when the body carries them as `null`.
 * @param id - question id derived from the file name.
 * @param source - complete request file contents.
 * @returns the request, or the reason the file was refused.
 */
export function parseQuestionRequest(id: string, source: string): QuestionRequestParseResult {
  if (!isQuestionId(id)) return reject(questionIdRefusal(id))
  const block = splitFrontmatter(source, 'question')
  if ('ok' in block) return block

  const declared = block.fields.get('question_id')
  if (declared !== undefined && declared !== '' && declared !== id) {
    return reject(`frontmatter question_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`)
  }

  const taskId = (block.fields.get('task_id') ?? '').trim()
  if (taskId === '') return reject('frontmatter task_id is required: name the task whose turn is blocked')
  if (!isFileId(taskId)) return reject(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`)

  let payload: Record<string, unknown> = {}
  const bodyText = block.body.trim()
  if (bodyText === '') {
    return reject('question body must be a JSON object describing the pending questions')
  }
  let parsedBody: unknown
  try {
    parsedBody = JSON.parse(bodyText)
  } catch {
    return reject('question body must be a JSON object describing the pending questions')
  }
  if (!isRecord(parsedBody)) {
    return reject('question body must be a JSON object describing the pending questions')
  }
  payload = parsedBody

  const questions = parseQuestions(payload.questions)
  if (questions === undefined || questions.length === 0) {
    return reject('question body must carry a non-empty "questions" array')
  }

  const declaredCount = block.fields.get('question_count')
  if (declaredCount !== undefined && declaredCount !== '') {
    const count = nonNegativeInteger(declaredCount)
    if (count === undefined) {
      return reject(`frontmatter question_count must be a whole number, got ${JSON.stringify(declaredCount)}`)
    }
    if (count !== questions.length) {
      return reject(`frontmatter question_count ${String(count)} does not match the ${String(questions.length)}`
        + ' questions in the body')
    }
  }

  const sessionId = stringField(payload.session_id) ?? (block.fields.get('session_id') ?? '').trim()
  const callId = stringField(payload.call_id) ?? block.fields.get('call_id')
  const timedRaw = payload.timed
  let timed: boolean | undefined
  if (typeof timedRaw === 'boolean') timed = timedRaw
  else if (timedRaw !== undefined && timedRaw !== null) {
    return reject('question body field timed must be true or false')
  }
  const frontmatterTimed = (block.fields.get('timed') ?? '').trim()
  if (frontmatterTimed !== '') {
    if (frontmatterTimed !== 'true' && frontmatterTimed !== 'false') {
      return reject(`frontmatter timed must be true or false, got ${JSON.stringify(frontmatterTimed)}`)
    }
    timed ??= frontmatterTimed === 'true'
  }
  const intent = block.fields.get('intent')
  const progress = parseProgress(payload.progress)

  return {
    ok: true,
    request: {
      questionId: id,
      taskId,
      sessionId,
      questions,
      ...(callId === undefined || callId === '' ? {} : { callId }),
      ...(timed === undefined ? {} : { timed }),
      ...(intent === undefined || intent === '' ? {} : { intent }),
      ...(progress === undefined ? {} : { progress }),
    },
  }
}

/**
 * Format one answer file, as the client side of the protocol writes it.
 *
 * The plugin reads this; the client owns writing it. Provided here so both
 * sides of the contract are described by one module and the tests can build an
 * answer without hand-assembling YAML.
 * @param answer - the answer to write.
 * @returns complete file contents, newline-terminated.
 */
export function formatQuestionAnswer(answer: InboxQuestionAnswer): string {
  const lines = [
    '---',
    `question_id: ${quoteScalar(answer.questionId)}`,
    `action: ${quoteScalar(answer.action)}`,
    ...(answer.taskId === undefined ? [] : [`task_id: ${quoteScalar(answer.taskId)}`]),
    ...(answer.reason === undefined ? [] : [`reason: ${quoteScalar(answer.reason)}`]),
    '---',
    '',
  ]
  if (answer.action === 'answer' && answer.answers !== undefined) {
    lines.push(JSON.stringify({ answers: answer.answers }, null, 2), '')
  }
  return lines.join('\n')
}

/**
 * Parse one answer file.
 *
 * `action` is the only field that changes behaviour, and an unrecognized value
 * is refused rather than guessed: a typo must not silently cancel a question the
 * orchestrator meant to answer. An `answer` without a readable batch is refused
 * for the same reason — the host would reject it anyway, and a receipt is more
 * useful than a turn left blocked.
 * @param id - question id derived from the file name.
 * @param source - complete answer file contents.
 * @returns the answer, or the reason the file was refused.
 */
export function parseQuestionAnswer(id: string, source: string): QuestionAnswerParseResult {
  if (!isQuestionId(id)) return reject(questionIdRefusal(id))
  const block = splitFrontmatter(source, 'question answer')
  if ('ok' in block) return block

  const declared = block.fields.get('question_id')
  if (declared !== undefined && declared !== '' && declared !== id) {
    return reject(`frontmatter question_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`)
  }

  const raw = (block.fields.get('action') ?? '').trim()
  const action = QUESTION_ACTIONS.find(candidate => candidate === raw)
  if (action === undefined) {
    return reject(`frontmatter action must be one of ${QUESTION_ACTIONS.join(' | ')}, got ${JSON.stringify(raw)}`)
  }

  const taskId = (block.fields.get('task_id') ?? '').trim()
  if (taskId !== '' && !isFileId(taskId)) {
    return reject(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`)
  }
  const reason = (block.fields.get('reason') ?? '').trim()

  if (action === 'cancel') {
    return {
      ok: true,
      answer: {
        questionId: id,
        action,
        ...(taskId === '' ? {} : { taskId }),
        ...(reason === '' ? {} : { reason }),
      },
    }
  }

  const bodyText = block.body.trim()
  if (bodyText === '') {
    return reject('an "answer" file must carry a JSON body with an "answers" array')
  }
  let payload: unknown
  try {
    payload = JSON.parse(bodyText)
  } catch {
    return reject('an "answer" file must carry a JSON body with an "answers" array')
  }
  if (!isRecord(payload) || !Array.isArray(payload.answers)) {
    return reject('an "answer" file body must be a JSON object with an "answers" array')
  }
  const answers: AskUserQuestionAnswerItem[] = []
  for (const rawItem of payload.answers) {
    const item = parseAnswerItem(rawItem)
    if (item === undefined) {
      return reject('every answer item must be an object with a string "id", a "selected" array of strings,'
        + ' and an optional string "custom"')
    }
    answers.push(item)
  }

  return {
    ok: true,
    answer: {
      questionId: id,
      action,
      ...(taskId === '' ? {} : { taskId }),
      ...(reason === '' ? {} : { reason }),
      answers,
    },
  }
}

/**
 * Check one batch of answers against the questions it answers.
 *
 * The host promises each question exactly once before the model sees a batch, so
 * this plugin refuses to hand over anything the host would reject. A refusal
 * leaves the pending question in place: the orchestrator can fix the batch and
 * resubmit the same file name.
 * @param questions - questions the pending request asked.
 * @param answers - answers the client wrote.
 * @returns a refusal message, or `undefined` when the batch is usable.
 */
export function validateQuestionAnswers(
  questions: readonly AskUserQuestionItem[],
  answers: readonly AskUserQuestionAnswerItem[],
): string | undefined {
  const expected = new Set<string>()
  for (const question of questions) {
    if (question.id === '') return 'a pending question carries an empty id, so no answer can name it'
    if (expected.has(question.id)) {
      return `the pending request asks question ${JSON.stringify(question.id)} more than once,`
        + ' so one answer cannot identify which it answers'
    }
    expected.add(question.id)
  }

  const seen = new Set<string>()
  for (const [index, answer] of answers.entries()) {
    if (typeof answer.id !== 'string' || answer.id === '') {
      return `answers[${String(index)}] must carry a non-empty string "id"`
    }
    if (!Array.isArray(answer.selected) || answer.selected.some(label => typeof label !== 'string')) {
      return `answers[${String(index)}].selected must be an array of strings`
    }
    if (answer.custom !== undefined && typeof answer.custom !== 'string') {
      return `answers[${String(index)}].custom must be a string when present`
    }
    if (!expected.has(answer.id)) {
      return `answers[${String(index)}] names unknown question id ${JSON.stringify(answer.id)};`
        + ` this request asks ${[...expected].map(value => JSON.stringify(value)).join(', ')}`
    }
    if (seen.has(answer.id)) {
      return `question ${JSON.stringify(answer.id)} is answered more than once`
    }
    seen.add(answer.id)
  }

  for (const id of expected) {
    if (!seen.has(id)) return `question ${JSON.stringify(id)} is not answered; every question needs exactly one item`
  }
  return undefined
}

/**
 * Format one question acknowledgement.
 * @param ack - the acknowledgement to write.
 * @returns complete file contents, newline-terminated.
 */
export function formatQuestionAck(ack: QuestionAck): string {
  return [
    '---',
    `question_id: ${quoteScalar(ack.questionId)}`,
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
 * Explain why a question id is unusable.
 * @param id - the refused id.
 * @returns the refusal message.
 */
function questionIdRefusal(id: string): string {
  if (!isFileId(id)) return `question file name does not encode a usable question id: ${JSON.stringify(id)}`
  return `question id must not start with ${QUESTION_ANSWER_PREFIX.slice(QUESTION_PREFIX.length)}`
    + ` or ${QUESTION_ACK_PREFIX.slice(QUESTION_PREFIX.length)}, because those names belong to an answer or`
    + ' an acknowledgement'
}

/**
 * Read the optional questions array out of a request body.
 *
 * Every field is checked because the file is on disk and may be edited by hand;
 * a malformed optional field is dropped rather than used to refuse the whole
 * request, since the question id is what an answer ultimately needs.
 * @param value - value from a parsed JSON body.
 * @returns the questions, or `undefined` when the array itself is unusable.
 */
function parseQuestions(value: unknown): AskUserQuestionItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const questions: AskUserQuestionItem[] = []
  for (const raw of value) {
    const question = parseQuestionItem(raw)
    if (question === undefined) return undefined
    questions.push(question)
  }
  return questions
}

/**
 * Read one question item out of a request body.
 * @param value - value from a parsed JSON body.
 * @returns the question, or `undefined` when it is not one.
 */
function parseQuestionItem(value: unknown): AskUserQuestionItem | undefined {
  if (!isRecord(value)) return undefined
  const id = value.id
  const question = value.question
  if (typeof id !== 'string' || id === '' || typeof question !== 'string') return undefined
  const detail = stringField(value.detail)
  const header = stringField(value.header)
  const multiSelect = typeof value.multiSelect === 'boolean' ? value.multiSelect : undefined
  const options = parseOptions(value.options)
  const intent = parseIntent(value.intent)
  return {
    id,
    question,
    ...(detail === undefined || detail === '' ? {} : { detail }),
    ...(header === undefined || header === '' ? {} : { header }),
    ...(options === undefined ? {} : { options }),
    ...(multiSelect === undefined ? {} : { multiSelect }),
    ...(intent === undefined ? {} : { intent }),
  }
}

/**
 * Read the optional option list out of one question.
 * @param value - value from a parsed JSON body.
 * @returns the options, or `undefined` when absent or malformed.
 */
function parseOptions(value: unknown): AskUserQuestionOption[] | undefined {
  if (!Array.isArray(value)) return undefined
  const options: AskUserQuestionOption[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.label !== 'string') return undefined
    const description = stringField(raw.description)
    options.push({
      label: raw.label,
      ...(description === undefined || description === '' ? {} : { description }),
    })
  }
  return options
}

/**
 * Read the optional presentation intent out of one question.
 *
 * The object is preserved as the host sent it rather than normalized: the
 * intent is presentation metadata, and a UI that knows more tags than this build
 * does should still receive them intact.
 * @param value - value from a parsed JSON body.
 * @returns the intent, or `undefined` when absent or not an object with a kind.
 */
function parseIntent(value: unknown): AskUserQuestionIntent | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string' || value.kind === '') return undefined
  return value as unknown as AskUserQuestionIntent
}

/**
 * Read one answer item out of an answer body.
 * @param value - value from a parsed JSON body.
 * @returns the item, or `undefined` when it is not one.
 */
function parseAnswerItem(value: unknown): AskUserQuestionAnswerItem | undefined {
  if (!isRecord(value)) return undefined
  const id = value.id
  const selected = value.selected
  if (typeof id !== 'string' || id === '' || !Array.isArray(selected)) return undefined
  if (selected.some(label => typeof label !== 'string')) return undefined
  const custom = value.custom
  if (custom !== undefined && typeof custom !== 'string') return undefined
  return {
    id,
    selected: [...selected] as string[],
    ...(custom === undefined ? {} : { custom }),
  }
}

/**
 * Test a value for a plain JSON object.
 * @param value - value to check.
 * @returns whether it is an object that is neither null nor an array.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read an optional string field without trusting its runtime type.
 * @param value - value from a parsed JSON body.
 * @returns the string, or `undefined` when it is absent or not a string.
 */
function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
