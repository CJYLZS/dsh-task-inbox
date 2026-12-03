/**
 * The file contract the upstream agent also reads. These tests hold the parts a
 * producer depends on: which tasks are accepted, what a rejection says, and what
 * a published result looks like when read back.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  answerFileName,
  formatResult,
  isFileId,
  parseResult,
  parseTask,
  queryFileName,
  resultFileName,
  splitFrontmatter,
  taskFileName,
  temporaryFileName,
  truncateResult,
} from '../src/protocol.ts'

/** A complete, valid task file. */
const VALID = [
  '---',
  'task_id: "20261201-152001"',
  'cwd: "d:/code/my-project"',
  'session_id: ""',
  'mode: "edit"',
  '---',
  '',
  'Fix the refresh race in src/auth and run the tests.',
  '',
].join('\n')

test('a complete task file yields the work order it describes', () => {
  const parsed = parseTask('20261201-152001', VALID)
  assert.deepEqual(parsed, {
    ok: true,
    task: {
      id: '20261201-152001',
      cwd: 'd:/code/my-project',
      sessionId: '',
      mode: 'edit',
      compact: false,
      body: 'Fix the refresh race in src/auth and run the tests.',
    },
  })
})

test('compact defaults to false, so a producer that predates it behaves as before', () => {
  const parsed = parseTask('20261201-152001', VALID)
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.task.compact, false)
})

test('compact: true is carried through with the session it names', () => {
  const source = VALID.replace('session_id: ""', 'session_id: "session-abc"').replace('mode: "edit"', 'mode: "edit"\ncompact: true')
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.task.compact, true)
    assert.equal(parsed.task.sessionId, 'session-abc')
  }
})

test('an unreadable compact value is refused instead of read as false', () => {
  const source = VALID.replace('mode: "edit"', 'mode: "edit"\ncompact: yes')
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /compact must be true or false/u)
})

test('mode defaults to read-only, because forgetting it must not permit edits', () => {
  const source = VALID.replace('mode: "edit"\n', '')
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.task.mode, 'read-only')
})

test('a legacy timeout_sec is an unknown key: ignored, never parsed, never refused', () => {
  // Older upstreams still send this field. The plugin stopped honouring it —
  // a task runs until its turn ends or a cancel arrives — but it must not turn
  // a perfectly dispatchable task into a parse failure.
  for (const line of ['timeout_sec: 42', 'timeout_sec: 0', 'timeout_sec: not-a-number']) {
    const source = VALID.replace('mode: "edit"', `mode: "edit"\n${line}`)
    const parsed = parseTask('20261201-152001', source)
    assert.equal(parsed.ok, true, line)
    if (parsed.ok) assert.equal('timeoutSec' in parsed.task, false, line)
  }
})

test('a named session is carried through verbatim', () => {
  const source = VALID.replace('session_id: ""', 'session_id: "session-abc123"')
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.task.sessionId, 'session-abc123')
})

test('single-quoted scalars are read like double-quoted ones', () => {
  const source = VALID.replace('cwd: "d:/code/my-project"', "cwd: 'd:/code/my-project'")
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.task.cwd, 'd:/code/my-project')
})

test('unknown keys are ignored so a newer upstream can add metadata', () => {
  const source = VALID.replace('---\n\nFix', 'priority: "high"\n---\n\nFix')
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, true)
})

test('a CRLF file parses the same way', () => {
  const parsed = parseTask('20261201-152001', VALID.replace(/\n/gu, '\r\n'))
  assert.equal(parsed.ok, true)
})

test('a relative cwd is refused with the reason', () => {
  const source = VALID.replace('cwd: "d:/code/my-project"', 'cwd: "code/my-project"')
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /must be absolute/u)
})

test('a task_id that disagrees with the file name is refused', () => {
  const parsed = parseTask('other-id', VALID)
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /does not match file name/u)
})

test('a missing frontmatter block is refused rather than guessed at', () => {
  const parsed = parseTask('20261201-152001', 'Just do the thing.\n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /frontmatter/u)
})

test('a frontmatter line without a colon is refused', () => {
  const source = VALID.replace('mode: "edit"', 'edit the files')
  const parsed = parseTask('20261201-152001', source)
  assert.equal(parsed.ok, false)
})

test('an empty body is refused', () => {
  const parsed = parseTask('20261201-152001', '---\ncwd: "d:/code/x"\n---\n\n   \n')
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.error, /body is empty/u)
})

test('mode accepts every behaviour the protocol names', () => {
  for (const [mode, expected] of [
    ['read-only', 'read-only'],
    ['edit', 'edit'],
    ['full-access', 'full-access'],
  ] as const) {
    const parsed = parseTask('20261201-152001', VALID.replace('mode: "edit"', `mode: "${mode}"`))
    assert.equal(parsed.ok, true, mode)
    if (parsed.ok) assert.equal(parsed.task.mode, expected)
  }
})

test('an unknown mode names all accepted values', () => {
  const parsed = parseTask('20261201-152001', VALID.replace('mode: "edit"', 'mode: "careful"'))
  assert.equal(parsed.ok, false)
  if (!parsed.ok) {
    assert.match(parsed.error, /read-only/u)
    assert.match(parsed.error, /edit/u)
    assert.match(parsed.error, /full-access/u)
  }
})

test('an unusable file id is refused before any file operation', () => {
  for (const id of ['', '../escape', '.hidden', 'has space', 'ends.tmp']) {
    assert.equal(isFileId(id), false, id)
    assert.equal(parseTask(id, VALID).ok, false, id)
  }
})

test('file names the two sides agree on', () => {
  assert.equal(taskFileName('a1'), 'task-a1.md')
  assert.equal(resultFileName('a1'), 'result-a1.md')
  assert.equal(queryFileName('q1'), 'query-q1.md')
  assert.equal(answerFileName('q1'), 'answer-q1.md')
  assert.equal(temporaryFileName('result-a1.md'), 'result-a1.tmp.md')
})

test('a published result reads back as the fields it claims', () => {
  const text = formatResult({
    taskId: 'a1',
    status: 'done',
    sessionId: 'session-abc',
    cwd: 'd:/code/x',
    durationSec: 42,
    body: 'Fixed it.\n\nTests pass.',
  })
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false)
  if ('ok' in block) return
  assert.equal(block.fields.get('task_id'), 'a1')
  assert.equal(block.fields.get('status'), 'done')
  assert.equal(block.fields.get('session_id'), 'session-abc')
  assert.equal(block.fields.get('cwd'), 'd:/code/x')
  assert.equal(block.fields.get('duration_sec'), '42')
  assert.equal(block.fields.get('error'), undefined)
  assert.equal(block.body.trim(), 'Fixed it.\n\nTests pass.')
  assert.ok(text.endsWith('\n'))
})

test('a failure result carries its reason as a quotable scalar', () => {
  const text = formatResult({
    taskId: 'a1',
    status: 'error',
    sessionId: '',
    cwd: 'd:/code/x',
    durationSec: 1,
    error: 'session "other" is already running',
    body: 'nothing ran',
  })
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false)
  if ('ok' in block) return
  assert.equal(block.fields.get('error'), 'session "other" is already running')
})

test('a result without measurements writes none of the optional context fields', () => {
  const text = formatResult({
    taskId: 'a1',
    status: 'done',
    sessionId: 'session-abc',
    cwd: 'd:/code/x',
    durationSec: 2,
    body: 'Done.',
  })
  for (const key of ['context_tokens', 'context_window', 'context_ratio', 'compacted']) {
    assert.equal(text.includes(`${key}:`), false, key)
  }
})

test('a result with measurements writes tokens, window, and the derived ratio', () => {
  const text = formatResult({
    taskId: 'a1',
    status: 'done',
    sessionId: 'session-abc',
    cwd: 'd:/code/x',
    durationSec: 2,
    contextTokens: 12345,
    contextWindow: 200000,
    compacted: true,
    body: 'Done.',
  })
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false)
  if ('ok' in block) return
  assert.equal(block.fields.get('context_tokens'), '12345')
  assert.equal(block.fields.get('context_window'), '200000')
  assert.equal(block.fields.get('context_ratio'), '0.062')
  assert.equal(block.fields.get('compacted'), 'true')
})

test('a compaction that found nothing to do is reported as false, not omitted', () => {
  const text = formatResult({
    taskId: 'a1',
    status: 'done',
    sessionId: 'session-abc',
    cwd: 'd:/code/x',
    durationSec: 2,
    compacted: false,
    body: 'Done.',
  })
  assert.match(text, /^compacted: "false"$/mu)
})

test('context fields written to a result read back as the same numbers', () => {
  const text = formatResult({
    taskId: 'a1',
    status: 'done',
    sessionId: 'session-abc',
    cwd: 'd:/code/x',
    durationSec: 9,
    contextTokens: 50000,
    contextWindow: 100000,
    body: 'Done.',
  })
  const published = parseResult(text)
  assert.ok(published !== undefined)
  assert.equal(published.contextTokens, 50000)
  assert.equal(published.contextWindow, 100000)
  assert.equal(published.contextRatio, 0.5)
  assert.equal(published.compacted, undefined)
})

test('a ratio is recomputed when a result records its inputs but not the fraction', () => {
  const source = [
    '---',
    'task_id: "a1"',
    'status: "done"',
    'session_id: "session-abc"',
    'cwd: "d:/code/x"',
    'duration_sec: 1',
    'context_tokens: 2500',
    'context_window: 10000',
    '---',
    '',
    'Done.',
    '',
  ].join('\n')
  const published = parseResult(source)
  assert.equal(published?.contextRatio, 0.25)
})

test('a malformed context field is dropped rather than trusted', () => {
  const source = [
    '---',
    'task_id: "a1"',
    'status: "done"',
    'session_id: "session-abc"',
    'cwd: "d:/code/x"',
    'duration_sec: 1',
    'context_tokens: many',
    'context_window: 0',
    'context_ratio: NaN',
    'compacted: maybe',
    '---',
    '',
    'Done.',
    '',
  ].join('\n')
  const published = parseResult(source)
  assert.ok(published !== undefined)
  assert.equal(published.contextTokens, undefined)
  assert.equal(published.contextWindow, 0)
  // A zero window cannot produce a ratio: the denominator is not a capacity.
  assert.equal(published.contextRatio, undefined)
  assert.equal(published.compacted, undefined)
})

test('truncation keeps the marker inside the budget it reports on', () => {
  const text = 'x'.repeat(500)
  const cut = truncateResult(text, 120)
  assert.ok(cut.length <= 120, `length ${String(cut.length)}`)
  assert.match(cut, /truncated/u)
  assert.match(cut, /380/u)
})

test('text inside the budget is returned untouched', () => {
  assert.equal(truncateResult('short', 120), 'short')
})
