/**
 * The question vocabulary: the batch a client answers, the id it answers under,
 * and the validation every answer must pass before the host sees it.
 *
 * The validation rule is the important half: the host promises each question
 * exactly once, so a batch that names an unknown question, skips one, or answers
 * one twice would be refused by the host anyway. Refusing it here keeps the
 * pending question in place so the caller can correct the batch.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  QUESTION_ACTIONS,
  makeQuestionId,
  validateQuestionAnswers,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionItem,
  type InboxQuestionAnswer,
  type InboxQuestionRequest,
} from '../src/question.ts'
import { isFileId } from '../src/protocol.ts'

/** Two questions, one with an option list and an intent. */
const QUESTIONS: AskUserQuestionItem[] = [
  {
    id: 'scope',
    header: 'Scope',
    question: 'Which scope?',
    detail: 'The plan touches more than one package.',
    options: [
      { label: 'Tool only', description: 'Edit the tool package' },
      { label: 'Everywhere', description: 'Edit both packages' },
    ],
    multiSelect: true,
    intent: { kind: 'plan-review', approve: 'Approve', callId: 'call-7' },
  },
  { id: 'notes', header: 'Notes', question: 'Anything else?' },
]

/** A complete batch of answers. */
const ANSWERS: AskUserQuestionAnswerItem[] = [
  { id: 'scope', selected: ['Tool only'], custom: 'not the docs' },
  { id: 'notes', selected: [] },
]

/** A complete request payload, as the event stream carries it. */
const REQUEST: InboxQuestionRequest = {
  questionId: 'task-1-abcdef',
  taskId: 'task-1',
  sessionId: 'session-abc',
  callId: 'call-7',
  timed: true,
  intent: 'plan-review',
  questions: QUESTIONS,
}

test('the question payload is the JSON an orchestrator answers', () => {
  const roundTrip = JSON.parse(JSON.stringify(REQUEST)) as InboxQuestionRequest
  assert.deepEqual(roundTrip, REQUEST)
})

test('the answer payload names its action and, when answering, the batch', () => {
  const answer: InboxQuestionAnswer = { action: 'answer', answers: ANSWERS }
  assert.deepEqual(QUESTION_ACTIONS, ['answer', 'cancel', 'delegate'])
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), { action: 'answer', answers: ANSWERS })
})

test('a generated question id is derived from the task and stays usable', () => {
  const id = makeQuestionId('task-42')
  assert.match(id, /^task-42-[0-9a-f]{6}$/u)
  assert.equal(isFileId(id), true)
  assert.equal(makeQuestionId('task-42', () => 'abcdef'), 'task-42-abcdef')
})

test('a batch is validated before it reaches the host', () => {
  assert.equal(validateQuestionAnswers(QUESTIONS, ANSWERS), undefined)

  const missing = validateQuestionAnswers(QUESTIONS, [ANSWERS[0]!])
  assert.match(missing ?? '', /"notes" is not answered/u)

  const duplicate = validateQuestionAnswers(QUESTIONS, [ANSWERS[0]!, ANSWERS[0]!])
  assert.match(duplicate ?? '', /answered more than once/u)

  const unknown = validateQuestionAnswers(QUESTIONS, [
    { id: 'scope', selected: [] },
    { id: 'notes', selected: [] },
    { id: 'extra', selected: [] },
  ])
  assert.match(unknown ?? '', /unknown question id "extra"/u)

  const notStrings = validateQuestionAnswers(QUESTIONS, [
    { id: 'scope', selected: [1 as unknown as string] },
    { id: 'notes', selected: [] },
  ])
  assert.match(notStrings ?? '', /selected must be an array of strings/u)

  const badCustom = validateQuestionAnswers(QUESTIONS, [
    { id: 'scope', selected: [], custom: 7 as unknown as string },
    { id: 'notes', selected: [] },
  ])
  assert.match(badCustom ?? '', /custom must be a string/u)
})

test('a repeated question id makes an answer ambiguous and is refused', () => {
  const error = validateQuestionAnswers(
    [{ id: 'same', question: 'One?' }, { id: 'same', question: 'Two?' }],
    [{ id: 'same', selected: [] }],
  )
  assert.match(error ?? '', /more than once/u)
})

test('a pending question with an empty id cannot be answered at all', () => {
  const error = validateQuestionAnswers([{ id: '', question: 'Who?' }], [{ id: '', selected: [] }])
  assert.match(error ?? '', /empty id/u)
})
