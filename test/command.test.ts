/**
 * `/inbox` is the only way an operator starts the server, so its grammar and
 * its refusals are user-facing behavior rather than plumbing.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { INBOX_USAGE, inboxCommand, parseInboxCommand, renderStatus } from '../src/command.ts'
import type { InboxConfig } from '../src/config.ts'
import type { RunOutcome, SessionPort } from '../src/dispatch.ts'
import { InboxHttpServer, type InboxHttpStatus } from '../src/http-server.ts'
import { WorkerEngine } from '../src/worker-engine.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

/** Servers this test started, stopped when it finishes. */
const servers: InboxHttpServer[] = []

after(async () => {
  await Promise.all(servers.map(server => server.stop()))
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Configuration these tests run under. */
const CONFIG: InboxConfig = {
  port: 0,
  autoStart: false,
  endpointFile: '',
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 2000,
  maxProgressChars: 2000,
  maxFinishedTasks: 200,
}

/** A port that never runs anything; the command tests do not dispatch. */
const PORT: SessionPort = {
  status: () => undefined,
  create: async () => 'session-new',
  run: async (): Promise<RunOutcome> => ({ kind: 'settled', text: '', reason: { kind: 'completed' } }),
}

/**
 * Build one server whose discovery file lives in a scratch directory.
 * @returns the server and its endpoint file.
 */
async function server(): Promise<{ readonly server: InboxHttpServer; readonly endpointFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-inbox-cmd-'))
  created.push(dir)
  const endpointFile = join(dir, 'server.json')
  const instance = new InboxHttpServer({
    createEngine: () => new WorkerEngine({ port: PORT, config: () => CONFIG, logger: { warn: () => {} } }),
    endpointFile: () => endpointFile,
    logger: { warn: () => {} },
  })
  servers.push(instance)
  return { server: instance, endpointFile }
}

/**
 * Invoke one command the way the command registry does.
 * @param instance - server the command steers.
 * @param rawInput - text following the command name.
 * @returns the command result.
 */
async function invoke(instance: InboxHttpServer, rawInput: string): Promise<{ kind: string; text?: string }> {
  const command = inboxCommand(instance, () => CONFIG)
  return await command.handler({
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  } as never) as { kind: string; text?: string }
}

/** One status object a render test can shape. */
function status(overrides: Partial<InboxHttpStatus> = {}): InboxHttpStatus {
  return {
    listening: false,
    url: undefined,
    port: undefined,
    pid: 4242,
    startedAt: undefined,
    endpointFile: '/home/user/.dsh/inbox/server.json',
    running: undefined,
    runningIds: [],
    queuedIds: [],
    last: undefined,
    stats: { submitted: 0, finished: 0, cancelled: 0 },
    ...overrides,
  }
}

test('no argument reports status', () => {
  assert.deepEqual(parseInboxCommand(''), { kind: 'status' })
  assert.deepEqual(parseInboxCommand('   '), { kind: 'status' })
  assert.deepEqual(parseInboxCommand(' status '), { kind: 'status' })
})

test('on takes an optional port', () => {
  assert.deepEqual(parseInboxCommand('on'), { kind: 'start', port: undefined })
  assert.deepEqual(parseInboxCommand('on 8123'), { kind: 'start', port: 8123 })
  assert.deepEqual(parseInboxCommand('ON 0'), { kind: 'start', port: 0 })
  assert.deepEqual(parseInboxCommand(' on  65535 '), { kind: 'start', port: 65535 })
})

test('off stops', () => {
  assert.deepEqual(parseInboxCommand('off'), { kind: 'stop' })
  assert.deepEqual(parseInboxCommand('OFF'), { kind: 'stop' })
})

test('an unrecognized verb reports status instead of guessing', () => {
  assert.deepEqual(parseInboxCommand('start'), { kind: 'status' })
})

test('a port beyond the TCP range is refused by name', () => {
  for (const raw of ['65536', '70000', '-1', '1.5', 'abc']) {
    const parsed = parseInboxCommand(`on ${raw}`)
    assert.equal(parsed.kind, 'invalid', raw)
    if (parsed.kind === 'invalid') {
      assert.match(parsed.error, /port must be a whole number from 0 to 65535/u)
    }
  }
  const twoPorts = parseInboxCommand('on 80 90')
  assert.equal(twoPorts.kind, 'invalid')
  if (twoPorts.kind === 'invalid') assert.match(twoPorts.error, /at most one port/u)
})

test('status output names every fact an operator needs', () => {
  const text = renderStatus(status({
    listening: true,
    url: 'http://127.0.0.1:8123',
    port: 8123,
    startedAt: '2026-12-09T00:00:00.000Z',
    running: 'a1',
    runningIds: ['a1'],
    queuedIds: ['a2', 'a3'],
    last: { id: 'a0', status: 'done' },
    stats: { submitted: 5, finished: 4, cancelled: 1 },
  }))
  assert.match(text, /Inbox: listening on http:\/\/127\.0\.0\.1:8123/u)
  assert.match(text, /Endpoint file: \/home\/user\/\.dsh\/inbox\/server\.json/u)
  assert.match(text, /Running: a1/u)
  assert.match(text, /Queued: 2/u)
  assert.match(text, /Last result: a0 → done/u)
  assert.match(text, /5 submitted, 4 finished, 1 cancelled/u)
  assert.match(text, /Usage:/u)
})

test('status output says so when nothing is listening', () => {
  const text = renderStatus(status())
  assert.match(text, /Inbox: stopped/u)
  assert.match(text, /Running: \(idle\)/u)
  assert.match(text, /Queued: 0/u)
  assert.match(text, /Last result: \(none\)/u)
})

test('on starts a real server and reports where it listens', async () => {
  const instance = await server()
  const result = await invoke(instance.server, ' on 0')
  assert.equal(result.kind, 'success')
  assert.match(result.text ?? '', /Inbox listening on http:\/\/127\.0\.0\.1:\d+/u)
  assert.match(result.text ?? '', /Inbox: listening on/u)
  assert.equal(instance.server.status().listening, true)
  assert.equal(instance.server.status().port !== 0, true)
})

test('off stops the listener and says so', async () => {
  const instance = await server()
  await invoke(instance.server, ' on 0')
  const result = await invoke(instance.server, ' off')
  assert.equal(result.kind, 'success')
  assert.match(result.text ?? '', /Inbox stopped/u)
  assert.equal(instance.server.status().listening, false)
})

test('status before starting reports a stopped server', async () => {
  const instance = await server()
  const result = await invoke(instance.server, '')
  assert.equal(result.kind, 'success')
  assert.match(result.text ?? '', /Inbox: stopped/u)
  assert.match(result.text ?? '', /Endpoint file: /u)
})

test('an invalid port exits through the usage line without starting anything', async () => {
  const instance = await server()
  const result = await invoke(instance.server, ' on 70000')
  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /port must be a whole number from 0 to 65535/u)
  assert.match(result.text ?? '', new RegExp(INBOX_USAGE.replace(/[[\]]/gu, '\\$&'), 'u'))
  assert.equal(instance.server.status().listening, false)
})
