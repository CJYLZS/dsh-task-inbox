/**
 * The query and answer documents. The upstream writes one and parses the other,
 * so both directions of this half of the protocol are pinned here.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { splitFrontmatter } from '../src/protocol.ts'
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
  assert.deepEqual(parsed, { ok: true, query: { id: 'q1', kind: 'status', target: '' } })
})

test('a task query carries the task it asks about', () => {
  const parsed = parseQuery('q2', '---\nquery_id: "q2"\nkind: "task"\ntarget: "20261201-152001"\n---\n')
  assert.deepEqual(parsed, {
    ok: true,
    query: { id: 'q2', kind: 'task', target: '20261201-152001' },
  })
})

test('a query body is ignored, so an upstream may leave notes in it', () => {
  const parsed = parseQuery('q3', '---\nkind: "status"\n---\n\nIs anything running?\n')
  assert.equal(parsed.ok, true)
})

test('a missing kind names both answerable kinds', () => {
  const parsed = parseQuery('q4', '---\nquery_id: "q4"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) {
    assert.match(parsed.error, /status/u)
    assert.match(parsed.error, /task/u)
  }
})

test('an unknown kind is refused instead of answered as something else', () => {
  const parsed = parseQuery('q5', '---\nkind: "everything"\n---\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /must be one of status \| task/u)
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
