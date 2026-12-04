/**
 * `/inbox` is the only way an operator starts the worker, so its grammar and
 * its refusals are user-facing behavior rather than plumbing.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { INBOX_USAGE, inboxCommand, parseInboxCommand, renderStatus } from '../src/command.ts'
import { InboxService } from '../src/inbox-service.ts'
import type { InboxConfig } from '../src/config.ts'
import type { RunOutcome, SessionPort } from '../src/dispatch.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

after(async () => {
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Configuration these tests run under. */
const CONFIG: InboxConfig = {
  inboxDir: '',
  autoWatch: false,
  archiveAfterHours: 0,
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 2000,
  maxProgressChars: 2000,
  sweepIntervalMs: 60_000,
}

/** A port that never runs anything; the command tests do not dispatch. */
const PORT: SessionPort = {
  status: () => undefined,
  create: async () => 'session-new',
  run: async (): Promise<RunOutcome> => ({ kind: 'settled', text: '', reason: { kind: 'completed' } }),
}

/**
 * Build a worker with no directory bound.
 * @returns the service.
 */
function service(): InboxService {
  return new InboxService({ port: PORT, config: () => CONFIG, logger: { warn: () => {} } })
}

/**
 * Create one empty directory for a test.
 * @returns its absolute path.
 */
async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-inbox-cmd-'))
  created.push(dir)
  return dir
}

test('no argument reports status', () => {
  assert.deepEqual(parseInboxCommand(''), { kind: 'status' })
  assert.deepEqual(parseInboxCommand('   '), { kind: 'status' })
  assert.deepEqual(parseInboxCommand(' status '), { kind: 'status' })
})

test('on takes an optional directory and keeps spaces inside it', () => {
  assert.deepEqual(parseInboxCommand('on'), { kind: 'start', dir: undefined })
  assert.deepEqual(parseInboxCommand('on D:\\my inbox'), { kind: 'start', dir: 'D:\\my inbox' })
})

test('off stops', () => {
  assert.deepEqual(parseInboxCommand('off'), { kind: 'stop' })
  assert.deepEqual(parseInboxCommand('OFF'), { kind: 'stop' })
})

test('an unrecognized verb reports status instead of guessing', () => {
  assert.deepEqual(parseInboxCommand('start'), { kind: 'status' })
})

test('status output names every fact an operator needs', () => {
  const text = renderStatus({
    watching: true,
    dir: 'D:\\inbox',
    queuedIds: ['a2', 'a3'],
    running: 'a1',
    runningIds: ['a1'],
    last: { id: 'a0', status: 'done' },
    answered: 4,
    cancels: 2,
    answerBoundMs: 1175,
  })
  assert.match(text, /Inbox: watching/u)
  assert.match(text, /Directory: D:\\inbox/u)
  assert.match(text, /Running: a1/u)
  assert.match(text, /Queued: 2/u)
  assert.match(text, /Last result: a0 → done/u)
  assert.match(text, /Queries answered: 4/u)
  assert.match(text, /Cancels acknowledged: 2/u)
  assert.match(text, /Query answer bound: 1175 ms/u)
  assert.match(text, /Usage:/u)
})

test('status output says so when nothing is bound', () => {
  const text = renderStatus({
    watching: false,
    dir: undefined,
    queuedIds: [],
    running: undefined,
    runningIds: [],
    last: undefined,
    answered: 0,
    cancels: 0,
    answerBoundMs: 1175,
  })
  assert.match(text, /Inbox: stopped/u)
  assert.match(text, /Directory: \(none\)/u)
  assert.match(text, /Running: \(idle\)/u)
  assert.match(text, /Last result: \(none\)/u)
})

test('on refuses a relative directory with the reason and the usage', async () => {
  const command = inboxCommand(service(), () => CONFIG)
  const result = await command.handler({ rawInput: ' on relative/dir', attachments: [], signal: new AbortController().signal } as never)
  assert.equal(result.kind, 'error')
  if (result.kind === 'error') {
    assert.match(result.text, /must be absolute/u)
    assert.match(result.text, new RegExp(INBOX_USAGE.replace(/[[\]]/gu, '\\$&'), 'u'))
  }
})

test('on binds an absolute directory and reports the new state', async () => {
  const dir = await directory()
  const worker = service()
  const command = inboxCommand(worker, () => CONFIG)
  const result = await command.handler({ rawInput: ` on ${dir}`, attachments: [], signal: new AbortController().signal } as never)
  assert.equal(result.kind, 'success')
  if (result.kind === 'success') {
    assert.match(result.text ?? '', /Inbox watching/u)
    assert.match(result.text ?? '', /Inbox: watching/u)
  }
  assert.equal(worker.status().watching, true)
  await worker.stop()
})

test('off stops the watcher and says so', async () => {
  const dir = await directory()
  const worker = service()
  await worker.start(dir)
  const command = inboxCommand(worker, () => CONFIG)
  const result = await command.handler({ rawInput: ' off', attachments: [], signal: new AbortController().signal } as never)
  assert.equal(result.kind, 'success')
  assert.equal(worker.status().watching, false)
})
