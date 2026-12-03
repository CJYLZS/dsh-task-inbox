/**
 * End-to-end tests for the bundled skill CLI (`skills/dsh-worker/scripts/dsh-inbox.mjs`)
 * against a live InboxService and a fake SessionPort.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { InboxService } from '../src/inbox-service.ts'
import type { InboxConfig } from '../src/config.ts'
import { CANCELLED_ABORT } from '../src/dispatch.ts'
import type { RunOptions, RunOutcome, SessionPort, SessionStatus } from '../src/dispatch.ts'
import type { ProgressEvent } from '../src/progress.ts'

const CLI_PATH = resolve(import.meta.dirname, '..', 'skills', 'dsh-worker', 'scripts', 'dsh-inbox.mjs')

const created: string[] = []

after(async () => {
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

const FAST_CONFIG: InboxConfig = {
  inboxDir: '',
  autoWatch: false,
  // 0 disables the plugin's own age-based archiving, so a test that reads a
  // result is the only thing that moves it.
  archiveAfterHours: 0,
  defaultTimeoutSec: 30,
  maxResultChars: 4000,
  maxProgressChars: 2000,
  sweepIntervalMs: 80,
}

class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly prompts: { sessionId: string; prompt: string; mode: string }[] = []
  readonly statuses = new Map<string, SessionStatus>()
  /** Facts reported as soon as a turn starts, standing in for session events. */
  readonly emits: ProgressEvent[] = []
  outcome: RunOutcome = { kind: 'settled', text: 'Summary: all checks passed.', reason: { kind: 'completed' } }
  /** When set, `run` waits on it so a test can hold one turn open. */
  gate: Promise<RunOutcome> | undefined

  status(sessionId: string): SessionStatus | undefined {
    return this.statuses.get(sessionId)
  }

  async create(cwd: string): Promise<string> {
    this.created.push(cwd)
    return 'session-cli-1'
  }

  async run(sessionId: string, prompt: string, options: RunOptions): Promise<RunOutcome> {
    this.prompts.push({ sessionId, prompt, mode: options.mode })
    for (const event of this.emits) options.onProgress(event)
    if (this.gate === undefined) return this.outcome
    const abandoned = new Promise<RunOutcome>((resolve) => {
      const stop = (): void => {
        resolve({
          kind: 'aborted',
          cause: options.signal.reason === CANCELLED_ABORT ? 'cancelled' : 'plugin-stopped',
        })
      }
      if (options.signal.aborted) stop()
      else options.signal.addEventListener('abort', stop, { once: true })
    })
    return Promise.race([this.gate, abandoned])
  }
}

interface CliOutput {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

function runCli(
  args: readonly string[],
  stdinText?: string,
  extraEnv?: Record<string, string>,
): Promise<CliOutput> {
  return new Promise((resolvePromise, reject) => {
    // Tests must not inherit an archive setting from the machine running them.
    const env: Record<string, string | undefined> = { ...process.env }
    delete env.DSH_INBOX_ARCHIVE
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...env, ...extraEnv },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      resolvePromise({ code: code ?? -1, stdout, stderr })
    })
    if (stdinText !== undefined) child.stdin.write(stdinText)
    child.stdin.end()
  })
}

async function makeInbox(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skill-cli-'))
  created.push(dir)
  return dir
}

/** One `cancel-<id>.md` the fake worker picked up. */
interface CancelRequest {
  readonly name: string
  readonly content: string
  readonly cancelId: string
  readonly target: string
}

/**
 * A worker-side stand-in that answers the CLI from the inbox directory only.
 *
 * The cancel channel is decided by the plugin, so these tests never rely on the
 * plugin: every query is answered here and every ack is written by the test.
 */
interface FakeWorker {
  /** Cancel requests seen so far, in arrival order. */
  readonly requests: CancelRequest[]
  /** Build the ack for one request; returning undefined leaves it unacked. */
  onCancel?: (request: CancelRequest) => string | undefined
  stop(): Promise<void>
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT'
}

/** Publish a worker-side file the way the plugin does: write, then rename. */
async function publish(dir: string, name: string, content: string): Promise<void> {
  const temporary = join(dir, `${name}.writing`)
  await writeFile(temporary, content, 'utf8')
  await rename(temporary, join(dir, name))
}

/** Frontmatter value as written, without trimming or unquoting. */
function readField(content: string, key: string): string | undefined {
  for (const line of content.split('\n')) {
    if (line.startsWith(`${key}: `)) return line.slice(key.length + 2)
  }
  return undefined
}

/** Assert a scalar is a JSON string literal, then read it back. */
function readQuoted(content: string, key: string): string {
  const raw = readField(content, key)
  assert.notEqual(raw, undefined, `frontmatter is missing ${key}`)
  assert.match(raw ?? '', /^".*"$/u, `${key} must be a JSON string literal, got ${raw}`)
  return JSON.parse(raw ?? '""') as string
}

/** Build the acknowledgement document a worker writes for one cancel request. */
function cancelAck(options: {
  readonly cancelId: string
  readonly target: string
  readonly ok: boolean
  readonly outcome?: string
  readonly error?: string
  readonly worstCaseMs?: number
}): string {
  const lines = [
    '---',
    `cancel_id: ${JSON.stringify(options.cancelId)}`,
    `target: ${JSON.stringify(options.target)}`,
    `ok: ${JSON.stringify(options.ok ? 'true' : 'false')}`,
    `worst_case_ms: ${String(options.worstCaseMs ?? 200)}`,
    ...(options.error === undefined ? [] : [`error: ${JSON.stringify(options.error)}`]),
    '---',
    '',
  ]
  if (options.outcome !== undefined) lines.push(JSON.stringify({ outcome: options.outcome }), '')
  return lines.join('\n')
}

/** Count entries of one inbox subdirectory whose name starts with `prefix`. */
async function countFiles(dir: string, prefix: string): Promise<number> {
  const names = await readdir(dir).catch(() => [] as string[])
  return names.filter(name => name.startsWith(prefix)).length
}

async function startFakeWorker(dir: string): Promise<FakeWorker> {
  const requests: CancelRequest[] = []
  const handled = new Set<string>()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const worker: FakeWorker = {
    requests,
    async stop() {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
  }

  const answerQuery = async (name: string): Promise<void> => {
    const queryId = name.slice('query-'.length, -'.md'.length)
    const content = [
      '---',
      'ok: "true"',
      'kind: "status"',
      `query_id: ${JSON.stringify(queryId)}`,
      'worst_case_ms: 200',
      '---',
      '',
      JSON.stringify({ dir, running: null, queued: [], last: null, state: 'finished' }),
      '',
    ].join('\n')
    await publish(dir, `answer-${queryId}.md`, content)
  }

  const answerTask = async (name: string): Promise<void> => {
    const taskId = readQuoted(await readFile(join(dir, name), 'utf8'), 'task_id')
    const content = [
      '---',
      `task_id: ${JSON.stringify(taskId)}`,
      'status: "done"',
      'session_id: "session-fake-1"',
      `cwd: ${JSON.stringify(dir)}`,
      'duration_sec: 1',
      '---',
      '',
      'Summary: the fake worker finished the task.',
      '',
    ].join('\n')
    await publish(dir, `result-${taskId}.md`, content)
  }

  const readCancel = async (name: string): Promise<CancelRequest> => {
    const content = await readFile(join(dir, name), 'utf8')
    return {
      name,
      content,
      cancelId: readQuoted(content, 'cancel_id'),
      target: readQuoted(content, 'target'),
    }
  }

  const tick = async (): Promise<void> => {
    if (stopped) return
    let names: string[] = []
    try {
      names = await readdir(dir)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
    for (const name of names) {
      if (handled.has(name) || !name.endsWith('.md')) continue
      if (name.includes('.tmp') || name.endsWith('.running')) continue
      if (name.startsWith('cancel-ack-')) continue
      handled.add(name)
      if (name.startsWith('query-')) {
        await answerQuery(name)
      } else if (name.startsWith('task-')) {
        await answerTask(name)
      } else if (name.startsWith('cancel-')) {
        const request = await readCancel(name)
        requests.push(request)
        const ack = worker.onCancel?.(request)
        if (ack !== undefined) await publish(dir, `cancel-ack-${request.cancelId}.md`, ack)
      }
    }
    if (!stopped) timer = setTimeout(() => { void tick() }, 15)
  }

  void tick()
  return worker
}

test('status reports a live worker and fails fast when nobody is watching', async () => {
  const dir = await makeInbox()

  const dead = await runCli(['status', '--dir', dir, '--probe-ms', '200', '--json'])
  assert.equal(dead.code, 2)
  const deadJson = JSON.parse(dead.stdout) as { ok: boolean; timedOut: boolean }
  assert.equal(deadJson.ok, false)
  assert.equal(deadJson.timedOut, true)

  const service = new InboxService({
    port: new FakePort(),
    config: () => FAST_CONFIG,
    logger: { warn: () => {} },
  })
  await service.start(dir)
  try {
    const alive = await runCli(['status', '--dir', dir, '--probe-ms', '1500', '--json'])
    assert.equal(alive.code, 0, alive.stderr)
    const aliveJson = JSON.parse(alive.stdout) as { ok: boolean; payload: { dir: string; running: string | null } }
    assert.equal(aliveJson.ok, true)
    assert.equal(aliveJson.payload.dir, dir)
    assert.equal(aliveJson.payload.running, null)
  } finally {
    await service.stop()
  }
})

test('dispatch runs a task, returns session_id, and supports stdin follow-up', async () => {
  const dir = await makeInbox()
  const port = new FakePort()
  const service = new InboxService({
    port,
    config: () => FAST_CONFIG,
    logger: { warn: () => {} },
  })
  await service.start(dir)
  try {
    const first = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--mode', 'read-only',
      '--body', 'Inspect the directory.',
      '--json',
    ])
    assert.equal(first.code, 0, first.stderr)
    const firstJson = JSON.parse(first.stdout) as {
      taskId: string
      status: string
      sessionId: string
      cwd: string
      body: string
    }
    assert.equal(firstJson.status, 'done')
    assert.equal(firstJson.sessionId, 'session-cli-1')
    assert.equal(firstJson.cwd, dir)
    assert.equal(firstJson.body, 'Summary: all checks passed.')
    assert.deepEqual(port.created, [dir])

    port.outcome = { kind: 'settled', text: 'Follow-up complete.', reason: { kind: 'completed' } }
    const second = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--mode', 'edit',
      '--session', firstJson.sessionId,
      '--json',
    ], 'Apply the fix from stdin.\n')
    assert.equal(second.code, 0, second.stderr)
    const secondJson = JSON.parse(second.stdout) as { status: string; sessionId: string; body: string }
    assert.equal(secondJson.status, 'done')
    assert.equal(secondJson.sessionId, 'session-cli-1')
    assert.equal(secondJson.body, 'Follow-up complete.')
    assert.equal(port.created.length, 1)
    assert.equal(port.prompts.length, 2)
    assert.match(port.prompts[1]?.prompt ?? '', /Apply the fix from stdin\./)
  } finally {
    await service.stop()
  }
})

test('dispatch carries full-access from the command line into the task and its prompt', async () => {
  const dir = await makeInbox()
  const port = new FakePort()
  const service = new InboxService({
    port,
    config: () => FAST_CONFIG,
    logger: { warn: () => {} },
  })
  await service.start(dir)
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--mode', 'full-access',
      '--body', 'Work outside the repository.',
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    // The mode reached the port, which applies it to the session's sandbox.
    assert.equal(port.prompts[0]?.mode, 'full-access')
    assert.match(port.prompts[0]?.prompt ?? '', /Mode: full-access/u)
    assert.match(port.prompts[0]?.prompt ?? '', /anywhere this machine allows/u)
  } finally {
    await service.stop()
  }
})

test('an unknown --mode names every accepted value and writes no task', async () => {
  const dir = await makeInbox()
  const res = await runCli([
    'dispatch',
    '--dir', dir,
    '--cwd', dir,
    '--mode', 'careful',
    '--body', 'Should not be written.',
  ])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /read-only/u)
  assert.match(res.stderr, /edit/u)
  assert.match(res.stderr, /full-access/u)
  assert.equal((await readdir(dir)).some(name => name.startsWith('task-')), false)
})

test('the help text names the full-access mode', async () => {
  const res = await runCli(['--help'])
  assert.equal(res.code, 0)
  assert.match(res.stdout, /--mode <mode>\s+read-only \(default\), edit, or full-access/u)
})

test('dispatch exits 1 on busy session error and supports --no-wait + task query', async () => {
  const dir = await makeInbox()
  const port = new FakePort()
  port.statuses.set('session-busy', 'running')
  const service = new InboxService({
    port,
    config: () => FAST_CONFIG,
    logger: { warn: () => {} },
  })
  await service.start(dir)
  try {
    const busy = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--session', 'session-busy',
      '--body', 'Do not interleave.',
      '--json',
    ])
    assert.equal(busy.code, 1)
    const busyJson = JSON.parse(busy.stdout) as { status: string; error?: string; body: string }
    assert.equal(busyJson.status, 'error')
    assert.equal(busyJson.error, 'session-busy')
    assert.match(busyJson.body, /already running another turn/)

    const asyncRun = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'async-task-1',
      '--body', 'Run asynchronously.',
      '--no-wait',
      '--json',
    ])
    assert.equal(asyncRun.code, 0, asyncRun.stderr)
    const asyncJson = JSON.parse(asyncRun.stdout) as { ok: boolean; taskId: string }
    assert.equal(asyncJson.ok, true)
    assert.equal(asyncJson.taskId, 'async-task-1')

    // Poll via the task query command until finished.
    let state = ''
    let body = ''
    for (let i = 0; i < 20; i += 1) {
      const query = await runCli(['task', 'async-task-1', '--dir', dir, '--json'])
      assert.equal(query.code, 0, query.stderr)
      const parsed = JSON.parse(query.stdout) as { ok: boolean; payload: { state: string; body: string } }
      state = parsed.payload.state
      body = parsed.payload.body
      if (state === 'finished') break
      await new Promise(resolveDelay => setTimeout(resolveDelay, 50))
    }
    assert.equal(state, 'finished')
    assert.equal(body, 'Summary: all checks passed.')
  } finally {
    await service.stop()
  }
})

test('dispatch aborts before writing a task file when the liveness probe fails', async () => {
  const dir = await makeInbox()
  const res = await runCli([
    'dispatch',
    '--dir', dir,
    '--cwd', dir,
    '--task-id', 'unwatched-1',
    '--probe-ms', '150',
    '--body', 'Should not be written.',
    '--json',
  ])
  assert.equal(res.code, 2)
  const files = await readdir(dir)
  assert.equal(files.some(name => name.startsWith('task-')), false)
})

test('cancel writes a quoted request, with the reason line only when given', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.onCancel = request => cancelAck({
    cancelId: request.cancelId,
    target: request.target,
    ok: true,
    outcome: 'already_finished',
  })
  try {
    const withReason = await runCli([
      'cancel', 'cli-target-1',
      '--dir', dir,
      '--reason', 'superseded by user',
      '--timeout', '10',
      '--json',
    ])
    assert.equal(withReason.code, 0, withReason.stderr)

    const withoutReason = await runCli([
      'cancel', 'cli-target-1',
      '--dir', dir,
      '--timeout', '10',
      '--json',
    ])
    assert.equal(withoutReason.code, 0, withoutReason.stderr)
  } finally {
    await worker.stop()
  }

  assert.equal(worker.requests.length, 2)
  const withReason = worker.requests[0]
  const withoutReason = worker.requests[1]
  assert.ok(withReason)
  assert.ok(withoutReason)

  assert.equal(withReason.name, `cancel-${withReason.cancelId}.md`)
  assert.match(withReason.name, /^cancel-c-\d{8}-\d{6}-[0-9a-f]{6}\.md$/u)
  assert.notEqual(withReason.cancelId, 'cli-target-1')
  assert.match(withReason.content, /^---\n/u)
  assert.equal(withReason.content.endsWith('\n'), true)

  // Every scalar is a JSON string literal, even a plain id with no escapes.
  assert.equal(readField(withReason.content, 'cancel_id'), JSON.stringify(withReason.cancelId))
  assert.equal(readField(withReason.content, 'target'), '"cli-target-1"')
  assert.equal(readField(withReason.content, 'reason'), '"superseded by user"')
  assert.equal(readQuoted(withReason.content, 'target'), 'cli-target-1')
  assert.equal(readQuoted(withReason.content, 'reason'), 'superseded by user')

  assert.equal(readField(withoutReason.content, 'reason'), undefined)
  assert.equal(readQuoted(withoutReason.content, 'target'), 'cli-target-1')
})

test('cancel reports each acknowledged outcome and exits 0', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  const outcomes = [
    ['cancelled_queued', /dequeued before it started; result-cli-target-2\.md now says error\/cancelled/u],
    ['cancelling_running', /asked the running turn to stop; result-cli-target-2\.md arrives shortly/u],
    ['already_finished', /already finished; result-cli-target-2\.md was left untouched/u],
  ] as const
  try {
    for (const [outcome, expected] of outcomes) {
      worker.onCancel = request => cancelAck({
        cancelId: request.cancelId,
        target: request.target,
        ok: true,
        outcome,
      })
      const res = await runCli(['cancel', 'cli-target-2', '--dir', dir, '--timeout', '10'])
      assert.equal(res.code, 0, res.stderr)
      assert.match(res.stdout, expected)
      assert.match(res.stdout, new RegExp(`^outcome: ${outcome}$`, 'mu'))
    }

    // An ack with no body is still an acknowledgement: report `unknown`, not a
    // parse failure.
    worker.onCancel = request => cancelAck({
      cancelId: request.cancelId,
      target: request.target,
      ok: true,
    })
    const bare = await runCli(['cancel', 'cli-target-2', '--dir', dir, '--timeout', '10'])
    assert.equal(bare.code, 0, bare.stderr)
    assert.match(bare.stdout, /^outcome: unknown$/mu)
    assert.match(bare.stdout, /the worker never saw that task id/u)

    worker.onCancel = request => cancelAck({
      cancelId: request.cancelId,
      target: request.target,
      ok: true,
      outcome: 'cancelling_running',
    })
    const json = await runCli(['cancel', 'cli-target-2', '--dir', dir, '--timeout', '10', '--json'])
    assert.equal(json.code, 0, json.stderr)
    const parsed = JSON.parse(json.stdout) as { ok: boolean; outcome: string; target: string; cancelId: string }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.outcome, 'cancelling_running')
    assert.equal(parsed.target, 'cli-target-2')
    assert.match(parsed.cancelId, /^c-/u)
  } finally {
    await worker.stop()
  }
})

test('cancel exits 1 and prints the error when the worker refuses', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.onCancel = request => cancelAck({
    cancelId: request.cancelId,
    target: request.target,
    ok: false,
    outcome: 'unknown',
    error: 'target must be a task id',
  })
  try {
    const human = await runCli(['cancel', 'missing-task', '--dir', dir, '--timeout', '10'])
    assert.equal(human.code, 1)
    assert.match(`${human.stdout}\n${human.stderr}`, /target must be a task id/u)

    const json = await runCli(['cancel', 'missing-task', '--dir', dir, '--timeout', '10', '--json'])
    assert.equal(json.code, 1)
    const parsed = JSON.parse(json.stdout) as { ok: boolean; outcome: string; error: string }
    assert.equal(parsed.ok, false)
    assert.equal(parsed.outcome, 'unknown')
    assert.equal(parsed.error, 'target must be a task id')
  } finally {
    await worker.stop()
  }
})

test('cancel exits 2 without writing a request when nothing is watching', async () => {
  const dir = await makeInbox()
  const res = await runCli([
    'cancel', 'cli-target-4',
    '--dir', dir,
    '--probe-ms', '150',
    '--timeout', '10',
    '--json',
  ])
  assert.equal(res.code, 2)
  const parsed = JSON.parse(res.stdout) as { ok: boolean; stage: string }
  assert.equal(parsed.ok, false)
  assert.equal(parsed.stage, 'probe')
  assert.equal((await countFiles(dir, 'cancel-')), 0)
})

test('cancel exits 3 and names the deadline when no ack arrives', async () => {
  const dir = await makeInbox()
  // Answers the liveness probe, then leaves the cancel unacknowledged.
  const worker = await startFakeWorker(dir)
  try {
    const res = await runCli(['cancel', 'cli-target-5', '--dir', dir, '--timeout', '1'])
    assert.equal(res.code, 3)
    assert.match(res.stderr, /Timed out waiting 1s for cancel-ack-c-/u)
    assert.match(res.stderr, /cli-target-5 may still be running/u)
    // The request was written before the wait, so the worker may still act on it.
    assert.equal(await countFiles(dir, 'cancel-'), 1)
    assert.equal(await countFiles(dir, 'cancel-ack-'), 0)
  } finally {
    await worker.stop()
  }
})

test('cancel --archive moves the ack into archive/ after reading it', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.onCancel = request => cancelAck({
    cancelId: request.cancelId,
    target: request.target,
    ok: true,
    outcome: 'cancelled_queued',
  })
  try {
    const res = await runCli(['cancel', 'cli-target-10', '--dir', dir, '--archive', '--timeout', '10'])
    assert.equal(res.code, 0, res.stderr)
    // The request stays: the worker consumes it on its own schedule.
    assert.equal(await countFiles(dir, 'cancel-ack-'), 0)
    assert.equal(await countFiles(dir, 'cancel-'), 1)
    assert.equal(await countFiles(join(dir, 'archive'), 'cancel-ack-'), 1)
    // The probe answer was read too, so it moved with the ack.
    assert.equal(await countFiles(dir, 'answer-'), 0)
    assert.equal(await countFiles(join(dir, 'archive'), 'answer-'), 1)
  } finally {
    await worker.stop()
  }
})

test('dispatch --archive moves the result into archive/ and leaves the inbox clean', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--mode', 'read-only',
      '--task-id', 'cli-archive-1',
      '--body', 'Archive this result.',
      '--archive',
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    const files = await readdir(dir)
    assert.equal(files.includes('result-cli-archive-1.md'), false)
    assert.equal(files.some(name => name.startsWith('answer-')), false)
    const archived = await readdir(join(dir, 'archive'))
    assert.ok(archived.includes('result-cli-archive-1.md'))
    assert.equal(archived.some(name => name.startsWith('answer-')), true)
  } finally {
    await worker.stop()
  }
})

test('DSH_INBOX_ARCHIVE=1 archives without the flag', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'cli-archive-2',
      '--body', 'Archive this result too.',
      '--json',
    ], undefined, { DSH_INBOX_ARCHIVE: '1' })
    assert.equal(res.code, 0, res.stderr)
    const files = await readdir(dir)
    assert.equal(files.includes('result-cli-archive-2.md'), false)
    const archived = await readdir(join(dir, 'archive'))
    assert.ok(archived.includes('result-cli-archive-2.md'))
  } finally {
    await worker.stop()
  }
})

test('a read result stays in the inbox when archiving is off', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'cli-keep-1',
      '--body', 'Keep this result.',
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    const files = await readdir(dir)
    assert.ok(files.includes('result-cli-keep-1.md'))
    // The probe answer is left in place for the same reason.
    assert.equal(files.some(name => name.startsWith('answer-')), true)
    assert.equal(await countFiles(join(dir, 'archive'), 'result-'), 0)
    assert.equal(await countFiles(join(dir, 'archive'), 'answer-'), 0)
  } finally {
    await worker.stop()
  }
})

test('status and task archive only the answer they read, and only when asked', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  try {
    const plain = await runCli(['status', '--dir', dir, '--json'])
    assert.equal(plain.code, 0, plain.stderr)
    assert.equal(await countFiles(dir, 'answer-'), 1)
    assert.equal(await countFiles(join(dir, 'archive'), 'answer-'), 0)

    const status = await runCli(['status', '--dir', dir, '--archive', '--json'])
    assert.equal(status.code, 0, status.stderr)
    // The answer from the plain run stays; only the archived run's answer moved.
    assert.equal(await countFiles(dir, 'answer-'), 1)
    assert.equal(await countFiles(join(dir, 'archive'), 'answer-'), 1)

    const task = await runCli(['task', 'cli-target-9', '--dir', dir, '--archive', '--json'])
    assert.equal(task.code, 0, task.stderr)
    assert.equal(await countFiles(dir, 'answer-'), 1)
    assert.equal(await countFiles(join(dir, 'archive'), 'answer-'), 2)
  } finally {
    await worker.stop()
  }
})
test('task --limit and --window-sec narrow the progress block the plugin answers with', async () => {
  const dir = await makeInbox()
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  port.emits.push(
    { kind: 'text', at: Date.now(), text: 'Checking the parser first.' },
    { kind: 'tool', at: Date.now(), name: 'read' },
  )
  const service = new InboxService({
    port,
    config: () => FAST_CONFIG,
    logger: { warn: () => {} },
  })
  await service.start(dir)
  try {
    await publish(dir, 'task-live-1.md', `---\ncwd: ${JSON.stringify(dir)}\n---\n\nFind the regression.\n`)
    const deadline = Date.now() + 3000
    while (port.prompts.length === 0) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the task to be admitted')
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    const queried = await runCli([
      'task', 'live-1',
      '--dir', dir,
      '--probe-ms', '1500',
      '--limit', '2',
      '--window-sec', '60',
    ])
    assert.equal(queried.code, 0, queried.stderr)
    assert.match(queried.stdout, /state: running/u)
    assert.match(queried.stdout, /window_sec: 60/u)
    assert.match(queried.stdout, /Checking the parser first\./u)
    assert.match(queried.stdout, /tool_calls: 1 \(last: read\)/u)
  } finally {
    held.resolve({ kind: 'settled', text: 'Found it.', reason: { kind: 'completed' } })
    await service.stop()
  }
})

test('the task query writes its progress parameters verbatim and refuses a zero limit', async () => {
  // No worker: the request stays on disk unanswered, which is how this test
  // reads back what the client actually serialized.
  const dir = await makeInbox()

  const pending = await runCli(['task', 'live-1', '--dir', dir, '--probe-ms', '300', '--limit', '2', '--window-sec', '60'])
  assert.equal(pending.code, 2)
  const queries = (await readdir(dir)).filter(name => name.startsWith('query-') && name.endsWith('.md'))
  assert.equal(queries.length, 1)
  const request = await readFile(join(dir, queries[0] ?? ''), 'utf8')
  assert.match(request, /progress_limit: 2/u)
  assert.match(request, /progress_window_sec: 60/u)

  const refused = await runCli(['task', 'live-1', '--dir', dir, '--probe-ms', '200', '--limit', '0'])
  assert.equal(refused.code, 2)
  assert.match(refused.stderr, /--limit must be a positive integer/u)
  assert.equal((await readdir(dir)).filter(name => name.startsWith('query-')).length, 1)
})
