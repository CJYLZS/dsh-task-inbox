/**
 * The approval documents: what a request must contain for a client to decide,
 * and what the worker accepts back as a decision.
 *
 * The request file is the orchestrator's whole view of a blocked task, so the
 * embedded progress snapshot and tool arguments are part of the contract rather
 * than decoration.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatApprovalAck,
  formatApprovalDecision,
  formatApprovalRequest,
  makeApprovalId,
  parseApprovalDecision,
  parseApprovalRequest,
  type InboxApprovalRequest,
} from '../src/approval.ts'
import { isApprovalId } from '../src/protocol.ts'
import type { ProgressSnapshot } from '../src/progress.ts'

/** A complete progress snapshot, as a blocked turn reports it. */
const PROGRESS: ProgressSnapshot = {
  session_id: 'session-abc',
  elapsed_sec: 12,
  last_activity_sec_ago: 3,
  phase: 'responding',
  last_stream_chunk_sec_ago: 1,
  tool_calls: 4,
  last_tool: 'run_command',
  recent_tools: [
    { at_sec: 6, name: 'read', hint: 'retry.ts' },
    { at_sec: 9, name: 'run_command', hint: 'npm test' },
  ],
  turn_reasoning_tokens: 120,
  turn_output_tokens: 48,
  window_sec: 0,
  omitted_entries: 0,
  recent: [{ at_sec: 9, text: 'Writing the migration first.' }],
}

/** A complete request. */
const REQUEST: InboxApprovalRequest = {
  approvalId: 'task-1-abcdef',
  taskId: 'task-1',
  sessionId: 'session-abc',
  toolName: 'run_command',
  callId: 'call-7',
  reason: 'run_command wants to write outside the workspace',
  displayReason: 'Write outside the workspace',
  toolArguments: '{"command":"rm -rf build"}',
  progress: PROGRESS,
}

test('a complete approval file reads back with its progress and arguments', () => {
  const source = formatApprovalRequest(REQUEST)
  assert.match(source, /^---\n/u)
  assert.match(source, /approval_id: "task-1-abcdef"/u)
  assert.match(source, /task_id: "task-1"/u)
  assert.match(source, /session_id: "session-abc"/u)
  assert.match(source, /tool_name: "run_command"/u)
  assert.match(source, /call_id: "call-7"/u)
  assert.match(source, /reason: "run_command wants to write outside the workspace"/u)

  const parsed = parseApprovalRequest('task-1-abcdef', source)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.request, REQUEST)
})

test('the body is one JSON object carrying every field a client branches on', () => {
  const source = formatApprovalRequest(REQUEST)
  const body = source.slice(source.indexOf('\n---\n', 4) + 5).trim()
  const payload = JSON.parse(body) as Record<string, unknown>
  assert.equal(payload.approval_id, 'task-1-abcdef')
  assert.equal(payload.task_id, 'task-1')
  assert.equal(payload.display_reason, 'Write outside the workspace')
  assert.equal(payload.tool_arguments, '{"command":"rm -rf build"}')
  assert.deepEqual(payload.progress, PROGRESS)
})

test('optional fields are omitted instead of written as empty values', () => {
  const source = formatApprovalRequest({
    approvalId: 'task-2-abcdef',
    taskId: 'task-2',
    sessionId: 's',
    toolName: 'read_file',
    progress: PROGRESS,
  })
  assert.equal(source.includes('call_id:'), false)
  assert.equal(source.includes('reason:'), false)
  const parsed = parseApprovalRequest('task-2-abcdef', source)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.request.callId, undefined)
  assert.equal(parsed.request.reason, undefined)
  assert.deepEqual(parsed.request.progress, PROGRESS)
})

test('an approval id with a reserved prefix is refused by both parsers', () => {
  for (const id of ['decision-x', 'ack-x']) {
    assert.equal(isApprovalId(id), false)
    const request = parseApprovalRequest(id, formatApprovalRequest({ ...REQUEST, approvalId: id }))
    assert.equal(request.ok, false)
    if (!request.ok) assert.match(request.error, /must not start with/u)

    const decision = parseApprovalDecision(id, formatApprovalDecision({ approvalId: id, decision: 'allow', reason: '' }))
    assert.equal(decision.ok, false)
  }
})

test('a request with a mismatched id or a bad task id is refused', () => {
  const source = formatApprovalRequest(REQUEST)
  const mismatched = parseApprovalRequest('task-9-abcdef', source)
  assert.equal(mismatched.ok, false)
  if (!mismatched.ok) assert.match(mismatched.error, /does not match file name id/u)

  const badTask = parseApprovalRequest(
    'task-1-abcdef',
    source.replace('task_id: "task-1"', 'task_id: "not a task id"'),
  )
  assert.equal(badTask.ok, false)
  if (!badTask.ok) assert.match(badTask.error, /must be a task id/u)
})

test('a request body that is not JSON is refused', () => {
  const parsed = parseApprovalRequest('task-1-abcdef', '---\ntask_id: "task-1"\ntool_name: "read"\n---\n\nnot json\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /JSON object/u)
})

test('a request without a progress snapshot is still actionable', () => {
  const source = '---\ntask_id: "task-1"\ntool_name: "read"\n---\n\n{}\n'
  const parsed = parseApprovalRequest('task-1', source)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.request.progress, undefined)
  assert.equal(parsed.request.approvalId, 'task-1')
})

test('a decision reads back, and an unknown decision is refused rather than guessed', () => {
  const allow = parseApprovalDecision(
    'task-1-abcdef',
    formatApprovalDecision({ approvalId: 'task-1-abcdef', decision: 'allow', taskId: 'task-1', reason: 'in scope' }),
  )
  assert.equal(allow.ok, true)
  if (!allow.ok) return
  assert.equal(allow.decision.decision, 'allow')
  assert.equal(allow.decision.taskId, 'task-1')
  assert.equal(allow.decision.reason, 'in scope')

  const rejected = parseApprovalDecision('task-1-abcdef', '---\ndecision: "reject"\n---\n')
  assert.equal(rejected.ok, true)
  if (rejected.ok) assert.equal(rejected.decision.reason, '')

  const refusal = parseApprovalDecision('task-1-abcdef', '---\ndecision: "maybe"\n---\n')
  assert.equal(refusal.ok, false)
  if (!refusal.ok) assert.match(refusal.error, /must be one of allow \| reject/u)
})

test('an acknowledgement names the task and the outcome', () => {
  const source = formatApprovalAck({
    approvalId: 'task-1-abcdef',
    taskId: 'task-1',
    ok: true,
    outcome: 'allowed',
    worstCaseMs: 1150,
  })
  assert.match(source, /approval_id: "task-1-abcdef"/u)
  assert.match(source, /task_id: "task-1"/u)
  assert.match(source, /ok: "true"/u)
  assert.match(source, /outcome: "allowed"/u)
  assert.match(source, /worst_case_ms: 1150/u)
  assert.equal(source.endsWith('\n'), true)

  const failed = formatApprovalAck({
    approvalId: 'task-1-abcdef',
    taskId: '',
    ok: false,
    outcome: 'unknown',
    worstCaseMs: 1150,
    error: 'never published',
  })
  assert.match(failed, /ok: "false"/u)
  assert.match(failed, /error: "never published"/u)
})

test('a generated approval id is derived from the task and stays usable', () => {
  const id = makeApprovalId('task-42')
  assert.match(id, /^task-42-[0-9a-f]{6}$/u)
  assert.equal(isApprovalId(id), true)
  assert.equal(isApprovalId(makeApprovalId('task-42', () => 'abcdef')), true)
})
