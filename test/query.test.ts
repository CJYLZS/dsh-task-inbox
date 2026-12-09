/**
 * The query and answer documents. The upstream writes one and parses the other,
 * so both directions of this half of the protocol are pinned here.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { splitFrontmatter } from '../src/protocol.ts'
import { PROGRESS_MAX_LIMIT } from '../src/progress.ts'
import { formatAnswer, parseQuery } from '../src/query.ts'

/**
 * Read the frontmatter of one answer file.
 * @param text - complete answer contents.
 * @returns its fields and body.
 */
function readAnswer(text: string): { fields: ReadonlyMap<string, string>; body: unknown } {
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false, 'answer must carry frontmatter')
  if ('ok' in block) throw new Error(block.error)
  return { fields: block.fields, body: JSON.parse(block.body) }
}

test('a status query needs nothing but its kind', () => {
  const parsed = parseQuery('q1', '---\nkind: "status"\n---\n')
  assert.deepEqual(parsed, {
    ok: true,
    query: { id: 'q1', kind: 'status', target: '', progressLimit: 5, progressWindowSec: 0 },
  })
})

test('a task query carries the task it asks about', () => {
  const parsed = parseQuery('q2', '---\nquery_id: "q2"\nkind: "task"\ntarget: "20261201-152001"\n---\n')
  assert.deepEqual(parsed, {
    ok: true,
    query: { id: 'q2', kind: 'task', target: '20261201-152001', progressLimit: 5, progressWindowSec: 0 },
  })
})

test('a task query may ask for fewer samples and a narrower window', () => {
  const parsed = parseQuery(
    'q10',
    '---\nkind: "task"\ntarget: "a1"\nprogress_limit: 2\nprogress_window_sec: 600\n---\n',
  )
  assert.deepEqual(parsed, {
    ok: true,
    query: { id: 'q10', kind: 'task', target: 'a1', progressLimit: 2, progressWindowSec: 600 },
  })
})

test('asking for more samples than the ceiling is answered with the ceiling', () => {
  const parsed = parseQuery('q11', '---\nkind: "task"\ntarget: "a1"\nprogress_limit: 500\n---\n')
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.query.progressLimit, PROGRESS_MAX_LIMIT)
})

test('a progress limit of zero is refused, because it asks for nothing', () => {
  const parsed = parseQuery('q12', '---\nkind: "task"\ntarget: "a1"\nprogress_limit: 0\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /progress_limit must be a positive whole number/u)
})

test('a progress window that is not a whole number of seconds is refused', () => {
  const parsed = parseQuery('q13', '---\nkind: "task"\ntarget: "a1"\nprogress_window_sec: "-5"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /progress_window_sec must be a whole number/u)
})

test('a running answer carries the progress block', () => {
  const text = formatAnswer({
    queryId: 'q14',
    kind: 'task',
    target: 'a1',
    worstCaseMs: 1150,
    payload: {
      state: 'running',
      result: null,
      body: '',
      progress: {
        session_id: 'session-3f2a91c4',
        elapsed_sec: 320,
        last_activity_sec_ago: 5,
        phase: 'reasoning',
        last_stream_chunk_sec_ago: 2,
        tool_calls: 14,
        last_tool: 'run_command',
        recent_tools: [{ at_sec: 310, name: 'run_command', hint: 'npm test' }],
        turn_reasoning_tokens: 800,
        turn_output_tokens: 210,
        window_sec: 600,
        omitted_entries: 6,
        recent: [{ at_sec: 210, text: 'The retry loop is the suspect.' }],
      },
    },
  })
  const { body } = readAnswer(text)
  assert.deepEqual(body, {
    state: 'running',
    result: null,
    body: '',
    progress: {
      session_id: 'session-3f2a91c4',
      elapsed_sec: 320,
      last_activity_sec_ago: 5,
      phase: 'reasoning',
      last_stream_chunk_sec_ago: 2,
      tool_calls: 14,
      last_tool: 'run_command',
      recent_tools: [{ at_sec: 310, name: 'run_command', hint: 'npm test' }],
      turn_reasoning_tokens: 800,
      turn_output_tokens: 210,
      window_sec: 600,
      omitted_entries: 6,
      recent: [{ at_sec: 210, text: 'The retry loop is the suspect.' }],
    },
  })
})

test('a query body is ignored, so an upstream may leave notes in it', () => {
  const parsed = parseQuery('q3', '---\nkind: "status"\n---\n\nIs anything running?\n')
  assert.equal(parsed.ok, true)
})

test('a missing kind names every answerable kind', () => {
  const parsed = parseQuery('q4', '---\nquery_id: "q4"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) {
    assert.match(parsed.error, /status/u)
    assert.match(parsed.error, /task/u)
    assert.match(parsed.error, /session/u)
  }
})

test('an unknown kind is refused instead of answered as something else', () => {
  const parsed = parseQuery('q5', '---\nkind: "everything"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /must be one of status \| task \| session/u)
})

test('a session query carries the conversation it asks about', () => {
  const parsed = parseQuery('q6', '---\nkind: "session"\ntarget: "session-3f2a91c4"\n---\n')
  assert.deepEqual(parsed, {
    ok: true,
    query: { id: 'q6', kind: 'session', target: 'session-3f2a91c4', progressLimit: 5, progressWindowSec: 0 },
  })
})

test('a session query without a target is refused, because it names no conversation', () => {
  const parsed = parseQuery('q6', '---\nkind: "session"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /target is required for a "session" query/u)
})

test('a session target need not look like a task id: it never names a file', () => {
  const parsed = parseQuery('q6', '---\nkind: "session"\ntarget: "abc.def-123"\n---\n')
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.query.target, 'abc.def-123')
})

test('a session answer reports the live state and only the numbers it has', () => {
  const text = formatAnswer({
    queryId: 'q7',
    kind: 'session',
    target: 'session-abc',
    worstCaseMs: 1150,
    payload: {
      session_id: 'session-abc',
      status: 'idle',
      context_tokens: 4200,
      context_window: 128000,
      context_ratio: 0.033,
    },
  })
  const { fields, body } = readAnswer(text)
  assert.equal(fields.get('kind'), 'session')
  assert.equal(fields.get('target'), 'session-abc')
  assert.deepEqual(body, {
    session_id: 'session-abc',
    status: 'idle',
    context_tokens: 4200,
    context_window: 128000,
    context_ratio: 0.033,
  })
})

test('a cold session answer omits every number it could not read', () => {
  const text = formatAnswer({
    queryId: 'q8',
    kind: 'session',
    target: 'session-cold',
    worstCaseMs: 1150,
    payload: { session_id: 'session-cold', status: 'cold' },
  })
  assert.deepEqual(readAnswer(text).body, { session_id: 'session-cold', status: 'cold' })
})

test('a task query without a target is refused', () => {
  const parsed = parseQuery('q6', '---\nkind: "task"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /target is required/u)
})

test('a target that cannot be a file name is refused', () => {
  const parsed = parseQuery('q7', '---\nkind: "task"\ntarget: "../etc"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /must be a task id/u)
})

test('a query_id that disagrees with the file name is refused', () => {
  const parsed = parseQuery('q8', '---\nquery_id: "other"\nkind: "status"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /does not match file name/u)
})

test('a query without frontmatter blames the query file, not a task', () => {
  const parsed = parseQuery('q9', 'Is anything running?\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /^query file must start/u)
})

test('an answer carries the bound the upstream should give up after', () => {
  const text = formatAnswer({
    queryId: 'q1',
    kind: 'status',
    target: '',
    worstCaseMs: 1150,
    payload: { dir: 'd:/inbox', running: null, queued: [], last: null },
  })
  const { fields, body } = readAnswer(text)
  assert.equal(fields.get('query_id'), 'q1')
  assert.equal(fields.get('kind'), 'status')
  assert.equal(fields.get('target'), '')
  assert.equal(fields.get('ok'), 'true')
  assert.equal(fields.get('worst_case_ms'), '1150')
  assert.equal(fields.get('error'), undefined)
  assert.deepEqual(body, { dir: 'd:/inbox', running: null, queued: [], last: null })
  assert.ok(text.endsWith('\n'))
})

test('a refused query is still answered, with its reason in both places', () => {
  const text = formatAnswer({
    queryId: 'q2',
    kind: '',
    target: '',
    worstCaseMs: 1150,
    error: 'frontmatter kind must be one of status | task, got "everything"',
  })
  const { fields, body } = readAnswer(text)
  assert.equal(fields.get('ok'), 'false')
  assert.equal(fields.get('kind'), '')
  assert.match(fields.get('error') ?? '', /must be one of/u)
  assert.deepEqual(body, { error: fields.get('error') })
})

test('a finished task answer repeats the result fields the file already has', () => {
  const text = formatAnswer({
    queryId: 'q3',
    kind: 'task',
    target: 'a1',
    worstCaseMs: 1150,
    payload: {
      state: 'finished',
      result: { status: 'done', session_id: 'session-abc', cwd: 'd:/code/x', duration_sec: 42, error: null },
      body: 'Fixed it.',
    },
  })
  const { fields, body } = readAnswer(text)
  assert.equal(fields.get('kind'), 'task')
  assert.equal(fields.get('target'), 'a1')
  assert.deepEqual(body, {
    state: 'finished',
    result: { status: 'done', session_id: 'session-abc', cwd: 'd:/code/x', duration_sec: 42, error: null },
    body: 'Fixed it.',
  })
})
