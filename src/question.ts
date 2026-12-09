/**
 * The question vocabulary: the model's own question, the answer on it, and the
 * rules the answer must satisfy.
 *
 * A task can stop mid-turn because the model needs a decision or a missing
 * fact — `ask_user_question`, a plan review, an approval-style intent. The host
 * asks its `user-questions/request` answerers, and without one the call fails
 * with `NO_PROVIDER` (or blocks on a DSH window nobody is watching). This
 * plugin answers only for tasks it is itself running: it turns the batch into a
 * `question_required` event carrying every question, its options, and the
 * running task's progress, and the answer comes back as
 * `POST /v1/questions/:id`.
 *
 * The answer encoding is the host's own (`{ id, selected, custom? }`), because
 * the host validates it before the model sees it. This module is the only place
 * that knows the encoding and the validation rule; `@deepseek-ai/dsh-user-questions`
 * is never imported, not even for a type, because it owns process-level state
 * and a second copy would fail only on first use.
 *
 * @module dsh-task-inbox/question
 */

import { randomBytes } from 'node:crypto'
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

/** The actions a question answer may ask for. */
export const QUESTION_ACTIONS = ['answer', 'cancel', 'delegate'] as const

/** One action a question answer may ask for. */
export type QuestionAction = typeof QUESTION_ACTIONS[number]

/** One pending question batch, as the event stream describes it. */
export interface InboxQuestionRequest {
  /** Question identity an answer must name. */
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

/** One answer to a pending question batch, as the request body describes it. */
export interface InboxQuestionAnswer {
  /** Whether this answers the batch, withdraws it, or hands it to the host. */
  readonly action: QuestionAction
  /** Why the question was withdrawn; empty when the client said nothing. */
  readonly reason?: string
  /** One item per question, in any order; present exactly for `answer`. */
  readonly answers?: readonly AskUserQuestionAnswerItem[]
}

/**
 * Build the id one question batch travels under.
 *
 * The task id prefix lets a client waiting on that task recognize its request
 * without being woken by another task's; the random tail keeps two questions of
 * the same task apart.
 * @param taskId - task whose turn is blocked.
 * @param random - hex tail source; tests may pin it.
 * @returns an id usable as the path segment of an answer.
 */
export function makeQuestionId(taskId: string, random: () => string = () => randomBytes(3).toString('hex')): string {
  return `${taskId}-${random()}`
}

/**
 * Check one batch of answers against the questions it answers.
 *
 * The host promises each question exactly once before the model sees a batch, so
 * this plugin refuses to hand over anything the host would reject. A refusal
 * leaves the pending question in place: the orchestrator can fix the batch and
 * post it again under the same id.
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
