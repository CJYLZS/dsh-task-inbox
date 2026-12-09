/**
 * End-to-end tests for the bundled skill CLI (`skills/dsh-worker/scripts/dsh-inbox.mjs`)
 * against a live InboxService and a fake SessionPort.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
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
  forwardApprovals: true,
  forwardQuestions: true,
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

/**
 * Run the CLI as a child process, capturing its output through files.
 *
 * Files rather than pipes: a confined host can refuse to hand a child a named
 * pipe, and a file descriptor works everywhere. The files are created in a
 * scratch directory this suite removes at the end.
 * @param args - arguments after the script path.
 * @param stdinText - text to feed on stdin, or `undefined` for an empty stdin.
 * @param extraEnv - environment values to add for this run.
 * @returns the exit code and both output streams.
 */
async function runCli(
  args: readonly string[],
  stdinText?: string,
  extraEnv?: Record<string, string>,
): Promise<CliOutput> {
  const ioDir = await mkdtemp(join(tmpdir(), 'dsh-skill-cli-io-'))
  created.push(ioDir)
  const stdoutPath = join(ioDir, 'stdout.txt')
  const stderrPath = join(ioDir, 'stderr.txt')
  const stdinPath = join(ioDir, 'stdin.txt')
  if (stdinText !== undefined) await writeFile(stdinPath, stdinText, 'utf8')
  const outFd = openSync(stdoutPath, 'w')
  const errFd = openSync(stderrPath, 'w')
  const inFd = stdinText === undefined ? undefined : openSync(stdinPath, 'r')
  try {
    // Tests must not inherit an archive setting from the machine running them.
    const env: Record<string, string | undefined> = { ...process.env }
    delete env.DSH_INBOX_ARCHIVE
    const code = await new Promise<number>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, ...args], {
        stdio: [inFd ?? 'ignore', outFd, errFd],
        env: { ...env, ...extraEnv },
        windowsHide: true,
      })
      child.on('error', reject)
      child.on('close', value => { resolvePromise(value ?? -1) })
    })
    const [stdout, stderr] = await Promise.all([
      readFile(stdoutPath, 'utf8'),
      readFile(stderrPath, 'utf8'),
    ])
    return { code, stdout, stderr }
  } finally {
    closeSync(outFd)
    closeSync(errFd)
    if (inFd !== undefined) closeSync(inFd)
  }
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

/** One `query-<id>.md` the fake worker picked up. */
interface QueryRequest {
  readonly name: string
  readonly content: string
  readonly queryId: string
  readonly kind: string
  readonly target: string
}

/** One `approval-decision-<id>.md` the fake worker picked up. */
interface ApprovalDecisionRequest {
  readonly name: string
  readonly content: string
  readonly approvalId: string
  readonly decision: string
  readonly taskId: string
  readonly reason: string
}

/** One `question-answer-<id>.md` the fake worker picked up. */
interface QuestionAnswerRequest {
  readonly name: string
  readonly content: string
  readonly questionId: string
  readonly action: string
  readonly taskId: string
  readonly reason: string
  readonly answers: readonly unknown[]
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
  /** Query requests seen so far, in arrival order. */
  readonly queries: QueryRequest[]
  /** Approval decisions seen so far, in arrival order. */
  readonly decisions: ApprovalDecisionRequest[]
  /** Question answers seen so far, in arrival order. */
  readonly questionAnswers: QuestionAnswerRequest[]
  /** Whether a task file is answered with a finished result (default `true`). */
  answerTasks: boolean
  /** Called when a task file appears, before `answerTasks` decides its reply. */
  onTask?: (taskId: string) => void | Promise<void>
  /** Build the ack for one request; returning undefined leaves it unacked. */
  onCancel?: (request: CancelRequest) => string | undefined
  /** Build the answer for one query; returning undefined uses the built-in reply. */
  onQuery?: (request: QueryRequest) => string | undefined
  /**
   * Build the receipt for one decision. `undefined` uses the built-in receipt,
   * and `null` leaves it unacknowledged on purpose.
   */
  onDecision?: (request: ApprovalDecisionRequest) => string | null | undefined
  /**
   * Build the receipt for one question answer. `undefined` uses the built-in
   * receipt, and `null` leaves it unacknowledged on purpose.
   */
  onQuestionAnswer?: (request: QuestionAnswerRequest) => string | null | undefined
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

/** Read the body below a leading frontmatter fence. */
function readBody(content: string): string {
  if (!content.startsWith('---\n')) return content.trim()
  const end = content.indexOf('\n---', 4)
  if (end === -1) return content.trim()
  const after = content.slice(end + 4)
  return after.startsWith('\n') ? after.slice(1).trim() : after.trim()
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

/** Build the answer document a worker writes for one `task` query. */
function taskAnswer(options: {
  readonly queryId: string
  readonly target: string
  readonly state: string
  readonly result?: Record<string, unknown> | null
  readonly body?: string
  readonly progress?: Record<string, unknown> | null
}): string {
  const payload: Record<string, unknown> = {
    state: options.state,
    result: options.result ?? null,
    body: options.body ?? '',
  }
  if (options.progress !== undefined && options.progress !== null) payload.progress = options.progress
  return [
    '---',
    'ok: "true"',
    'kind: "task"',
    `query_id: ${JSON.stringify(options.queryId)}`,
    `target: ${JSON.stringify(options.target)}`,
    'worst_case_ms: 200',
    '---',
    '',
    JSON.stringify(payload),
    '',
  ].join('\n')
}

/** Count entries of one inbox subdirectory whose name starts with `prefix`. */
async function countFiles(dir: string, prefix: string): Promise<number> {
  const names = await readdir(dir).catch(() => [] as string[])
  return names.filter(name => name.startsWith(prefix)).length
}

/**
 * Build one pending-approval file, as the plugin writes it.
 *
 * The body is the payload the CLI parses; the frontmatter repeats the identity
 * so a test can read either side.
 */
function approvalRequestContent(options: {
  readonly approvalId: string
  readonly taskId: string
  readonly toolName?: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: string
  readonly toolArguments?: string
  readonly progress?: Record<string, unknown>
}): string {
  const body = {
    approval_id: options.approvalId,
    task_id: options.taskId,
    session_id: 'session-fake-1',
    tool_name: options.toolName ?? 'run_command',
    call_id: options.callId ?? null,
    reason: options.reason ?? null,
    display_reason: options.displayReason ?? null,
    tool_arguments: options.toolArguments ?? null,
    progress: options.progress ?? null,
  }
  return [
    '---',
    `approval_id: ${JSON.stringify(options.approvalId)}`,
    `task_id: ${JSON.stringify(options.taskId)}`,
    'session_id: "session-fake-1"',
    `tool_name: ${JSON.stringify(options.toolName ?? 'run_command')}`,
    ...(options.callId === undefined ? [] : [`call_id: ${JSON.stringify(options.callId)}`]),
    ...(options.reason === undefined ? [] : [`reason: ${JSON.stringify(options.reason)}`]),
    '---',
    '',
    JSON.stringify(body, null, 2),
    '',
  ].join('\n')
}

/** Build one approval receipt, as the plugin writes it. */
function approvalAck(options: {
  readonly approvalId: string
  readonly taskId: string
  readonly ok: boolean
  readonly outcome: string
  readonly error?: string
  readonly worstCaseMs?: number
}): string {
  return [
    '---',
    `approval_id: ${JSON.stringify(options.approvalId)}`,
    `task_id: ${JSON.stringify(options.taskId)}`,
    `ok: ${JSON.stringify(options.ok ? 'true' : 'false')}`,
    `outcome: ${JSON.stringify(options.outcome)}`,
    `worst_case_ms: ${String(options.worstCaseMs ?? 200)}`,
    ...(options.error === undefined ? [] : [`error: ${JSON.stringify(options.error)}`]),
    '---',
    '',
  ].join('\n')
}

/**
 * Build one pending-question file, as the plugin writes it.
 *
 * The body is the payload the CLI parses; the frontmatter repeats the identity
 * so a test can read either side.
 */
function questionRequestContent(options: {
  readonly questionId: string
  readonly taskId: string
  readonly timed?: boolean
  readonly callId?: string
  readonly intent?: string
  readonly questions: readonly Record<string, unknown>[]
  readonly progress?: Record<string, unknown>
}): string {
  const body = {
    question_id: options.questionId,
    task_id: options.taskId,
    session_id: 'session-fake-1',
    call_id: options.callId ?? null,
    timed: options.timed === true,
    questions: options.questions,
    progress: options.progress ?? null,
  }
  return [
    '---',
    `question_id: ${JSON.stringify(options.questionId)}`,
    `task_id: ${JSON.stringify(options.taskId)}`,
    'session_id: "session-fake-1"',
    `question_count: ${String(options.questions.length)}`,
    ...(options.intent === undefined ? [] : [`intent: ${JSON.stringify(options.intent)}`]),
    ...(options.callId === undefined ? [] : [`call_id: ${JSON.stringify(options.callId)}`]),
    ...(options.timed === true ? ['timed: "true"'] : []),
    '---',
    '',
    JSON.stringify(body, null, 2),
    '',
  ].join('\n')
}

/** Build one question receipt, as the plugin writes it. */
function questionAck(options: {
  readonly questionId: string
  readonly taskId: string
  readonly ok: boolean
  readonly outcome: string
  readonly error?: string
  readonly worstCaseMs?: number
}): string {
  return [
    '---',
    `question_id: ${JSON.stringify(options.questionId)}`,
    `task_id: ${JSON.stringify(options.taskId)}`,
    `ok: ${JSON.stringify(options.ok ? 'true' : 'false')}`,
    `outcome: ${JSON.stringify(options.outcome)}`,
    `worst_case_ms: ${String(options.worstCaseMs ?? 200)}`,
    ...(options.error === undefined ? [] : [`error: ${JSON.stringify(options.error)}`]),
    '---',
    '',
  ].join('\n')
}

async function startFakeWorker(dir: string): Promise<FakeWorker> {
  const requests: CancelRequest[] = []
  const queries: QueryRequest[] = []
  const decisions: ApprovalDecisionRequest[] = []
  const questionAnswers: QuestionAnswerRequest[] = []
  const handled = new Set<string>()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const worker: FakeWorker = {
    requests,
    queries,
    decisions,
    questionAnswers,
    answerTasks: true,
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

  const readDecision = async (name: string): Promise<ApprovalDecisionRequest> => {
    const content = await readFile(join(dir, name), 'utf8')
    return {
      name,
      content,
      approvalId: readQuoted(content, 'approval_id'),
      decision: readQuoted(content, 'decision'),
      taskId: readField(content, 'task_id') === undefined ? '' : readQuoted(content, 'task_id'),
      reason: readField(content, 'reason') === undefined ? '' : readQuoted(content, 'reason'),
    }
  }

  const readQuestionAnswer = async (name: string): Promise<QuestionAnswerRequest> => {
    const content = await readFile(join(dir, name), 'utf8')
    const body = readBody(content)
    let answers: readonly unknown[] = []
    if (body !== '') {
      try {
        const payload = JSON.parse(body) as { answers?: unknown }
        if (Array.isArray(payload.answers)) answers = payload.answers
      } catch {
        // A malformed body is the test's own business; the shape is still read.
      }
    }
    return {
      name,
      content,
      questionId: readQuoted(content, 'question_id'),
      action: readQuoted(content, 'action'),
      taskId: readField(content, 'task_id') === undefined ? '' : readQuoted(content, 'task_id'),
      reason: readField(content, 'reason') === undefined ? '' : readQuoted(content, 'reason'),
      answers,
    }
  }

  const readQuery = async (name: string): Promise<QueryRequest> => {
    const content = await readFile(join(dir, name), 'utf8')
    return {
      name,
      content,
      queryId: name.slice('query-'.length, -'.md'.length),
      kind: readField(content, 'kind') === undefined ? '' : readQuoted(content, 'kind'),
      target: readField(content, 'target') === undefined ? '' : readQuoted(content, 'target'),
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
      if (name.startsWith('cancel-ack-') || name.startsWith('approval-ack-') || name.startsWith('question-ack-')) continue
      if (name.startsWith('approval-decision-')) {
        handled.add(name)
        const request = await readDecision(name)
        decisions.push(request)
        const custom = worker.onDecision?.(request)
        if (custom === null) continue
        const ack = custom ?? approvalAck({
          approvalId: request.approvalId,
          taskId: request.taskId,
          ok: true,
          outcome: request.decision === 'allow' ? 'allowed' : 'rejected',
        })
        await publish(dir, `approval-ack-${request.approvalId}.md`, ack)
        continue
      }
      if (name.startsWith('question-answer-')) {
        handled.add(name)
        const request = await readQuestionAnswer(name)
        questionAnswers.push(request)
        const custom = worker.onQuestionAnswer?.(request)
        if (custom === null) continue
        const ack = custom ?? questionAck({
          questionId: request.questionId,
          taskId: request.taskId,
          ok: true,
          outcome: request.action === 'cancel' ? 'cancelled' : 'answered',
        })
        await publish(dir, `question-ack-${request.questionId}.md`, ack)
        continue
      }
      // A pending approval or question is the plugin's own file; this fake
      // worker has nothing to do with it.
      if (name.startsWith('approval-') || name.startsWith('question-')) continue
      handled.add(name)
      if (name.startsWith('query-')) {
        const request = await readQuery(name)
        queries.push(request)
        const answer = worker.onQuery?.(request)
        if (answer === undefined) await answerQuery(name)
        else await publish(dir, `answer-${request.queryId}.md`, answer)
      } else if (name.startsWith('task-')) {
        const taskId = readQuoted(await readFile(join(dir, name), 'utf8'), 'task_id')
        await worker.onTask?.(taskId)
        if (worker.answerTasks) await answerTask(name)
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

test('a checkpoint reports progress instead of killing the task, and exits 3', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.answerTasks = false
  worker.onQuery = request => request.kind === 'task'
    ? taskAnswer({
      queryId: request.queryId,
      target: request.target,
      state: 'running',
      progress: {
        session_id: 'session-cli-1',
        elapsed_sec: 12,
        last_activity_sec_ago: 3,
        tool_calls: 4,
        last_tool: 'run_command',
        window_sec: 1,
        omitted_entries: 0,
        recent: [{ at_sec: 10, text: 'Running the auth tests.' }],
        context_tokens: 48000,
        context_window: 128000,
        context_ratio: 0.375,
      },
    })
    : undefined
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'checkpoint-1',
      '--body', 'Long test-fix loop.',
      '--checkpoint', '0.5',
      '--probe-ms', '1000',
    ])
    assert.equal(res.code, 3, res.stderr)
    assert.match(res.stdout, /checkpoint: waited 0\.5s for result-checkpoint-1\.md/u)
    assert.match(res.stdout, /still running/u)
    assert.match(res.stdout, /NOT interrupted/u)
    assert.match(res.stdout, /tool_calls: 4 \(last: run_command\)/u)
    assert.match(res.stdout, /Running the auth tests\./u)
    assert.match(res.stdout, /context_tokens: 48000/u)
    assert.match(res.stdout, /context_window: 128000/u)
    assert.match(res.stdout, /context_ratio: 0\.375/u)
    assert.match(res.stdout, /wait checkpoint-1/u)
    assert.match(res.stdout, /cancel checkpoint-1 --reason/u)

    // No hard timeout was written, and the task was left for the worker.
    const written = await readFile(join(dir, 'task-checkpoint-1.md'), 'utf8')
    assert.equal(written.includes('timeout_sec'), false)
    assert.equal(await countFiles(dir, 'result-'), 0)
    assert.equal(await countFiles(dir, 'cancel-'), 0)
  } finally {
    await worker.stop()
  }
})

test('the checkpoint JSON carries the state and progress, and --wait-sec is its alias', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.answerTasks = false
  worker.onQuery = request => request.kind === 'task'
    ? taskAnswer({
      queryId: request.queryId,
      target: request.target,
      state: 'queued',
      progress: { session_id: null, elapsed_sec: 2, last_activity_sec_ago: 1, tool_calls: 0, last_tool: null, window_sec: 1, omitted_entries: 0, recent: [] },
    })
    : undefined
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'checkpoint-2',
      '--body', 'Still queued.',
      '--wait-sec', '0.5',
      '--probe-ms', '1000',
      '--json',
    ])
    assert.equal(res.code, 3, res.stderr)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      checkpoint: boolean
      stage: string
      taskId: string
      checkpointSec: number
      state: string
      progress: { tool_calls: number }
      queryId: string
    }
    assert.equal(parsed.ok, false)
    assert.equal(parsed.checkpoint, true)
    assert.equal(parsed.stage, 'checkpoint')
    assert.equal(parsed.taskId, 'checkpoint-2')
    assert.equal(parsed.checkpointSec, 0.5)
    assert.equal(parsed.state, 'queued')
    assert.equal(parsed.progress.tool_calls, 0)
    assert.match(parsed.queryId, /^q-/u)
  } finally {
    await worker.stop()
  }
})

test('a task that finishes at the checkpoint returns its result without another wait', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.answerTasks = false
  worker.onQuery = request => request.kind === 'task'
    ? taskAnswer({
      queryId: request.queryId,
      target: request.target,
      state: 'finished',
      result: {
        status: 'done',
        session_id: 'session-race',
        cwd: dir,
        duration_sec: 90,
        error: null,
      },
      body: 'Race summary: finished just in time.',
    })
    : undefined
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'checkpoint-3',
      '--body', 'Finish during the checkpoint.',
      '--checkpoint', '0.5',
      '--probe-ms', '1000',
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    const parsed = JSON.parse(res.stdout) as {
      status: string
      sessionId: string
      cwd: string
      durationSec: number
      body: string
    }
    assert.equal(parsed.status, 'done')
    assert.equal(parsed.sessionId, 'session-race')
    assert.equal(parsed.cwd, dir)
    assert.equal(parsed.durationSec, 90)
    assert.equal(parsed.body, 'Race summary: finished just in time.')
  } finally {
    await worker.stop()
  }
})

test('wait blocks for a dispatched task and reports done or error', async () => {
  const dir = await makeInbox()
  const port = new FakePort()
  const service = new InboxService({
    port,
    config: () => FAST_CONFIG,
    logger: { warn: () => {} },
  })
  await service.start(dir)
  try {
    const dispatched = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'wait-done-1',
      '--body', 'Finish it.',
      '--no-wait',
      '--json',
    ])
    assert.equal(dispatched.code, 0, dispatched.stderr)

    const done = await runCli(['wait', 'wait-done-1', '--dir', dir, '--checkpoint', '5', '--probe-ms', '1000'])
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /^status: done$/mu)
    assert.match(done.stdout, /Summary: all checks passed\./u)

    port.outcome = {
      kind: 'settled',
      text: 'It broke.',
      reason: { kind: 'error', error: { message: 'provider exploded', code: 'UNKNOWN' } },
    }
    const failedDispatch = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'wait-fail-1',
      '--body', 'Fail it.',
      '--no-wait',
      '--json',
    ])
    assert.equal(failedDispatch.code, 0, failedDispatch.stderr)

    const failed = await runCli(['wait', 'wait-fail-1', '--dir', dir, '--checkpoint', '5', '--probe-ms', '1000'])
    assert.equal(failed.code, 1, failed.stderr)
    assert.match(failed.stdout, /^status: error$/mu)
    assert.match(failed.stdout, /error: provider exploded/u)
  } finally {
    await service.stop()
  }
})

test('wait expires into a checkpoint report and leaves the turn running', async () => {
  const dir = await makeInbox()
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  port.emits.push(
    { kind: 'text', at: Date.now(), text: 'Still working through the tests.' },
    { kind: 'tool', at: Date.now(), name: 'read' },
  )
  const service = new InboxService({
    port,
    config: () => FAST_CONFIG,
    logger: { warn: () => {} },
  })
  await service.start(dir)
  try {
    const dispatched = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'wait-live-1',
      '--body', 'Take your time.',
      '--no-wait',
      '--json',
    ])
    assert.equal(dispatched.code, 0, dispatched.stderr)
    const deadline = Date.now() + 3000
    while (port.prompts.length === 0) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the task to be admitted')
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    const expired = await runCli(['wait', 'wait-live-1', '--dir', dir, '--checkpoint', '0.5', '--probe-ms', '1500'])
    assert.equal(expired.code, 3, expired.stderr)
    assert.match(expired.stdout, /still running/u)
    assert.match(expired.stdout, /tool_calls: 1 \(last: read\)/u)
    assert.match(expired.stdout, /Still working through the tests\./u)
    // The turn is untouched: the checkpoint never asks for a cancel.
    assert.equal(port.prompts.length, 1)
  } finally {
    held.resolve({ kind: 'settled', text: 'Finished after all.', reason: { kind: 'completed' } })
    await service.stop()
  }
})

test('passing both checkpoint spellings is refused before a task is written', async () => {
  const dir = await makeInbox()
  const res = await runCli([
    'dispatch',
    '--dir', dir,
    '--cwd', dir,
    '--checkpoint', '5',
    '--wait-sec', '5',
    '--body', 'Ambiguous.',
  ])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /same option/u)
  assert.equal((await readdir(dir)).some(name => name.startsWith('task-')), false)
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

/** One complete progress snapshot, as an approval request embeds it. */
function approvalProgress(): Record<string, unknown> {
  return {
    session_id: 'session-fake-1',
    elapsed_sec: 12,
    last_activity_sec_ago: 3,
    tool_calls: 4,
    last_tool: 'run_command',
    window_sec: 0,
    omitted_entries: 0,
    recent: [{ at_sec: 10, text: 'Applying the migration.' }],
    context_tokens: 48000,
    context_window: 128000,
    context_ratio: 0.375,
  }
}

/** One result file a fake worker publishes. */
function resultContent(taskId: string, status: 'done' | 'error', body: string, error?: string): string {
  return [
    '---',
    `task_id: ${JSON.stringify(taskId)}`,
    `status: ${JSON.stringify(status)}`,
    'session_id: "session-fake-1"',
    `cwd: "d:/code/p"`,
    'duration_sec: 2',
    ...(error === undefined ? [] : [`error: ${JSON.stringify(error)}`]),
    '---',
    '',
    body,
    '',
  ].join('\n')
}

test('dispatch wakes on a pending approval with its progress and exits 4', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.answerTasks = false
  worker.onTask = async (taskId) => {
    await publish(dir, `approval-${taskId}-abcdef.md`, approvalRequestContent({
      approvalId: `${taskId}-abcdef`,
      taskId,
      toolName: 'run_command',
      callId: 'call-7',
      reason: 'writes outside the workspace',
      displayReason: 'Write outside the workspace',
      toolArguments: '{"command":"npm run migrate"}',
      progress: approvalProgress(),
    }))
  }
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'approval-e2e',
      '--body', 'Run the migration.',
      '--checkpoint', '5',
    ])
    assert.equal(res.code, 4, res.stderr)
    assert.match(res.stdout, /approval required: approval-e2e-abcdef/u)
    assert.match(res.stdout, /tool_name: run_command/u)
    assert.match(res.stdout, /call_id: call-7/u)
    assert.match(res.stdout, /reason: writes outside the workspace/u)
    assert.match(res.stdout, /tool_arguments:\n\{"command":"npm run migrate"\}/u)
    assert.match(res.stdout, /progress: 12s elapsed, last sign of life 3s ago/u)
    assert.match(res.stdout, /tool_calls: 4 \(last: run_command\)/u)
    assert.match(res.stdout, /Applying the migration\./u)
    assert.match(res.stdout, /context_tokens: 48000/u)
    assert.match(res.stdout, /context_ratio: 0\.375/u)
    assert.match(res.stdout, /approve approval-e2e-abcdef --wait --checkpoint 5/u)
    assert.match(res.stdout, /reject approval-e2e-abcdef --wait --checkpoint 5/u)
    assert.match(res.stdout, /cancel approval-e2e --reason/u)
    // The request stays in place: the plugin withdraws it when the decision
    // arrives, not when a client merely reads it.
    assert.equal(await countFiles(dir, 'approval-decision-'), 0)
  } finally {
    await worker.stop()
  }
})

test('wait reports a pending approval as JSON with the embedded progress and exits 4', async () => {
  const dir = await makeInbox()
  await publish(dir, 'approval-wait-approval-abcdef.md', approvalRequestContent({
    approvalId: 'wait-approval-abcdef',
    taskId: 'wait-approval',
    reason: 'run_command needs a decision',
    progress: approvalProgress(),
  }))

  const res = await runCli(['wait', 'wait-approval', '--dir', dir, '--json'])
  assert.equal(res.code, 4, res.stderr)
  const parsed = JSON.parse(res.stdout) as {
    ok: boolean
    approvalRequired: boolean
    stage: string
    taskId: string
    approvalId: string
    approval: { toolName: string; reason: string }
    progress: { tool_calls: number; recent: { text: string }[] }
  }
  assert.equal(parsed.ok, false)
  assert.equal(parsed.approvalRequired, true)
  assert.equal(parsed.stage, 'approval')
  assert.equal(parsed.taskId, 'wait-approval')
  assert.equal(parsed.approvalId, 'wait-approval-abcdef')
  assert.equal(parsed.approval.toolName, 'run_command')
  assert.equal(parsed.approval.reason, 'run_command needs a decision')
  assert.equal(parsed.progress.tool_calls, 4)
  assert.deepEqual(parsed.progress.recent.map(sample => sample.text), ['Applying the migration.'])
})

test('approve --wait applies the decision and goes straight back to waiting for the task', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'approval-resume-1-abcdef.md', approvalRequestContent({
    approvalId: 'resume-1-abcdef',
    taskId: 'resume-1',
    progress: approvalProgress(),
  }))
  worker.onDecision = (request) => {
    setTimeout(() => {
      void publish(dir, 'result-resume-1.md', resultContent('resume-1', 'done', 'Migration applied and tests pass.'))
    }, 80)
    return approvalAck({
      approvalId: request.approvalId,
      taskId: request.taskId,
      ok: true,
      outcome: 'allowed',
    })
  }
  try {
    const res = await runCli([
      'approve', 'resume-1-abcdef',
      '--dir', dir,
      '--wait',
      '--checkpoint', '5',
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    const parsed = JSON.parse(res.stdout) as { status: string; body: string; taskId: string }
    assert.equal(parsed.status, 'done')
    assert.equal(parsed.taskId, 'resume-1')
    assert.equal(parsed.body, 'Migration applied and tests pass.')

    assert.equal(worker.decisions.length, 1)
    const decision = worker.decisions[0]
    assert.ok(decision)
    assert.equal(decision.decision, 'allow')
    assert.equal(readQuoted(decision.content, 'approval_id'), 'resume-1-abcdef')
    assert.equal(readQuoted(decision.content, 'task_id'), 'resume-1')
  } finally {
    await worker.stop()
  }
})

test('reject --wait denies the operation and still waits for the task', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'approval-resume-2-abcdef.md', approvalRequestContent({
    approvalId: 'resume-2-abcdef',
    taskId: 'resume-2',
  }))
  worker.onDecision = (request) => {
    setTimeout(() => {
      void publish(dir, 'result-resume-2.md', resultContent(
        'resume-2',
        'error',
        'The write was denied, so the migration could not run.',
        'permission rejected',
      ))
    }, 80)
    return approvalAck({
      approvalId: request.approvalId,
      taskId: request.taskId,
      ok: true,
      outcome: 'rejected',
    })
  }
  try {
    const res = await runCli([
      'reject', 'resume-2-abcdef',
      '--dir', dir,
      '--reason', 'out of scope',
      '--wait',
      '--checkpoint', '5',
    ])
    assert.equal(res.code, 1, res.stderr)
    assert.match(res.stdout, /approval rejected for task resume-2; continuing to wait/u)
    assert.match(res.stdout, /^status: error$/mu)
    assert.match(res.stdout, /error: permission rejected/u)
    assert.equal(worker.decisions[0]?.decision, 'reject')
    assert.equal(worker.decisions[0]?.reason, 'out of scope')
  } finally {
    await worker.stop()
  }
})

test('approve without --wait prints the receipt and exits 0', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'approval-solo-1-abcdef.md', approvalRequestContent({
    approvalId: 'solo-1-abcdef',
    taskId: 'solo-1',
  }))
  try {
    const res = await runCli(['approve', 'solo-1-abcdef', '--dir', dir, '--timeout', '5', '--json'])
    assert.equal(res.code, 0, res.stderr)
    const parsed = JSON.parse(res.stdout) as { ok: boolean; outcome: string; taskId: string; decision: string }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.outcome, 'allowed')
    assert.equal(parsed.taskId, 'solo-1')
    assert.equal(parsed.decision, 'allow')
    // No follow-up wait was requested, so no result was ever awaited.
    assert.equal(await countFiles(dir, 'result-'), 0)
  } finally {
    await worker.stop()
  }
})

test('an expired receipt is printed and never enters the follow-up wait', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'approval-expired-1-abcdef.md', approvalRequestContent({
    approvalId: 'expired-1-abcdef',
    taskId: 'expired-1',
  }))
  worker.onDecision = request => approvalAck({
    approvalId: request.approvalId,
    taskId: request.taskId,
    ok: false,
    outcome: 'expired',
    error: 'this approval is no longer pending',
  })
  try {
    const res = await runCli([
      'approve', 'expired-1-abcdef',
      '--dir', dir,
      '--wait',
      '--timeout', '5',
      '--json',
    ])
    assert.equal(res.code, 1, res.stderr)
    const parsed = JSON.parse(res.stdout) as { ok: boolean; outcome: string; error: string }
    assert.equal(parsed.ok, false)
    assert.equal(parsed.outcome, 'expired')
    assert.match(parsed.error, /no longer pending/u)
    assert.equal(await countFiles(dir, 'result-'), 0)
  } finally {
    await worker.stop()
  }
})

test('approve exits 3 when the receipt never arrives', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'approval-silent-1-abcdef.md', approvalRequestContent({
    approvalId: 'silent-1-abcdef',
    taskId: 'silent-1',
  }))
  worker.onDecision = () => null
  try {
    const res = await runCli(['approve', 'silent-1-abcdef', '--dir', dir, '--timeout', '0.3'])
    assert.equal(res.code, 3)
    assert.match(res.stderr, /Timed out waiting 0\.3s for approval-ack-silent-1-abcdef\.md/u)
    assert.equal(worker.decisions.length, 1, 'the decision was written before the wait')
  } finally {
    await worker.stop()
  }
})

test('approve refuses a reserved approval id before probing or writing anything', async () => {
  const dir = await makeInbox()
  const res = await runCli(['approve', 'decision-foo', '--dir', dir, '--probe-ms', '150'])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /valid <approval-id>/u)
  assert.equal(await countFiles(dir, 'approval-decision-'), 0)
})

test('dispatch wakes on a pending question with its progress and exits 5', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.answerTasks = false
  worker.onTask = async (taskId) => {
    await publish(dir, `question-${taskId}-abcdef.md`, questionRequestContent({
      questionId: `${taskId}-abcdef`,
      taskId,
      timed: true,
      callId: 'call-9',
      intent: 'plan-review',
      questions: [
        {
          id: 'scope',
          header: 'Scope',
          question: 'Which scope?',
          detail: 'The plan touches two packages.',
          options: [
            { label: 'Tool only', description: 'Edit one package' },
            { label: 'Everywhere', description: 'Edit both packages' },
          ],
          intent: { kind: 'plan-review', approve: 'Tool only' },
        },
        { id: 'notes', header: 'Notes', question: 'Anything else?', multiSelect: true },
      ],
      progress: approvalProgress(),
    }))
  }
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'ask-e2e',
      '--body', 'Ask before editing.',
      '--checkpoint', '5',
    ])
    assert.equal(res.code, 5, res.stderr)
    assert.match(res.stdout, /question required: ask-e2e-abcdef/u)
    assert.match(res.stdout, /task_id: ask-e2e/u)
    assert.match(res.stdout, /timed: true/u)
    assert.match(res.stdout, /question_count: 2/u)
    assert.match(res.stdout, /call_id: call-9/u)
    assert.match(res.stdout, /intent: plan-review/u)
    assert.match(res.stdout, /\[scope\]/u)
    assert.match(res.stdout, /header: Scope/u)
    assert.match(res.stdout, /question: Which scope\?/u)
    assert.match(res.stdout, /detail:/u)
    assert.match(res.stdout, /- Tool only — Edit one package/u)
    assert.match(res.stdout, /multi_select: true/u)
    assert.match(res.stdout, /progress: 12s elapsed, last sign of life 3s ago/u)
    assert.match(res.stdout, /Applying the migration\./u)
    assert.match(res.stdout, /answer ask-e2e-abcdef --select "<label>" --wait --checkpoint 5/u)
    assert.match(res.stdout, /answer ask-e2e-abcdef --answers-file answers\.json/u)
    assert.match(res.stdout, /answer ask-e2e-abcdef --cancel --reason/u)
    assert.match(res.stdout, /cancel ask-e2e --reason/u)
    assert.equal(await countFiles(dir, 'question-answer-'), 0)
  } finally {
    await worker.stop()
  }
})

test('wait reports a pending question as JSON with the whole batch and exits 5', async () => {
  const dir = await makeInbox()
  await publish(dir, 'question-wait-question-abcdef.md', questionRequestContent({
    questionId: 'wait-question-abcdef',
    taskId: 'wait-question',
    questions: [{ id: 'scope', question: 'Which scope?', options: [{ label: 'Tool only' }] }],
    progress: approvalProgress(),
  }))

  const res = await runCli(['wait', 'wait-question', '--dir', dir, '--json'])
  assert.equal(res.code, 5, res.stderr)
  const parsed = JSON.parse(res.stdout) as {
    ok: boolean
    questionRequired: boolean
    stage: string
    taskId: string
    questionId: string
    timed: boolean
    questions: { id: string; question: string; options: { label: string }[] }[]
    progress: { tool_calls: number; recent: { text: string }[] }
  }
  assert.equal(parsed.ok, false)
  assert.equal(parsed.questionRequired, true)
  assert.equal(parsed.stage, 'question')
  assert.equal(parsed.taskId, 'wait-question')
  assert.equal(parsed.questionId, 'wait-question-abcdef')
  assert.equal(parsed.timed, false)
  assert.equal(parsed.questions[0]?.id, 'scope')
  assert.equal(parsed.questions[0]?.question, 'Which scope?')
  assert.equal(parsed.questions[0]?.options[0]?.label, 'Tool only')
  assert.equal(parsed.progress.tool_calls, 4)
  assert.deepEqual(parsed.progress.recent.map(sample => sample.text), ['Applying the migration.'])
})

test('answer --select applies the answer and --wait resumes waiting for the task', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'question-resume-1-abcdef.md', questionRequestContent({
    questionId: 'resume-1-abcdef',
    taskId: 'resume-1',
    questions: [{ id: 'scope', question: 'Which scope?', options: [{ label: 'Tool only' }] }],
  }))
  worker.onQuestionAnswer = (request) => {
    setTimeout(() => {
      void publish(dir, 'result-resume-1.md', resultContent('resume-1', 'done', 'Edited the tool package.'))
    }, 80)
    return questionAck({
      questionId: request.questionId,
      taskId: request.taskId,
      ok: true,
      outcome: 'answered',
    })
  }
  try {
    const res = await runCli([
      'answer', 'resume-1-abcdef',
      '--dir', dir,
      '--select', 'Tool only',
      '--wait',
      '--checkpoint', '5',
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    const parsed = JSON.parse(res.stdout) as { status: string; body: string; taskId: string }
    assert.equal(parsed.status, 'done')
    assert.equal(parsed.taskId, 'resume-1')
    assert.equal(parsed.body, 'Edited the tool package.')

    assert.equal(worker.questionAnswers.length, 1)
    const request = worker.questionAnswers[0]
    assert.ok(request)
    assert.equal(request.questionId, 'resume-1-abcdef')
    assert.equal(request.action, 'answer')
    assert.equal(request.taskId, 'resume-1')
    assert.deepEqual(request.answers, [{ id: 'scope', selected: ['Tool only'] }])
  } finally {
    await worker.stop()
  }
})

test('answer --answers-json accepts a bare array and a wrapped batch', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'question-batch-1-abcdef.md', questionRequestContent({
    questionId: 'batch-1-abcdef',
    taskId: 'batch-1',
    questions: [
      { id: 'scope', question: 'Which scope?' },
      { id: 'notes', question: 'Anything else?' },
    ],
  }))
  try {
    const res = await runCli([
      'answer', 'batch-1-abcdef',
      '--dir', dir,
      '--answers-json', JSON.stringify([
        { id: 'scope', selected: ['Tool only'] },
        { id: 'notes', selected: [], custom: 'none' },
      ]),
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    const parsed = JSON.parse(res.stdout) as { ok: boolean; outcome: string; taskId: string }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.outcome, 'answered')
    assert.equal(parsed.taskId, 'batch-1')
    assert.deepEqual(worker.questionAnswers[0]?.answers, [
      { id: 'scope', selected: ['Tool only'] },
      { id: 'notes', selected: [], custom: 'none' },
    ])
  } finally {
    await worker.stop()
  }
})

test('answer --skip sends an empty selection and --cancel withdraws the question', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'question-skip-1-abcdef.md', questionRequestContent({
    questionId: 'skip-1-abcdef',
    taskId: 'skip-1',
    questions: [{ id: 'scope', question: 'Which scope?' }],
  }))
  await publish(dir, 'question-cancel-1-abcdef.md', questionRequestContent({
    questionId: 'cancel-1-abcdef',
    taskId: 'cancel-1',
    questions: [{ id: 'scope', question: 'Which scope?' }],
  }))
  try {
    const skipped = await runCli(['answer', 'skip-1-abcdef', '--dir', dir, '--skip', '--json'])
    assert.equal(skipped.code, 0, skipped.stderr)
    assert.deepEqual(worker.questionAnswers[0]?.answers, [{ id: 'scope', selected: [] }])
    assert.equal(worker.questionAnswers[0]?.action, 'answer')

    const cancelled = await runCli([
      'answer', 'cancel-1-abcdef',
      '--dir', dir,
      '--cancel',
      '--reason', 'the plan changed',
      '--json',
    ])
    assert.equal(cancelled.code, 0, cancelled.stderr)
    const parsed = JSON.parse(cancelled.stdout) as { ok: boolean; outcome: string; action: string }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.outcome, 'cancelled')
    assert.equal(parsed.action, 'cancel')
    assert.equal(worker.questionAnswers[1]?.action, 'cancel')
    assert.equal(worker.questionAnswers[1]?.reason, 'the plan changed')
  } finally {
    await worker.stop()
  }
})

test('answer refuses single-question flags for a multi-question request without writing anything', async () => {
  const dir = await makeInbox()
  await publish(dir, 'question-many-1-abcdef.md', questionRequestContent({
    questionId: 'many-1-abcdef',
    taskId: 'many-1',
    questions: [
      { id: 'scope', question: 'Which scope?' },
      { id: 'notes', question: 'Anything else?' },
    ],
  }))

  const res = await runCli(['answer', 'many-1-abcdef', '--dir', dir, '--select', 'Tool only'])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /exactly one question/u)
  assert.equal(await countFiles(dir, 'question-answer-'), 0)
})

test('answer refuses a reserved question id before probing or writing anything', async () => {
  const dir = await makeInbox()
  const res = await runCli(['answer', 'answer-foo', '--dir', dir, '--probe-ms', '150'])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /valid <question-id>/u)
  assert.equal(await countFiles(dir, 'question-answer-'), 0)
})

test('a refused answer exits 1 and says the question is still pending', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  await publish(dir, 'question-refused-1-abcdef.md', questionRequestContent({
    questionId: 'refused-1-abcdef',
    taskId: 'refused-1',
    questions: [
      { id: 'scope', question: 'Which scope?' },
      { id: 'notes', question: 'Anything else?' },
    ],
  }))
  worker.onQuestionAnswer = request => questionAck({
    questionId: request.questionId,
    taskId: request.taskId,
    ok: false,
    outcome: 'unknown',
    error: 'question "notes" is not answered; every question needs exactly one item',
  })
  try {
    const res = await runCli([
      'answer', 'refused-1-abcdef',
      '--dir', dir,
      '--answers-json', JSON.stringify([{ id: 'scope', selected: [] }]),
    ])
    assert.equal(res.code, 1, res.stderr)
    assert.match(res.stdout, /outcome: unknown/u)
    assert.match(res.stderr, /question "notes" is not answered/u)
    assert.match(res.stderr, /still pending/u)
  } finally {
    await worker.stop()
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

/** Build the answer document a worker writes for one `session` query. */
function sessionAnswer(options: {
  readonly queryId: string
  readonly target: string
  readonly status: string
  readonly contextTokens?: number
  readonly contextWindow?: number
  readonly contextRatio?: number
}): string {
  return [
    '---',
    'ok: "true"',
    'kind: "session"',
    `query_id: ${JSON.stringify(options.queryId)}`,
    `target: ${JSON.stringify(options.target)}`,
    'worst_case_ms: 200',
    '---',
    '',
    JSON.stringify({
      session_id: options.target,
      status: options.status,
      ...(options.contextTokens === undefined ? {} : { context_tokens: options.contextTokens }),
      ...(options.contextWindow === undefined ? {} : { context_window: options.contextWindow }),
      ...(options.contextRatio === undefined ? {} : { context_ratio: options.contextRatio }),
    }),
    '',
  ].join('\n')
}

test('session asks about one conversation and prints its state and context level', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.onQuery = request => request.kind === 'session'
    ? sessionAnswer({
      queryId: request.queryId,
      target: request.target,
      status: 'idle',
      contextTokens: 48000,
      contextWindow: 128000,
      contextRatio: 0.375,
    })
    : undefined
  try {
    const text = await runCli(['session', 'session-abc', '--dir', dir, '--probe-ms', '1000'])
    assert.equal(text.code, 0, text.stderr)
    assert.match(text.stdout, /^session_id: session-abc$/mu)
    assert.match(text.stdout, /^status: idle$/mu)
    assert.match(text.stdout, /^context_tokens: 48000$/mu)
    assert.match(text.stdout, /^context_window: 128000$/mu)
    assert.match(text.stdout, /^context_ratio: 0\.375$/mu)

    const json = await runCli(['session', 'session-abc', '--dir', dir, '--probe-ms', '1000', '--json'])
    assert.equal(json.code, 0, json.stderr)
    const parsed = JSON.parse(json.stdout) as {
      ok: boolean
      kind: string
      target: string
      payload: { session_id: string; status: string; context_tokens: number; context_ratio: number }
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.kind, 'session')
    assert.equal(parsed.target, 'session-abc')
    assert.equal(parsed.payload.status, 'idle')
    assert.equal(parsed.payload.context_tokens, 48000)
    assert.equal(parsed.payload.context_ratio, 0.375)

    // The answer is archived only when asked, exactly like every other read.
    const archived = await runCli(['session', 'session-cold', '--dir', dir, '--probe-ms', '1000', '--archive'])
    assert.equal(archived.code, 0, archived.stderr)
    assert.equal(await countFiles(join(dir, 'archive'), 'answer-'), 1)
  } finally {
    await worker.stop()
  }

  // The query that was written names the kind and the conversation verbatim.
  const sessionQuery = worker.queries.find(query => query.kind === 'session')
  assert.ok(sessionQuery !== undefined)
  assert.equal(readQuoted(sessionQuery.content, 'target'), 'session-abc')
})

test('session refuses an id-less invocation before writing a query', async () => {
  const dir = await makeInbox()
  const res = await runCli(['session', '--dir', dir])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /requires a <session-id>/u)
  assert.equal(await countFiles(dir, 'query-'), 0)
})

test('dispatch --compact records the request and refuses to compact a new conversation', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  try {
    const missing = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--compact',
      '--body', 'Continue the conversation.',
      '--json',
    ])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /--compact requires --session/u)
    assert.equal(await countFiles(dir, 'task-'), 0)

    const compact = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--session', 'session-c',
      '--compact',
      '--task-id', 'cli-compact-1',
      '--body', 'Continue the conversation.',
      '--no-wait',
      '--json',
    ])
    assert.equal(compact.code, 0, compact.stderr)
    const written = await readFile(join(dir, 'task-cli-compact-1.md'), 'utf8')
    assert.match(written, /^compact: true$/mu)
    const parsed = JSON.parse(compact.stdout) as { compact: boolean }
    assert.equal(parsed.compact, true)
  } finally {
    await worker.stop()
  }
})

test('a dispatched task keeps its frontmatter unchanged when --compact is absent', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  try {
    const res = await runCli([
      'dispatch',
      '--dir', dir,
      '--cwd', dir,
      '--task-id', 'cli-plain-1',
      '--body', 'Plain dispatch.',
      '--no-wait',
      '--json',
    ])
    assert.equal(res.code, 0, res.stderr)
    const written = await readFile(join(dir, 'task-cli-plain-1.md'), 'utf8')
    assert.equal(written.includes('compact:'), false)
  } finally {
    await worker.stop()
  }
})

test('wait prints the context level and compaction status a result carries', async () => {
  const dir = await makeInbox()
  await publish(dir, 'result-cli-ctx-1.md', [
    '---',
    'task_id: "cli-ctx-1"',
    'status: "done"',
    'session_id: "session-fake-1"',
    'cwd: "d:/code/p"',
    'duration_sec: 3',
    'context_tokens: 65000',
    'context_window: 128000',
    'context_ratio: 0.508',
    'compacted: true',
    '---',
    '',
    'Summary: context measured.',
    '',
  ].join('\n'))

  const text = await runCli(['wait', 'cli-ctx-1', '--dir', dir, '--checkpoint', '2'])
  assert.equal(text.code, 0, text.stderr)
  assert.match(text.stdout, /^context_tokens: 65000$/mu)
  assert.match(text.stdout, /^context_window: 128000$/mu)
  assert.match(text.stdout, /^context_ratio: 0\.508$/mu)
  assert.match(text.stdout, /^compacted: true$/mu)

  const json = await runCli(['wait', 'cli-ctx-1', '--dir', dir, '--checkpoint', '2', '--json'])
  assert.equal(json.code, 0, json.stderr)
  const parsed = JSON.parse(json.stdout) as {
    contextTokens: number
    contextWindow: number
    contextRatio: number
    compacted: boolean
  }
  assert.equal(parsed.contextTokens, 65000)
  assert.equal(parsed.contextWindow, 128000)
  assert.equal(parsed.contextRatio, 0.508)
  assert.equal(parsed.compacted, true)
})

test('a task query about a finished task prints its context level and compaction status', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.onQuery = request => request.kind === 'task'
    ? taskAnswer({
      queryId: request.queryId,
      target: request.target,
      state: 'finished',
      result: {
        status: 'done',
        session_id: 'session-fake-1',
        cwd: dir,
        duration_sec: 5,
        error: null,
        context_tokens: 12000,
        context_window: 64000,
        context_ratio: 0.188,
        compacted: false,
      },
      body: 'Summary: finished.',
    })
    : undefined
  try {
    const res = await runCli(['task', 'cli-ctx-2', '--dir', dir, '--probe-ms', '1000'])
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /^context_tokens: 12000$/mu)
    assert.match(res.stdout, /^context_window: 64000$/mu)
    assert.match(res.stdout, /^context_ratio: 0\.188$/mu)
    // `false` is a fact here — the backend found no safe range — not a missing field.
    assert.match(res.stdout, /^compacted: false$/mu)
  } finally {
    await worker.stop()
  }
})

test('a task query prints the stream phase and collapses a repeated tool trail', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.onQuery = request => request.kind === 'task'
    ? taskAnswer({
      queryId: request.queryId,
      target: request.target,
      state: 'running',
      progress: {
        session_id: 'session-cli-1',
        elapsed_sec: 240,
        last_activity_sec_ago: 1,
        phase: 'tool_running',
        last_stream_chunk_sec_ago: 1,
        tool_calls: 6,
        last_tool: 'git_status',
        recent_tools: [
          { at_sec: 10, name: 'read', hint: 'a.py' },
          { at_sec: 20, name: 'edit', hint: 'a.py' },
          { at_sec: 30, name: 'pwsh', hint: 'python -m unittest' },
          { at_sec: 40, name: 'pwsh', hint: 'python -m unittest' },
          { at_sec: 50, name: 'pwsh', hint: 'python -m unittest' },
          // No hint is a fact too: the call's target could not be read safely.
          { at_sec: 60, name: 'git_status' },
        ],
        turn_reasoning_tokens: 1200,
        turn_output_tokens: 340,
        window_sec: 300,
        omitted_entries: 0,
        recent: [{ at_sec: 200, text: 'Still fixing the parser.' }],
      },
    })
    : undefined
  try {
    const res = await runCli(['task', 'cli-progress-1', '--dir', dir, '--probe-ms', '1000'])
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /^phase: tool_running, last_chunk: 1s ago, reasoning_tokens: 1200, output_tokens: 340$/mu)
    assert.match(
      res.stdout,
      /^recent_tools: read\(a\.py\) -> edit\(a\.py\) -> pwsh\(python -m unittest\) x3 -> git_status$/mu,
    )
    // The classic lines are unchanged, so a reader that knew only those still works.
    assert.match(res.stdout, /^progress: 240s elapsed, last sign of life 1s ago$/mu)
    assert.match(res.stdout, /^tool_calls: 6 \(last: git_status\)$/mu)
    assert.match(res.stdout, /Still fixing the parser\./u)
  } finally {
    await worker.stop()
  }
})

test('progress from an older plugin prints the classic lines without the new fields', async () => {
  const dir = await makeInbox()
  const worker = await startFakeWorker(dir)
  worker.onQuery = request => request.kind === 'task'
    ? taskAnswer({
      queryId: request.queryId,
      target: request.target,
      state: 'running',
      progress: {
        session_id: 'session-cli-1',
        elapsed_sec: 12,
        last_activity_sec_ago: 3,
        tool_calls: 2,
        last_tool: 'read',
        window_sec: 300,
        omitted_entries: 0,
        recent: [{ at_sec: 10, text: 'Scanning the parser.' }],
      },
    })
    : undefined
  try {
    const old = await runCli(['task', 'cli-old-progress', '--dir', dir, '--probe-ms', '1000'])
    assert.equal(old.code, 0, old.stderr)
    assert.match(old.stdout, /^tool_calls: 2 \(last: read\)$/mu)
    assert.match(old.stdout, /Scanning the parser\./u)
    // A field the snapshot never reported gets no line, not a placeholder.
    assert.doesNotMatch(old.stdout, /^phase:/mu)
    assert.doesNotMatch(old.stdout, /^recent_tools:/mu)

    // A phase with no streamed chunk yet reads `none` rather than a fake age.
    worker.onQuery = request => request.kind === 'task'
      ? taskAnswer({
        queryId: request.queryId,
        target: request.target,
        state: 'running',
        progress: {
          session_id: 'session-cli-1',
          elapsed_sec: 4,
          last_activity_sec_ago: 4,
          phase: 'waiting_api',
          last_stream_chunk_sec_ago: null,
          tool_calls: 0,
          last_tool: null,
          recent_tools: [],
          window_sec: 300,
          omitted_entries: 0,
          recent: [],
        },
      })
      : undefined
    const waiting = await runCli(['task', 'cli-old-progress', '--dir', dir, '--probe-ms', '1000'])
    assert.equal(waiting.code, 0, waiting.stderr)
    assert.match(waiting.stdout, /^phase: waiting_api, last_chunk: none$/mu)
    // Token counts an older plugin omitted are absent, not reported as zero.
    assert.doesNotMatch(waiting.stdout, /reasoning_tokens:/u)
    assert.doesNotMatch(waiting.stdout, /output_tokens:/u)
    assert.doesNotMatch(waiting.stdout, /^recent_tools:/mu)
  } finally {
    await worker.stop()
  }
})
