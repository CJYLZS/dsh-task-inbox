/**
 * The question documents: what a request must contain for a client to answer,
 * and what the worker accepts back as an answer.
 *
 * The request file is the orchestrator's whole view of a blocked turn, so the
 * embedded questions, their options and intent, and the progress snapshot are
 * part of the contract rather than decoration.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseProgress } from '../src/approval.ts'
import { isQuestionId } from '../src/protocol.ts'
import type { ProgressSnapshot } from '../src/progress.ts'
import {
  formatQuestionAck,
  formatQuestionAnswer,
  formatQuestionRequest,
  makeQuestionId,
  parseQuestionAnswer,
  parseQuestionRequest,
  validateQuestionAnswers,
  type AskUserQuestionAnswerItem,
  type InboxQuestionRequest,
} from '../src/question.ts'

/** A complete progress snapshot, as a blocked turn reports it. */
const PROGRESS: ProgressSnapshot = {
  session_id: 'session-abc',
  elapsed_sec: 12,
  last_activity_sec_ago: 3,
  phase: 'tool_running',
  last_stream_chunk_sec_ago: null,
  tool_calls: 4,
  last_tool: 'ask_user_question',
  recent_tools: [{ at_sec: 9, name: 'ask_user_question', hint: 'scope' }],
  turn_reasoning_tokens: 0,
  turn_output_tokens: 32,
  window_sec: 0,
  omitted_entries: 0,
  recent: [{ at_sec: 9, text: 'I need to know which scope to use.' }],
  pending_question: {
    question_id: 'task-1-abcdef',
    question_count: 1,
    first_question: 'Which scope?',
    intent: 'plan-review',
  },
}

const SWITCH: AskUserQuestionAnswerItem[] = [
  { id: 'scope', selected: ['Tool only'], custom: 'not the docs' },
  { id: 'notes', selected: [] },
]

/** A complete request with two questions, an option list, and an intent. */
const REQUEST: InboxQuestionRequest = {
  questionId: 'task-1-abcdef',
  taskId: 'task-1',
  sessionId: 'session-abc',
  callId: 'call-7',
  timed: true,
  intent: 'plan-review',
  questions: [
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
    {
      id: 'notes',
      header: 'Notes',
      question: 'Anything else?',
    },
  ],
  progress: PROGRESS,
}

test('a complete question file reads back with its questions and progress', () => {
  const source = formatQuestionRequest(REQUEST)
  assert.match(source, /^---\n/u)
  assert.match(source, /question_id: "task-1-abcdef"/u)
  assert.match(source, /task_id: "task-1"/u)
  assert.match(source, /session_id: "session-abc"/u)
  assert.match(source, /question_count: 2/u)
  assert.match(source, /intent: "plan-review"/u)
  assert.match(source, /call_id: "call-7"/u)
  assert.match(source, /timed: "true"/u)

  const parsed = parseQuestionRequest('task-1-abcdef', source)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.request, REQUEST)
})

test('the body is one JSON object carrying the full question batch', () => {
  const source = formatQuestionRequest(REQUEST)
  const body = source.slice(source.indexOf('\n---\n', 4) + 5).trim()
  const payload = JSON.parse(body) as Record<string, unknown>
  assert.equal(payload.question_id, 'task-1-abcdef')
  assert.equal(payload.task_id, 'task-1')
  assert.equal(payload.call_id, 'call-7')
  assert.equal(payload.timed, true)
  assert.deepEqual(payload.questions, REQUEST.questions)
  assert.deepEqual(payload.progress, PROGRESS)
})

test('optional fields are omitted instead of written as empty values', () => {
  const source = formatQuestionRequest({
    questionId: 'task-2-abcdef',
    taskId: 'task-2',
    sessionId: 's',
    questions: [{ id: 'q1', question: 'Proceed?' }],
    progress: PROGRESS,
  })
  assert.equal(source.includes('call_id:'), false)
  assert.equal(source.includes('timed:'), false)
  assert.equal(source.includes('\nintent:'), false)
  const parsed = parseQuestionRequest('task-2-abcdef', source)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.request.callId, undefined)
  // The body always carries the boolean, so `false` is its absence; only the
  // frontmatter marker is omitted.
  assert.equal(parsed.request.timed, false)
  assert.equal(parsed.request.intent, undefined)
})

test('a question id with a reserved prefix is refused by both parsers', () => {
  for (const id of ['answer-x', 'ack-x']) {
    assert.equal(isQuestionId(id), false)
    const request = parseQuestionRequest(id, formatQuestionRequest({ ...REQUEST, questionId: id }))
    assert.equal(request.ok, false)
    if (!request.ok) assert.match(request.error, /must not start with/u)

    const answer = parseQuestionAnswer(id, formatQuestionAnswer({
      questionId: id,
      action: 'cancel',
      reason: 'gone',
    }))
    assert.equal(answer.ok, false)
  }
})

test('a request with a mismatched id or a bad task id is refused', () => {
  const source = formatQuestionRequest(REQUEST)
  const mismatched = parseQuestionRequest('task-9-abcdef', source)
  assert.equal(mismatched.ok, false)
  if (!mismatched.ok) assert.match(mismatched.error, /does not match file name id/u)

  const badTask = parseQuestionRequest(
    'task-1-abcdef',
    source.replace('task_id: "task-1"', 'task_id: "not a task id"'),
  )
  assert.equal(badTask.ok, false)
  if (!badTask.ok) assert.match(badTask.error, /must be a task id/u)
})

test('a request body that is missing or not JSON is refused', () => {
  const noBody = parseQuestionRequest('task-1-abcdef', '---\ntask_id: "task-1"\n---\n')
  assert.equal(noBody.ok, false)
  if (!noBody.ok) assert.match(noBody.error, /JSON object/u)

  const prose = parseQuestionRequest(
    'task-1-abcdef',
    '---\ntask_id: "task-1"\nquestion_count: 1\n---\n\nnot json\n',
  )
  assert.equal(prose.ok, false)
  if (!prose.ok) assert.match(prose.error, /JSON object/u)
})

test('a question count that disagrees with the body is refused', () => {
  const source = formatQuestionRequest(REQUEST).replace('question_count: 2', 'question_count: 3')
  const parsed = parseQuestionRequest('task-1-abcdef', source)
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /does not match the 2 questions/u)
})

test('an answer batch reads back, and a cancel needs no body', () => {
  const answered = parseQuestionAnswer(
    'task-1-abcdef',
    formatQuestionAnswer({ questionId: 'task-1-abcdef', action: 'answer', taskId: 'task-1', answers: SWITCH }),
  )
  assert.equal(answered.ok, true)
  if (!answered.ok) return
  assert.deepEqual(answered.answer.answers, SWITCH)
  assert.equal(answered.answer.taskId, 'task-1')

  const cancelled = parseQuestionAnswer(
    'task-1-abcdef',
    formatQuestionAnswer({ questionId: 'task-1-abcdef', action: 'cancel', reason: 'no longer needed' }),
  )
  assert.equal(cancelled.ok, true)
  if (!cancelled.ok) return
  assert.equal(cancelled.answer.action, 'cancel')
  assert.equal(cancelled.answer.reason, 'no longer needed')
  assert.equal(cancelled.answer.answers, undefined)
})

test('an unknown action and a malformed answer item are refused rather than guessed', () => {
  const action = parseQuestionAnswer('task-1-abcdef', '---\naction: "maybe"\n---\n')
  assert.equal(action.ok, false)
  if (!action.ok) assert.match(action.error, /must be one of answer \| cancel/u)

  const noBody = parseQuestionAnswer('task-1-abcdef', '---\naction: "answer"\n---\n')
  assert.equal(noBody.ok, false)
  if (!noBody.ok) assert.match(noBody.error, /"answers" array/u)

  const badSelected = parseQuestionAnswer(
    'task-1-abcdef',
    '---\naction: "answer"\n---\n\n{"answers":[{"id":"scope","selected":"Tool only"}]}\n',
  )
  assert.equal(badSelected.ok, false)
  if (!badSelected.ok) assert.match(badSelected.error, /"selected" array of strings/u)
})

test('a batch is validated before it reaches the host', () => {
  const questions = REQUEST.questions
  assert.equal(validateQuestionAnswers(questions, SWITCH), undefined)

  const missing = validateQuestionAnswers(questions, [SWITCH[0]!])
  assert.match(missing ?? '', /"notes" is not answered/u)

  const duplicate = validateQuestionAnswers(questions, [SWITCH[0]!, SWITCH[0]!])
  assert.match(duplicate ?? '', /answered more than once/u)

  const unknown = validateQuestionAnswers(questions, [
    { id: 'scope', selected: [] },
    { id: 'notes', selected: [] },
    { id: 'extra', selected: [] },
  ])
  assert.match(unknown ?? '', /unknown question id "extra"/u)

  const notStrings = validateQuestionAnswers(questions, [
    { id: 'scope', selected: [1 as unknown as string] },
    { id: 'notes', selected: [] },
  ])
  assert.match(notStrings ?? '', /selected must be an array of strings/u)

  const badCustom = validateQuestionAnswers(questions, [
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

test('an acknowledgement names the task and the outcome', () => {
  const source = formatQuestionAck({
    questionId: 'task-1-abcdef',
    taskId: 'task-1',
    ok: true,
    outcome: 'answered',
    worstCaseMs: 1150,
  })
  assert.match(source, /question_id: "task-1-abcdef"/u)
  assert.match(source, /task_id: "task-1"/u)
  assert.match(source, /ok: "true"/u)
  assert.match(source, /outcome: "answered"/u)
  assert.match(source, /worst_case_ms: 1150/u)
  assert.equal(source.endsWith('\n'), true)

  const failed = formatQuestionAck({
    questionId: 'task-1-abcdef',
    taskId: 'task-1',
    ok: false,
    outcome: 'unknown',
    worstCaseMs: 1150,
    error: 'question "notes" is not answered',
  })
  assert.match(failed, /ok: "false"/u)
  assert.match(failed, /error: "question \\"notes\\" is not answered"/u)
})

test('a generated question id is derived from the task and stays usable', () => {
  const id = makeQuestionId('task-42')
  assert.match(id, /^task-42-[0-9a-f]{6}$/u)
  assert.equal(isQuestionId(id), true)
  assert.equal(isQuestionId(makeQuestionId('task-42', () => 'abcdef')), true)
})

test('the embedded progress snapshot keeps its pending question', () => {
  const parsed = parseProgress(PROGRESS)
  assert.deepEqual(parsed?.pending_question, PROGRESS.pending_question)
})
