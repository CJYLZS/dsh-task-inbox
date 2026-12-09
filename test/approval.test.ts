/**
 * The approval vocabulary: the event payload a client decides on and the id it
 * answers under.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeApprovalId, type InboxApprovalRequest } from '../src/approval.ts'
import { isFileId } from '../src/protocol.ts'
import type { ProgressSnapshot } from '../src/progress.ts'

/** A request payload, as the event stream carries it. */
const REQUEST: InboxApprovalRequest = {
  approvalId: 'task-1-abcdef',
  taskId: 'task-1',
  sessionId: 'session-abc',
  toolName: 'run_command',
  callId: 'call-7',
  reason: 'run_command wants to write outside the workspace',
  displayReason: 'Write outside the workspace',
  toolArguments: '{"command":"rm -rf build"}',
  progress: {
    session_id: 'session-abc',
    elapsed_sec: 1,
    last_activity_sec_ago: 0,
    phase: 'waiting_api',
    last_stream_chunk_sec_ago: null,
    tool_calls: 0,
    last_tool: null,
    recent_tools: [],
    turn_reasoning_tokens: 0,
    turn_output_tokens: 0,
    window_sec: 0,
    omitted_entries: 0,
    recent: [],
  } satisfies ProgressSnapshot,
}

test('the approval payload is the JSON an orchestrator decides on', () => {
  const roundTrip = JSON.parse(JSON.stringify(REQUEST)) as InboxApprovalRequest
  assert.deepEqual(roundTrip, REQUEST)
})

test('a generated approval id is derived from the task and stays usable', () => {
  const id = makeApprovalId('task-42')
  assert.match(id, /^task-42-[0-9a-f]{6}$/u)
  assert.equal(isFileId(id), true)
  assert.equal(makeApprovalId('task-42', () => 'abcdef'), 'task-42-abcdef')
})
