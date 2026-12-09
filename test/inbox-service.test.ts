/**
 * The worker end to end against a real directory and a fake port: what it picks
 * up, what it refuses, and what it leaves behind for the upstream agent.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InboxService, answerBoundMs } from '../src/inbox-service.ts'
import type { InboxConfig } from '../src/config.ts'
import { CANCELLED_ABORT } from '../src/dispatch.ts'
import type {
  ApprovalAnswer,
  ApprovalRequestInfo,
  QuestionAnswerResult,
  QuestionRequestInfo,
  RunOutcome,
  RunOptions,
  SessionPort,
  SessionStatus,
} from '../src/dispatch.ts'
import type { ProgressEvent } from '../src/progress.ts'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from '../src/question.ts'
import { formatQuestionAnswer } from '../src/question.ts'
import type { ContextMeasurement } from '../src/measure.ts'
import { formatResult, splitFrontmatter } from '../src/protocol.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

after(async () => {
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Default configuration for these tests. */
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

/** A port whose answers each test controls. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly prompts: { sessionId: string; prompt: string }[] = []
  readonly statuses = new Map<string, SessionStatus>()
  /** Facts reported as soon as a turn starts, standing in for session events. */
  readonly emits: ProgressEvent[] = []
  outcome: RunOutcome = { kind: 'settled', text: 'All done.', reason: { kind: 'completed' } }
  failWith: Error | undefined
  /** When set, `run` waits on it so a test can hold one turn open. */
  gate: Promise<RunOutcome> | undefined
  /** Per-session gate, taking precedence over `gate` when present. */
  readonly gates = new Map<string, Promise<RunOutcome>>()
  /** When set, the run asks its approval forwarder before it settles. */
  approval:
    | {
      readonly toolName: string
      readonly callId?: string
      readonly reason?: string
      readonly displayReason?: string
      readonly toolArguments?: string
    }
    | undefined
  /** Every approval request this fake handed to the worker. */
  readonly approvalRequests: ApprovalRequestInfo[] = []
  /** The answers the worker gave back, in request order. */
  readonly approvalAnswers: ApprovalAnswer[] = []
  /** When set, the run asks its question forwarder before it settles. */
  question:
    | {
      readonly questions: readonly AskUserQuestionItem[]
      readonly callId?: string
      readonly timed?: boolean
    }
    | undefined
  /** Every question request this fake handed to the worker. */
  readonly questionRequests: QuestionRequestInfo[] = []
  /** The answers the worker gave back, in request order. */
  readonly questionAnswers: QuestionAnswerResult[] = []
  /** What `measure` reports for a finished task; `undefined` means no source. */
  measurement: ContextMeasurement | undefined
  /** What `liveContext` reports while a task runs; `undefined` means no source. */
  live: ContextMeasurement | undefined
  /** Sessions `measure` was asked about, in order. */
  readonly measured: string[] = []
  /** Whether each admitted turn asked for a pre-dispatch compaction. */
  readonly compactRequests: boolean[] = []
  /** When set, `measure` throws instead of answering. */
  measureThrows = false

  /**
   * @param sessionId - session identity.
   * @returns the status this fake was told to report.
   */
  status(sessionId: string): SessionStatus | undefined {
    return this.statuses.get(sessionId)
  }

  /**
   * @param cwd - directory the conversation is created in.
   * @returns a fixed new session id.
   */
  async create(cwd: string): Promise<string> {
    this.created.push(cwd)
    return 'session-new'
  }

  /**
   * @param sessionId - session prompted.
   * @param prompt - model-visible text.
   * @param options - wall clock and cancellation.
   * @returns the outcome this fake was told to report, or how the attempt was
   *   abandoned if the worker gave up on it first.
   */
  async run(sessionId: string, prompt: string, options: RunOptions): Promise<RunOutcome> {
    this.prompts.push({ sessionId, prompt })
    this.compactRequests.push(options.compact === true)
    for (const event of this.emits) options.onProgress(event)
    // Stand in for the host asking a permission question mid-turn: the run does
    // not continue until the worker's forwarder answers it.
    if (this.approval !== undefined && options.onApproval !== undefined) {
      const approvalAbort = new AbortController()
      const stop = (): void => { approvalAbort.abort() }
      if (options.signal.aborted) stop()
      else options.signal.addEventListener('abort', stop, { once: true })
      const info: ApprovalRequestInfo = {
        ...this.approval,
        signal: approvalAbort.signal,
      }
      this.approvalRequests.push(info)
      try {
        this.approvalAnswers.push(await options.onApproval(info))
      } finally {
        options.signal.removeEventListener('abort', stop)
      }
    }
    // The same shape for the model's own question: the run waits until the
    // worker's forwarder settles the batch.
    if (this.question !== undefined && options.onQuestion !== undefined) {
      const questionAbort = new AbortController()
      const stop = (): void => { questionAbort.abort() }
      if (options.signal.aborted) stop()
      else options.signal.addEventListener('abort', stop, { once: true })
      const info: QuestionRequestInfo = {
        ...this.question,
        signal: questionAbort.signal,
      }
      this.questionRequests.push(info)
      try {
        this.questionAnswers.push(await options.onQuestion(info))
      } finally {
        options.signal.removeEventListener('abort', stop)
      }
    }
    if (this.failWith !== undefined) throw this.failWith
    const gate = this.gates.get(sessionId) ?? this.gate
    if (gate === undefined) return this.outcome
    // A held turn ends when the worker stops waiting for it, reported the way
    // the real port reports it: the abort reason says which of the two it was.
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
    return Promise.race([gate, abandoned])
  }

  /**
   * @param sessionId - session asked about.
   * @returns the measurement this fake was told to report.
   */
  async measure(sessionId: string): Promise<ContextMeasurement | undefined> {
    this.measured.push(sessionId)
    if (this.measureThrows) throw new Error('measurement backend failed')
    return this.measurement
  }

  /**
   * @returns the live context level this fake was told to report.
   */
  liveContext(): ContextMeasurement | undefined {
    return this.live
  }
}

/** Problems a test collected instead of printing. */
const warnings: string[] = []

/**
 * Create one inbox directory for a test.
 * @returns the absolute path.
 */
async function inbox(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-inbox-'))
  created.push(dir)
  return dir
}

/**
 * Build a worker bound to one directory and fake port.
 * @param dir - inbox directory.
 * @param port - fake host.
 * @returns the started worker.
 */
async function worker(dir: string, port: FakePort): Promise<InboxService> {
  const service = new InboxService({
    port,
    config: () => CONFIG,
    logger: { warn: message => { warnings.push(message) } },
  })
  await service.start(dir)
  return service
}

/**
 * Wait for one file to appear.
 * @param path - file to watch.
 * @param timeoutMs - how long to wait.
 * @returns the contents.
 */
async function waitForFile(path: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
}

/**
 * Wait until one condition holds.
 * @param condition - predicate to poll; it may read the directory asynchronously.
 * @param timeoutMs - how long to wait.
 */
async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Read the JSON body of one answer file.
 * @param text - complete answer contents.
 * @returns the parsed payload.
 */
function bodyOf(text: string): unknown {
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false, 'answer must carry frontmatter')
  if ('ok' in block) throw new Error(block.error)
  return JSON.parse(block.body)
}

/**
 * Read the frontmatter of one result file.
 * @param text - complete result contents.
 * @returns its fields.
 */
function fieldsOf(text: string): ReadonlyMap<string, string> {
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false, 'result must carry frontmatter')
  if ('ok' in block) throw new Error(block.error)
  return block.fields
}

/** A `task` answer narrowed to the fields these tests read. */
interface LiveAnswer {
  readonly state: string
  readonly result?: {
    readonly status: string
    readonly session_id: string
    readonly context_tokens?: number
    readonly context_window?: number
    readonly context_ratio?: number
    readonly compacted?: boolean
  } | null
  readonly progress?: {
    readonly session_id: string | null
    readonly elapsed_sec: number
    readonly last_activity_sec_ago: number
    readonly tool_calls: number
    readonly last_tool: string | null
    readonly window_sec: number
    readonly omitted_entries: number
    readonly recent: readonly { readonly at_sec: number; readonly text: string }[]
    readonly context_tokens?: number
    readonly context_window?: number
    readonly context_ratio?: number
  }
}

test('a task already in the directory runs and reports the session that ran it', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-a1.md'), '---\ncwd: "d:/code/p"\nmode: "edit"\n---\n\nDo the thing.\n')
  const port = new FakePort()
  const service = await worker(dir, port)
  const result = await waitForFile(join(dir, 'result-a1.md'))

  assert.deepEqual(port.created, ['d:/code/p'])
  assert.equal(port.prompts[0]?.sessionId, 'session-new')
  const fields = fieldsOf(result)
  assert.equal(fields.get('task_id'), 'a1')
  assert.equal(fields.get('status'), 'done')
  assert.equal(fields.get('session_id'), 'session-new')
  assert.equal(fields.get('cwd'), 'd:/code/p')
  assert.match(result, /All done\./u)

  // The claim file is released once the result is published, so the next start
  // does not mistake a finished task for an interrupted one.
  assert.deepEqual(await readdir(dir), ['result-a1.md'])
  await service.stop()
})

test('a task naming a busy conversation fails fast with the reason', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-b1.md'), '---\ncwd: "d:/code/p"\nsession_id: "session-busy"\n---\n\nDo it.\n')
  const port = new FakePort()
  port.statuses.set('session-busy', 'running')
  const service = await worker(dir, port)
  const result = await waitForFile(join(dir, 'result-b1.md'))

  assert.deepEqual(port.prompts, [])
  const fields = fieldsOf(result)
  assert.equal(fields.get('status'), 'error')
  assert.equal(fields.get('error'), 'session-busy')
  assert.match(result, /already running another turn/u)
  await service.stop()
})

test('a task file that cannot be parsed reports the rejection as a result', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-bad.md'), '---\ncwd: "relative/path"\n---\n\nDo it.\n')
  const port = new FakePort()
  const service = await worker(dir, port)
  const result = await waitForFile(join(dir, 'result-bad.md'))

  assert.deepEqual(port.prompts, [])
  const fields = fieldsOf(result)
  assert.equal(fields.get('status'), 'error')
  assert.match(fields.get('error') ?? '', /must be absolute/u)
  await service.stop()
})

test('a task that already has a result is not run again', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-old.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  await writeFile(join(dir, 'result-old.md'), 'previous answer')
  const port = new FakePort()
  const service = await worker(dir, port)
  await new Promise(resolve => setTimeout(resolve, 120))

  assert.deepEqual(port.prompts, [])
  assert.deepEqual(await readdir(dir), ['result-old.md', 'task-old.md'])
  await service.stop()
})

test('a claim left by a previous process is reported as interrupted, not retried', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-stale.md.running'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  const service = await worker(dir, port)
  const result = await waitForFile(join(dir, 'result-stale.md'))

  assert.deepEqual(port.prompts, [])
  const fields = fieldsOf(result)
  assert.equal(fields.get('status'), 'error')
  assert.match(fields.get('error') ?? '', /interrupted by a harness restart/u)
  await service.stop()
})

test('a host failure becomes an error result instead of a silent hang', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-boom.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  port.failWith = new Error('no session controller in this composition')
  const service = await worker(dir, port)
  const result = await waitForFile(join(dir, 'result-boom.md'))

  const fields = fieldsOf(result)
  assert.equal(fields.get('status'), 'error')
  assert.match(fields.get('error') ?? '', /no session controller/u)
  await service.stop()
})

test('long model output is cut to the configured budget', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-long.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  port.outcome = { kind: 'settled', text: 'y'.repeat(5000), reason: { kind: 'completed' } }
  const service = await worker(dir, port)
  const result = await waitForFile(join(dir, 'result-long.md'))

  assert.match(result, /truncated/u)
  assert.ok(result.length < 5000)
  await service.stop()
})

test('two tasks run one after the other, in arrival order', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-1.md'), '---\ncwd: "d:/code/one"\n---\n\nFirst.\n')
  await writeFile(join(dir, 'task-2.md'), '---\ncwd: "d:/code/two"\n---\n\nSecond.\n')
  const port = new FakePort()
  const service = await worker(dir, port)
  await waitForFile(join(dir, 'result-1.md'))
  await waitForFile(join(dir, 'result-2.md'))

  assert.deepEqual(port.created, ['d:/code/one', 'd:/code/two'])
  await service.stop()
})

test('status reports what the worker is watching', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const service = new InboxService({
    port,
    config: () => CONFIG,
    logger: { warn: message => { warnings.push(message) } },
  })
  assert.equal(service.status().watching, false)
  await service.start(dir)
  const status = service.status()
  assert.equal(status.watching, true)
  assert.equal(status.dir, dir)
  assert.equal(status.running, undefined)
  await service.stop()
  assert.equal(service.status().watching, false)
  assert.equal(service.status().dir, undefined)
})

test('a query is answered while a task is still running', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-r1.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  // The answer must not wait for the turn: a task can hold a conversation for
  // minutes, and the whole point of a query is that it does not have to.
  await writeFile(join(dir, 'query-q1.md'), '---\nkind: "status"\n---\n')
  const answer = await waitForFile(join(dir, 'answer-q1.md'))

  assert.equal(service.status().running, 'r1')
  assert.deepEqual(bodyOf(answer), { dir, running: 'r1', queued: [], last: null })

  held.resolve({ kind: 'settled', text: 'All done.', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-r1.md'))
  await service.stop()
})

test('a task query tells queued, unseen, and finished apart', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-1.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-shared"\n---\n\nFirst.\n')
  await writeFile(join(dir, 'task-2.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-shared"\n---\n\nSecond.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(join(dir, 'query-q-queued.md'), '---\nkind: "task"\ntarget: "2"\n---\n')
  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'answer-q-queued.md'))), {
    state: 'queued',
    result: null,
    body: '',
  })

  await writeFile(join(dir, 'query-q-ghost.md'), '---\nkind: "task"\ntarget: "ghost"\n---\n')
  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'answer-q-ghost.md'))), {
    state: 'unknown',
    result: null,
    body: '',
  })

  held.resolve({ kind: 'settled', text: 'All done.', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-1.md'))
  await waitUntil(() => service.status().running === undefined)

  await writeFile(join(dir, 'query-q-done.md'), '---\nkind: "task"\ntarget: "1"\n---\n')
  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'answer-q-done.md'))), {
    state: 'finished',
    result: {
      status: 'done',
      session_id: 's-shared',
      cwd: 'd:/code/p',
      duration_sec: 0,
      error: null,
    },
    body: 'All done.',
  })
  await service.stop()
})

test('a task query reads a result this worker never published', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'result-old.md'), formatResult({
    taskId: 'old',
    status: 'error',
    sessionId: 'session-abc',
    cwd: 'd:/code/x',
    durationSec: 30,
    error: 'interrupted',
    body: 'Gave up.',
  }))
  const service = await worker(dir, new FakePort())
  await writeFile(join(dir, 'query-q-old.md'), '---\nkind: "task"\ntarget: "old"\n---\n')

  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'answer-q-old.md'))), {
    state: 'finished',
    result: {
      status: 'error',
      session_id: 'session-abc',
      cwd: 'd:/code/x',
      duration_sec: 30,
      error: 'interrupted',
    },
    body: 'Gave up.',
  })
  await service.stop()
})

test('a query this worker cannot read is answered with its reason', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'query-q-bad.md'), '---\nkind: "everything"\n---\n')
  const service = await worker(dir, new FakePort())
  const answer = await waitForFile(join(dir, 'answer-q-bad.md'))

  const fields = fieldsOf(answer)
  assert.equal(fields.get('ok'), 'false')
  assert.equal(fields.get('query_id'), 'q-bad')
  assert.match(fields.get('error') ?? '', /must be one of status \| task \| session/u)
  assert.deepEqual(bodyOf(answer), { error: fields.get('error') })
  await service.stop()
})

test('a query claimed by a previous process is answered, not reported', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'query-q-stale.md.running'), '---\nkind: "status"\n---\n')
  const service = await worker(dir, new FakePort())
  const answer = await waitForFile(join(dir, 'answer-q-stale.md'))

  assert.equal(fieldsOf(answer).get('ok'), 'true')
  assert.deepEqual(await readdir(dir), ['answer-q-stale.md'])
  assert.equal(service.status().answered, 1)
  await service.stop()
})

test('a query that already has an answer is not answered again', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'query-q-dup.md'), '---\nkind: "status"\n---\n')
  await writeFile(join(dir, 'answer-q-dup.md'), 'earlier answer')
  const service = await worker(dir, new FakePort())
  await new Promise(resolve => setTimeout(resolve, 150))

  assert.deepEqual(await readdir(dir), ['answer-q-dup.md', 'query-q-dup.md'])
  assert.equal(await readFile(join(dir, 'answer-q-dup.md'), 'utf8'), 'earlier answer')
  assert.equal(service.status().answered, 0)
  await service.stop()
})

test('the answer bound covers one scan, its debounce, and the publish retries', () => {
  assert.equal(answerBoundMs(1000), 1150)
  assert.ok(answerBoundMs(5000) > answerBoundMs(1000))
})

test('a task query answered while the task runs reports what the turn is doing', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-live.md'), '---\ncwd: "d:/code/p"\n---\n\nFind the regression.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  const started = Date.now()
  port.emits.push(
    { kind: 'text', at: started, text: 'Reading the retry loop first.' },
    { kind: 'tool', at: started, name: 'read' },
  )
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(
    join(dir, 'query-q-live.md'),
    '---\nkind: "task"\ntarget: "live"\nprogress_limit: 3\nprogress_window_sec: 600\n---\n',
  )
  const body = bodyOf(await waitForFile(join(dir, 'answer-q-live.md'))) as LiveAnswer

  assert.equal(body.state, 'running')
  const progress = body.progress
  assert.ok(progress !== undefined, 'a running task must carry progress')
  assert.equal(progress.session_id, 'session-new')
  assert.equal(progress.window_sec, 600)
  assert.equal(progress.tool_calls, 1)
  assert.equal(progress.last_tool, 'read')
  assert.deepEqual(progress.recent.map(sample => sample.text), ['Reading the retry loop first.'])
  assert.equal(progress.omitted_entries, 0)
  // No live measurement source, so the fields are absent rather than zero.
  assert.equal('context_tokens' in progress, false)

  held.resolve({ kind: 'settled', text: 'Found it.', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-live.md'))

  // Once the result exists there is nothing to watch, so the answer carries the
  // result and no progress: the buffer belonged to the attempt that just ended.
  await writeFile(join(dir, 'query-q-after.md'), '---\nkind: "task"\ntarget: "live"\n---\n')
  const after = bodyOf(await waitForFile(join(dir, 'answer-q-after.md'))) as LiveAnswer
  assert.equal(after.state, 'finished')
  assert.equal('progress' in after, false)
  await service.stop()
})

test('progress from a finished task never reaches the next one', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-one.md'), '---\ncwd: "d:/code/p"\n---\n\nFirst.\n')
  const port = new FakePort()
  const first = Promise.withResolvers<RunOutcome>()
  port.gate = first.promise
  port.emits.push({ kind: 'text', at: Date.now(), text: 'first task thinking' })
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)
  first.resolve({ kind: 'settled', text: 'done', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-one.md'))

  port.emits.length = 0
  port.emits.push({ kind: 'text', at: Date.now(), text: 'second task thinking' })
  const second = Promise.withResolvers<RunOutcome>()
  port.gate = second.promise
  await writeFile(join(dir, 'task-two.md'), '---\ncwd: "d:/code/p"\n---\n\nSecond.\n')
  await waitUntil(() => port.prompts.length === 2)

  await writeFile(join(dir, 'query-q-two.md'), '---\nkind: "task"\ntarget: "two"\n---\n')
  const body = bodyOf(await waitForFile(join(dir, 'answer-q-two.md'))) as LiveAnswer
  assert.deepEqual(body.progress?.recent.map(sample => sample.text), ['second task thinking'])
  assert.equal(body.progress?.tool_calls, 0)

  second.resolve({ kind: 'settled', text: 'done', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-two.md'))
  await service.stop()
})

test('a cancel for a queued task reports it and never runs it', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-1.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-shared"\n---\n\nFirst.\n')
  await writeFile(join(dir, 'task-2.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-shared"\n---\n\nSecond.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(join(dir, 'cancel-c1.md'), '---\ntarget: "2"\nreason: "superseded by user"\n---\n')
  const ack = await waitForFile(join(dir, 'cancel-ack-c1.md'))

  const fields = fieldsOf(ack)
  assert.equal(fields.get('ok'), 'true')
  assert.equal(fields.get('target'), '2')
  assert.equal(fields.get('worst_case_ms'), String(answerBoundMs(CONFIG.sweepIntervalMs)))
  assert.deepEqual(bodyOf(ack), { outcome: 'cancelled_queued' })

  // The result arrives without the task ever reaching the port: a queued task
  // that is cancelled is answered from the queue, not from a conversation.
  const result = await waitForFile(join(dir, 'result-2.md'))
  assert.equal(fieldsOf(result).get('status'), 'error')
  assert.equal(fieldsOf(result).get('error'), 'cancelled')
  assert.match(result, /before it started/u)
  // Nothing ran, so no conversation carries a cancelled turn to warn about.
  assert.equal(result.includes('unfinished cancelled turn'), false)
  assert.equal(port.prompts.length, 1)
  assert.equal(service.status().cancels, 1)

  held.resolve({ kind: 'settled', text: 'All done.', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-1.md'))
  await service.stop()
})

test('a cancel that arrives with its task in the same scan wins the claim', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-t.md'), '---\ncwd: "d:/code/p"\nmode: "edit"\n---\n\nDo it.\n')
  await writeFile(join(dir, 'cancel-c7.md'), '---\ntarget: "t"\n---\n')
  const port = new FakePort()
  const service = await worker(dir, port)

  // Cancels are acted on before the scan admits work, so a task written but not
  // yet claimed is still cancellable — and its result can echo what it named.
  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'cancel-ack-c7.md'))), {
    outcome: 'cancelled_queued',
  })
  const result = await waitForFile(join(dir, 'result-t.md'))
  assert.equal(fieldsOf(result).get('status'), 'error')
  assert.equal(fieldsOf(result).get('error'), 'cancelled')
  assert.equal(fieldsOf(result).get('cwd'), 'd:/code/p')
  assert.deepEqual(port.prompts, [])
  await service.stop()
})

test('a cancel for the running task stops its turn and says so', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-r.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(join(dir, 'cancel-c2.md'), '---\ntarget: "r"\n---\n')
  // The acknowledgement is published within one scan even though the turn has
  // not unwound yet: the upstream asked to stop, not to be told when it stopped.
  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'cancel-ack-c2.md'))), {
    outcome: 'cancelling_running',
  })

  const result = await waitForFile(join(dir, 'result-r.md'))
  assert.equal(fieldsOf(result).get('status'), 'error')
  assert.equal(fieldsOf(result).get('error'), 'cancelled')
  assert.match(result, /cancelled this task while it was running/u)
  await waitUntil(() => service.status().running === undefined)
  await service.stop()
})

test('a running cancel with no tool calls warns that the session holds a dead turn', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-rt0.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  port.gate = new Promise(() => {})
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(join(dir, 'cancel-ct0.md'), '---\ntarget: "rt0"\n---\n')
  const result = await waitForFile(join(dir, 'result-rt0.md'))
  assert.equal(fieldsOf(result).get('error'), 'cancelled')
  // Zero tool calls leaves only the prompt and an unfinished turn in the
  // conversation, so reusing it needs a fresh session or a compaction first.
  assert.match(result, /unfinished cancelled turn with 0 tool calls/u)
  assert.match(result, /remains in the session history/u)
  assert.match(result, /--compact/u)
  await waitUntil(() => service.status().running === undefined)
  await service.stop()
})

test('a running cancel after tool calls points at the tree and adds no session warning', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-rt1.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  port.gate = new Promise(() => {})
  port.emits.push({ kind: 'tool', at: Date.now(), name: 'read' })
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(join(dir, 'cancel-ct1.md'), '---\ntarget: "rt1"\n---\n')
  const result = await waitForFile(join(dir, 'result-rt1.md'))
  assert.equal(fieldsOf(result).get('error'), 'cancelled')
  assert.match(result, /inspect the tree/u)
  assert.equal(result.includes('unfinished cancelled turn'), false)
  assert.equal(result.includes('--compact'), false)
  await waitUntil(() => service.status().running === undefined)
  await service.stop()
})

test('a queued cancel repeats the upstream reason in the result', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-q1.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-shared"\n---\n\nFirst.\n')
  await writeFile(join(dir, 'task-q2.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-shared"\n---\n\nSecond.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(join(dir, 'cancel-cr1.md'), '---\ntarget: "q2"\nreason: "the plan changed"\n---\n')
  const result = await waitForFile(join(dir, 'result-q2.md'))
  assert.equal(fieldsOf(result).get('error'), 'cancelled')
  assert.match(result, /nothing ran/u)
  assert.match(result, /Reason: the plan changed/u)

  held.resolve({ kind: 'settled', text: 'All done.', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-q1.md'))
  await service.stop()
})

test('a cancel that stops a running turn repeats its reason in the result', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-r1.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  const service = await worker(dir, port)
  await waitUntil(() => port.prompts.length === 1)

  await writeFile(join(dir, 'cancel-cr2.md'), '---\ntarget: "r1"\nreason: "superseded by the user"\n---\n')
  const result = await waitForFile(join(dir, 'result-r1.md'))
  assert.equal(fieldsOf(result).get('error'), 'cancelled')
  assert.match(result, /cancelled this task while it was running/u)
  assert.match(result, /Reason: superseded by the user/u)
  await waitUntil(() => service.status().running === undefined)
  await service.stop()
})

test('a cancel for a task that already finished leaves its result alone', async () => {
  const dir = await inbox()
  const service = await worker(dir, new FakePort())
  await writeFile(join(dir, 'result-done.md'), 'previous answer')
  await writeFile(join(dir, 'cancel-c3.md'), '---\ntarget: "done"\n---\n')

  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'cancel-ack-c3.md'))), {
    outcome: 'already_finished',
  })
  assert.equal(await readFile(join(dir, 'result-done.md'), 'utf8'), 'previous answer')
  await service.stop()
})

test('a cancel for an id this worker never saw is acknowledged as unknown', async () => {
  const dir = await inbox()
  const service = await worker(dir, new FakePort())
  await writeFile(join(dir, 'cancel-c4.md'), '---\ntarget: "ghost"\n---\n')

  const ack = await waitForFile(join(dir, 'cancel-ack-c4.md'))
  assert.equal(fieldsOf(ack).get('ok'), 'true')
  assert.deepEqual(bodyOf(ack), { outcome: 'unknown' })
  await service.stop()
})

test('a cancel file that cannot be read is refused, not ignored', async () => {
  const dir = await inbox()
  const service = await worker(dir, new FakePort())
  await writeFile(join(dir, 'cancel-c5.md'), '---\nreason: "no target here"\n---\n')

  const ack = await waitForFile(join(dir, 'cancel-ack-c5.md'))
  const fields = fieldsOf(ack)
  assert.equal(fields.get('ok'), 'false')
  assert.match(fields.get('error') ?? '', /target is required/u)
  assert.deepEqual(bodyOf(ack), { outcome: 'unknown' })
  assert.deepEqual(await readdir(dir), ['cancel-ack-c5.md'])
  await service.stop()
})

test('a cancel that already has an acknowledgement is not acted on twice', async () => {
  const dir = await inbox()
  const service = await worker(dir, new FakePort())
  await writeFile(join(dir, 'cancel-c6.md'), '---\ntarget: "ghost"\n---\n')
  await writeFile(join(dir, 'cancel-ack-c6.md'), 'earlier acknowledgement')
  await new Promise(resolve => setTimeout(resolve, 150))

  assert.equal(await readFile(join(dir, 'cancel-ack-c6.md'), 'utf8'), 'earlier acknowledgement')
  assert.equal(service.status().cancels, 0)
  await service.stop()
})

test('archiving stays off unless a deployment asks for it', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'result-old.md'), 'x')
  const old = new Date(Date.now() - 100 * 3_600_000)
  await utimes(join(dir, 'result-old.md'), old, old)
  let settings: InboxConfig = CONFIG
  const service = new InboxService({
    port: new FakePort(),
    config: () => settings,
    logger: { warn: message => { warnings.push(message) } },
  })
  await service.start(dir)

  assert.equal(await service.archiveExpired(), 0)
  assert.deepEqual(await readdir(dir), ['result-old.md'])

  settings = { ...CONFIG, archiveAfterHours: 1 }
  assert.equal(await service.archiveExpired(), 1)
  assert.deepEqual(await readdir(dir), ['archive'])
  await service.stop()
})

test('tasks in the same repo but different sessions run concurrently', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const held1 = Promise.withResolvers<RunOutcome>()
  const held2 = Promise.withResolvers<RunOutcome>()
  port.gates.set('s-1', held1.promise)
  port.gates.set('s-2', held2.promise)

  await writeFile(join(dir, 'task-t1.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-1"\n---\n\nOne.\n')
  await writeFile(join(dir, 'task-t2.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-2"\n---\n\nTwo.\n')
  await writeFile(join(dir, 'task-t3.md'), '---\ncwd: "d:/code/p"\n---\n\nThree.\n')

  const service = await worker(dir, port)
  // t3 opens a new session with no gate, so it finishes even while t1 and t2 are still running.
  const r3 = await waitForFile(join(dir, 'result-t3.md'))
  assert.equal(fieldsOf(r3).get('status'), 'done')
  await waitUntil(() => service.status().runningIds.length === 2)

  assert.deepEqual(service.status().runningIds, ['t1', 't2'])
  assert.equal(service.status().running, 't1')
  assert.deepEqual(service.status().queuedIds, [])

  await writeFile(join(dir, 'query-q-multi.md'), '---\nkind: "status"\n---\n')
  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'answer-q-multi.md'))), {
    dir,
    running: 't1',
    running_ids: ['t1', 't2'],
    queued: [],
    last: { id: 't3', status: 'done' },
  })

  // Finish t2 before t1 to confirm independent completion.
  held2.resolve({ kind: 'settled', text: 'Two done.', reason: { kind: 'completed' } })
  const r2 = await waitForFile(join(dir, 'result-t2.md'))
  assert.equal(fieldsOf(r2).get('status'), 'done')
  await waitUntil(() => service.status().runningIds.length === 1)
  assert.deepEqual(service.status().runningIds, ['t1'])

  held1.resolve({ kind: 'settled', text: 'One done.', reason: { kind: 'completed' } })
  const r1 = await waitForFile(join(dir, 'result-t1.md'))
  assert.equal(fieldsOf(r1).get('status'), 'done')
  await waitUntil(() => service.status().runningIds.length === 0)
  await service.stop()
})

test('tasks targeting the same session_id queue serially behind each other', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gates.set('s-same', held.promise)

  await writeFile(join(dir, 'task-a.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-same"\n---\n\nFirst.\n')
  await writeFile(join(dir, 'task-b.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-same"\n---\n\nSecond.\n')
  const service = await worker(dir, port)

  await waitUntil(() => port.prompts.length === 1)
  assert.deepEqual(service.status().runningIds, ['a'])
  assert.deepEqual(service.status().queuedIds, ['b'])

  port.gates.delete('s-same')
  held.resolve({ kind: 'settled', text: 'First done.', reason: { kind: 'completed' } })
  await waitForFile(join(dir, 'result-a.md'))
  await waitForFile(join(dir, 'result-b.md'))
  assert.equal(port.prompts.length, 2)
  await waitUntil(() => service.status().runningIds.length === 0)
  await service.stop()
})

/** List the pending-approval files in one inbox. */
async function pendingApprovals(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.startsWith('approval-')
    && !name.startsWith('approval-decision-')
    && !name.startsWith('approval-ack-')
    && !name.includes('.tmp')
    && !name.endsWith('.running'))
}

/** Wait for one pending-approval file and return its name. */
async function waitForPendingApproval(dir: string): Promise<string> {
  const deadline = Date.now() + 3000
  for (;;) {
    const names = await pendingApprovals(dir)
    const name = names[0]
    if (name !== undefined) return name
    if (Date.now() > deadline) throw new Error('timed out waiting for a pending approval')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** Read the JSON body of one approval request. */
function approvalBody(text: string): {
  readonly approval_id: string
  readonly task_id: string
  readonly session_id: string
  readonly tool_name: string
  readonly call_id: string | null
  readonly reason: string | null
  readonly display_reason: string | null
  readonly tool_arguments: string | null
  readonly progress: {
    readonly tool_calls: number
    readonly last_tool: string | null
    readonly recent: readonly { readonly text: string }[]
  }
} {
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false, 'approval must carry frontmatter')
  if ('ok' in block) throw new Error(block.error)
  return JSON.parse(block.body)
}

/** List the pending-question files in one inbox. */
async function pendingQuestions(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.startsWith('question-')
    && !name.startsWith('question-answer-')
    && !name.startsWith('question-ack-')
    && !name.includes('.tmp')
    && !name.endsWith('.running'))
}

/** Wait for one pending-question file and return its name. */
async function waitForPendingQuestion(dir: string): Promise<string> {
  const deadline = Date.now() + 3000
  for (;;) {
    const names = await pendingQuestions(dir)
    const name = names[0]
    if (name !== undefined) return name
    if (Date.now() > deadline) throw new Error('timed out waiting for a pending question')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** Read the JSON body of one question request. */
function questionBody(text: string): {
  readonly question_id: string
  readonly task_id: string
  readonly session_id: string
  readonly call_id: string | null
  readonly timed: boolean
  readonly questions: readonly AskUserQuestionItem[]
  readonly progress: {
    readonly tool_calls: number
    readonly last_tool: string | null
    readonly recent: readonly { readonly text: string }[]
  }
} {
  const block = splitFrontmatter(text)
  assert.equal('ok' in block, false, 'question must carry frontmatter')
  if ('ok' in block) throw new Error(block.error)
  return JSON.parse(block.body)
}

/** One answer batch for the two-question request these tests use. */
const QUESTION_ANSWERS: AskUserQuestionAnswerItem[] = [
  { id: 'scope', selected: ['Tool only'] },
  { id: 'notes', selected: [], custom: 'none' },
]

test('a blocked task publishes an approval with its progress and tool arguments', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  port.emits.push(
    { kind: 'text', at: Date.now(), text: 'The migration needs a write outside the workspace.' },
    { kind: 'tool', at: Date.now(), name: 'run_command' },
  )
  port.approval = {
    toolName: 'run_command',
    callId: 'call-7',
    reason: 'writes outside the workspace',
    displayReason: 'Write outside the workspace',
    toolArguments: '{"command":"npm run migrate"}',
  }
  const service = await worker(dir, port)
  try {
    await writeFile(join(dir, 'task-blocked.md'), '---\ncwd: "d:/code/p"\nmode: "edit"\n---\n\nRun the migration.\n')
    await waitUntil(() => port.approvalRequests.length === 1)

    const name = await waitForPendingApproval(dir)
    assert.match(name, /^approval-blocked-[0-9a-f]{6}\.md$/u)
    const source = await readFile(join(dir, name), 'utf8')
    const fields = fieldsOf(source)
    assert.equal(fields.get('task_id'), 'blocked')
    assert.equal(fields.get('session_id'), 'session-new')
    assert.equal(fields.get('tool_name'), 'run_command')
    assert.equal(fields.get('call_id'), 'call-7')
    assert.equal(fields.get('reason'), 'writes outside the workspace')
    const body = approvalBody(source)
    assert.equal(body.tool_arguments, '{"command":"npm run migrate"}')
    assert.equal(body.display_reason, 'Write outside the workspace')
    assert.equal(body.progress.tool_calls, 1)
    assert.equal(body.progress.last_tool, 'run_command')
    assert.deepEqual(body.progress.recent.map(sample => sample.text), [
      'The migration needs a write outside the workspace.',
    ])

    // The blocked turn is visible as such: a task query says which approval it
    // is waiting on, so the orchestrator does not mistake it for a stall.
    await writeFile(join(dir, 'query-q-pending.md'), '---\nkind: "task"\ntarget: "blocked"\n---\n')
    const answer = bodyOf(await waitForFile(join(dir, 'answer-q-pending.md'))) as {
      readonly progress?: {
        readonly pending_approval?: { readonly approval_id: string; readonly tool_name: string; readonly reason: string | null }
      }
    }
    const approvalId = fields.get('approval_id') ?? ''
    assert.deepEqual(answer.progress?.pending_approval, {
      approval_id: approvalId,
      tool_name: 'run_command',
      reason: 'writes outside the workspace',
    })

    await writeFile(
      join(dir, `approval-decision-${approvalId}.md`),
      `---\napproval_id: ${JSON.stringify(approvalId)}\ndecision: "allow"\ntask_id: "blocked"\n---\n`,
    )
    const ack = await waitForFile(join(dir, `approval-ack-${approvalId}.md`))
    const ackFields = fieldsOf(ack)
    assert.equal(ackFields.get('ok'), 'true')
    assert.equal(ackFields.get('outcome'), 'allowed')
    assert.equal(ackFields.get('task_id'), 'blocked')
    assert.equal(await pendingApprovals(dir).then(names => names.length), 0)
    await waitUntil(() => port.approvalAnswers.length === 1)
    assert.equal(port.approvalAnswers[0], 'allowed-once')

    held.resolve({ kind: 'settled', text: 'Migration applied.', reason: { kind: 'completed' } })
    const result = await waitForFile(join(dir, 'result-blocked.md'))
    assert.equal(fieldsOf(result).get('status'), 'done')
  } finally {
    await service.stop()
  }
})

test('a rejection denies the operation and the turn keeps running', async () => {
  const dir = await inbox()
  const port = new FakePort()
  port.approval = { toolName: 'run_command', reason: 'needs network' }
  const service = await worker(dir, port)
  try {
    await writeFile(join(dir, 'task-reject-me.md'), '---\ncwd: "d:/code/p"\n---\n\nTry it.\n')
    await waitUntil(() => port.approvalRequests.length === 1)
    const name = await waitForPendingApproval(dir)
    const approvalId = fieldsOf(await readFile(join(dir, name), 'utf8')).get('approval_id') ?? ''
    await writeFile(
      join(dir, `approval-decision-${approvalId}.md`),
      `---\napproval_id: ${JSON.stringify(approvalId)}\ndecision: "reject"\nreason: "out of scope"\n---\n`,
    )
    const ack = await waitForFile(join(dir, `approval-ack-${approvalId}.md`))
    assert.equal(fieldsOf(ack).get('ok'), 'true')
    assert.equal(fieldsOf(ack).get('outcome'), 'rejected')
    await waitUntil(() => port.approvalAnswers.length === 1)
    assert.equal(port.approvalAnswers[0], 'rejected')
    const result = await waitForFile(join(dir, 'result-reject-me.md'))
    assert.equal(fieldsOf(result).get('status'), 'done')
  } finally {
    await service.stop()
  }
})

test('cancelling a task withdraws its pending approval', async () => {
  const dir = await inbox()
  const port = new FakePort()
  port.gate = new Promise(() => {})
  port.approval = { toolName: 'run_command' }
  const service = await worker(dir, port)
  try {
    await writeFile(join(dir, 'task-abandon.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
    await waitUntil(() => port.approvalRequests.length === 1)
    const name = await waitForPendingApproval(dir)
    const approvalId = fieldsOf(await readFile(join(dir, name), 'utf8')).get('approval_id') ?? ''

    await writeFile(join(dir, 'cancel-c-abandon.md'), '---\ntarget: "abandon"\nreason: "job changed"\n---\n')
    await waitForFile(join(dir, 'cancel-ack-c-abandon.md'))
    await waitUntil(() => port.approvalAnswers.length === 1)
    assert.equal(port.approvalAnswers[0], 'cancelled')
    const clearedBy = Date.now() + 3000
    while ((await pendingApprovals(dir)).length > 0 && Date.now() < clearedBy) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.deepEqual(await pendingApprovals(dir), [])

    // A decision that arrives after the withdrawal has nothing left to grant,
    // and still gets a receipt rather than silence.
    await writeFile(
      join(dir, `approval-decision-${approvalId}.md`),
      `---\napproval_id: ${JSON.stringify(approvalId)}\ndecision: "allow"\ntask_id: "abandon"\n---\n`,
    )
    const ack = await waitForFile(join(dir, `approval-ack-${approvalId}.md`))
    assert.equal(fieldsOf(ack).get('ok'), 'false')
    assert.equal(fieldsOf(ack).get('outcome'), 'expired')

    const result = await waitForFile(join(dir, 'result-abandon.md'))
    assert.equal(fieldsOf(result).get('error'), 'cancelled')
  } finally {
    await service.stop()
  }
})

test('forwardApprovals false delegates to the host and publishes nothing', async () => {
  const dir = await inbox()
  const port = new FakePort()
  port.approval = { toolName: 'run_command' }
  const settings: InboxConfig = { ...CONFIG, forwardApprovals: false }
  const service = new InboxService({ port, config: () => settings, logger: { warn: () => {} } })
  await service.start(dir)
  try {
    await writeFile(join(dir, 'task-delegate.md'), '---\ncwd: "d:/code/p"\n---\n\nAsk the GUI.\n')
    const result = await waitForFile(join(dir, 'result-delegate.md'))
    assert.equal(fieldsOf(result).get('status'), 'done')
    assert.deepEqual(port.approvalAnswers, ['delegate'])
    assert.deepEqual(await pendingApprovals(dir), [])
  } finally {
    await service.stop()
  }
})

test('a blocked task publishes a question with its batch and progress', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  port.emits.push(
    { kind: 'text', at: Date.now(), text: 'I need a scope before touching both packages.' },
    { kind: 'tool', at: Date.now(), name: 'ask_user_question' },
  )
  const questions: AskUserQuestionItem[] = [
    {
      id: 'scope',
      header: 'Scope',
      question: 'Which scope?',
      detail: 'The plan touches two packages.',
      options: [
        { label: 'Tool only', description: 'Edit one package' },
        { label: 'Everywhere', description: 'Edit both packages' },
      ],
      intent: { kind: 'plan-review', approve: 'Tool only', callId: 'call-9' },
    },
    { id: 'notes', header: 'Notes', question: 'Anything else?', multiSelect: true },
  ]
  port.question = { questions, callId: 'call-9', timed: true }
  const service = await worker(dir, port)
  try {
    await writeFile(join(dir, 'task-questioned.md'), '---\ncwd: "d:/code/p"\nmode: "edit"\n---\n\nAsk before editing.\n')
    await waitUntil(() => port.questionRequests.length === 1)

    const name = await waitForPendingQuestion(dir)
    assert.match(name, /^question-questioned-[0-9a-f]{6}\.md$/u)
    const source = await readFile(join(dir, name), 'utf8')
    const fields = fieldsOf(source)
    assert.equal(fields.get('task_id'), 'questioned')
    assert.equal(fields.get('session_id'), 'session-new')
    assert.equal(fields.get('question_count'), '2')
    assert.equal(fields.get('intent'), 'plan-review')
    assert.equal(fields.get('call_id'), 'call-9')
    assert.equal(fields.get('timed'), 'true')
    const body = questionBody(source)
    assert.deepEqual(body.questions, questions)
    assert.equal(body.progress.tool_calls, 1)
    assert.equal(body.progress.last_tool, 'ask_user_question')
    assert.deepEqual(body.progress.recent.map(sample => sample.text), [
      'I need a scope before touching both packages.',
    ])

    // The blocked turn is visible as such: a task query names the question it
    // is waiting on instead of looking like a stall.
    await writeFile(join(dir, 'query-q-question.md'), '---\nkind: "task"\ntarget: "questioned"\n---\n')
    const answer = bodyOf(await waitForFile(join(dir, 'answer-q-question.md'))) as {
      readonly progress?: {
        readonly pending_question?: {
          readonly question_id: string
          readonly question_count: number
          readonly first_question: string
          readonly intent: string | null
        }
      }
    }
    const questionId = fields.get('question_id') ?? ''
    assert.deepEqual(answer.progress?.pending_question, {
      question_id: questionId,
      question_count: 2,
      first_question: 'Which scope?',
      intent: 'plan-review',
    })

    await writeFile(
      join(dir, `question-answer-${questionId}.md`),
      formatQuestionAnswer({
        questionId,
        action: 'answer',
        taskId: 'questioned',
        answers: QUESTION_ANSWERS,
      }),
    )
    const ack = await waitForFile(join(dir, `question-ack-${questionId}.md`))
    const ackFields = fieldsOf(ack)
    assert.equal(ackFields.get('ok'), 'true')
    assert.equal(ackFields.get('outcome'), 'answered')
    assert.equal(ackFields.get('task_id'), 'questioned')
    assert.deepEqual(await pendingQuestions(dir), [])
    await waitUntil(() => port.questionAnswers.length === 1)
    assert.deepEqual(port.questionAnswers[0], { kind: 'answered', answers: QUESTION_ANSWERS })

    held.resolve({ kind: 'settled', text: 'Both packages edited.', reason: { kind: 'completed' } })
    const result = await waitForFile(join(dir, 'result-questioned.md'))
    assert.equal(fieldsOf(result).get('status'), 'done')
  } finally {
    await service.stop()
  }
})

test('an invalid answer is refused without withdrawing the pending question', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  port.question = {
    questions: [
      { id: 'scope', question: 'Which scope?' },
      { id: 'notes', question: 'Anything else?' },
    ],
  }
  const service = await worker(dir, port)
  try {
    await writeFile(join(dir, 'task-retry.md'), '---\ncwd: "d:/code/p"\n---\n\nAsk.\n')
    await waitUntil(() => port.questionRequests.length === 1)
    const name = await waitForPendingQuestion(dir)
    const questionId = fieldsOf(await readFile(join(dir, name), 'utf8')).get('question_id') ?? ''

    // Only one of the two questions is answered: the host would reject this, so
    // the worker refuses it and keeps the request answerable.
    await writeFile(
      join(dir, `question-answer-${questionId}.md`),
      formatQuestionAnswer({
        questionId,
        action: 'answer',
        taskId: 'retry',
        answers: [{ id: 'scope', selected: ['Tool only'] }],
      }),
    )
    const refused = await waitForFile(join(dir, `question-ack-${questionId}.md`))
    const refusedFields = fieldsOf(refused)
    assert.equal(refusedFields.get('ok'), 'false')
    assert.equal(refusedFields.get('outcome'), 'unknown')
    assert.match(refusedFields.get('error') ?? '', /"notes" is not answered/u)
    assert.deepEqual(await pendingQuestions(dir), [name])
    assert.equal(port.questionAnswers.length, 0)
    // The refused file is released, so the same id can be answered again.
    assert.equal((await readdir(dir)).some(entry => entry.startsWith('question-answer-')), false)

    await writeFile(
      join(dir, `question-answer-${questionId}.md`),
      formatQuestionAnswer({
        questionId,
        action: 'answer',
        taskId: 'retry',
        answers: QUESTION_ANSWERS,
      }),
    )
    await waitUntil(async () => {
      const text = await readFile(join(dir, `question-ack-${questionId}.md`), 'utf8').catch(() => undefined)
      return text !== undefined && fieldsOf(text).get('ok') === 'true'
    })
    await waitUntil(() => port.questionAnswers.length === 1)
    assert.deepEqual(port.questionAnswers[0], { kind: 'answered', answers: QUESTION_ANSWERS })
    assert.deepEqual(await pendingQuestions(dir), [])

    held.resolve({ kind: 'settled', text: 'Asked and answered.', reason: { kind: 'completed' } })
    await waitForFile(join(dir, 'result-retry.md'))
  } finally {
    await service.stop()
  }
})

test('a question answer can withdraw the question instead of answering it', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  port.question = { questions: [{ id: 'scope', question: 'Which scope?' }] }
  const service = await worker(dir, port)
  try {
    await writeFile(join(dir, 'task-withdraw.md'), '---\ncwd: "d:/code/p"\n---\n\nAsk.\n')
    await waitUntil(() => port.questionRequests.length === 1)
    const name = await waitForPendingQuestion(dir)
    const questionId = fieldsOf(await readFile(join(dir, name), 'utf8')).get('question_id') ?? ''

    await writeFile(
      join(dir, `question-answer-${questionId}.md`),
      formatQuestionAnswer({
        questionId,
        action: 'cancel',
        taskId: 'withdraw',
        reason: 'the plan changed',
      }),
    )
    const ack = await waitForFile(join(dir, `question-ack-${questionId}.md`))
    assert.equal(fieldsOf(ack).get('ok'), 'true')
    assert.equal(fieldsOf(ack).get('outcome'), 'cancelled')
    await waitUntil(() => port.questionAnswers.length === 1)
    assert.deepEqual(port.questionAnswers[0], { kind: 'cancelled', reason: 'the plan changed' })
    assert.deepEqual(await pendingQuestions(dir), [])

    held.resolve({ kind: 'settled', text: 'Carried on without the answer.', reason: { kind: 'completed' } })
    await waitForFile(join(dir, 'result-withdraw.md'))
  } finally {
    await service.stop()
  }
})

test('forwardQuestions false delegates to the host and publishes nothing', async () => {
  const dir = await inbox()
  const port = new FakePort()
  port.question = { questions: [{ id: 'scope', question: 'Which scope?' }] }
  const settings: InboxConfig = { ...CONFIG, forwardQuestions: false }
  const service = new InboxService({ port, config: () => settings, logger: { warn: () => {} } })
  await service.start(dir)
  try {
    await writeFile(join(dir, 'task-delegate-question.md'), '---\ncwd: "d:/code/p"\n---\n\nAsk the GUI.\n')
    const result = await waitForFile(join(dir, 'result-delegate-question.md'))
    assert.equal(fieldsOf(result).get('status'), 'done')
    assert.deepEqual(port.questionAnswers, [{ kind: 'delegate' }])
    assert.deepEqual(await pendingQuestions(dir), [])
  } finally {
    await service.stop()
  }
})

test('a restart clears a pending question it can no longer honour', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'question-stale-aaaaaa.md'), '---\ntask_id: "stale"\nquestion_count: 1\n---\n\n{"questions":[]}\n')
  await writeFile(join(dir, 'question-answer-stale-aaaaaa.md'), '---\naction: "cancel"\n---\n')
  await writeFile(join(dir, 'question-ack-other-bbbbbb.md'), 'earlier receipt')
  const service = await worker(dir, new FakePort())
  try {
    const names = await readdir(dir)
    assert.equal(names.some(name => name === 'question-stale-aaaaaa.md'), false)
    // The unapplied answer was acknowledged by the first scan (its question no
    // longer exists), and an existing receipt is left alone.
    assert.ok(names.includes('question-ack-stale-aaaaaa.md'))
    assert.ok(names.includes('question-ack-other-bbbbbb.md'))
  } finally {
    await service.stop()
  }
})

test('cancelling a task withdraws its pending question', async () => {
  const dir = await inbox()
  const port = new FakePort()
  port.gate = new Promise(() => {})
  port.question = { questions: [{ id: 'scope', question: 'Which scope?' }] }
  const service = await worker(dir, port)
  try {
    await writeFile(join(dir, 'task-abandon-question.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
    await waitUntil(() => port.questionRequests.length === 1)
    const name = await waitForPendingQuestion(dir)
    const questionId = fieldsOf(await readFile(join(dir, name), 'utf8')).get('question_id') ?? ''

    await writeFile(join(dir, 'cancel-c-abandon-question.md'), '---\ntarget: "abandon-question"\nreason: "job changed"\n---\n')
    await waitForFile(join(dir, 'cancel-ack-c-abandon-question.md'))
    await waitUntil(() => port.questionAnswers.length === 1)
    assert.deepEqual(port.questionAnswers[0], {
      kind: 'cancelled',
      reason: 'the question was withdrawn before it was answered',
    })
    const clearedBy = Date.now() + 3000
    while ((await pendingQuestions(dir)).length > 0 && Date.now() < clearedBy) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.deepEqual(await pendingQuestions(dir), [])

    // An answer that arrives after the withdrawal still gets a receipt rather
    // than silence, and it reads as expired because this worker published it.
    await writeFile(
      join(dir, `question-answer-${questionId}.md`),
      formatQuestionAnswer({
        questionId,
        action: 'answer',
        taskId: 'abandon-question',
        answers: [{ id: 'scope', selected: [] }],
      }),
    )
    const ack = await waitForFile(join(dir, `question-ack-${questionId}.md`))
    assert.equal(fieldsOf(ack).get('ok'), 'false')
    assert.equal(fieldsOf(ack).get('outcome'), 'expired')

    const result = await waitForFile(join(dir, 'result-abandon-question.md'))
    assert.equal(fieldsOf(result).get('error'), 'cancelled')
  } finally {
    await service.stop()
  }
})

test('a decision this worker cannot apply is acknowledged with its reason', async () => {
  const dir = await inbox()
  const service = await worker(dir, new FakePort())
  try {
    await writeFile(join(dir, 'approval-decision-ghost-x.md'), '---\ndecision: "maybe"\n---\n')
    const ack = await waitForFile(join(dir, 'approval-ack-ghost-x.md'))
    const fields = fieldsOf(ack)
    assert.equal(fields.get('ok'), 'false')
    assert.equal(fields.get('outcome'), 'unknown')
    assert.match(fields.get('error') ?? '', /must be one of allow \| reject/u)
  } finally {
    await service.stop()
  }
})

test('a restart clears a pending approval it can no longer honour', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'approval-stale-aaaaaa.md'), '---\ntask_id: "stale"\ntool_name: "read"\n---\n')
  await writeFile(join(dir, 'approval-decision-other-bbbbbb.md'), '---\ndecision: "allow"\n---\n')
  await writeFile(join(dir, 'approval-ack-other-bbbbbb.md'), 'earlier receipt')
  const service = await worker(dir, new FakePort())
  try {
    const names = await readdir(dir)
    assert.equal(names.some(name => name === 'approval-stale-aaaaaa.md'), false)
    // A decision and a receipt are not pending requests: recovery leaves them
    // for the ordinary scan, which acknowledges the unapplied decision.
    assert.ok(names.includes('approval-ack-other-bbbbbb.md'))
  } finally {
    await service.stop()
  }
})

test('cancelling one concurrent task leaves the other running task untouched', async () => {
  const dir = await inbox()
  const port = new FakePort()
  const held1 = Promise.withResolvers<RunOutcome>()
  const held2 = Promise.withResolvers<RunOutcome>()
  port.gates.set('s-1', held1.promise)
  port.gates.set('s-2', held2.promise)

  await writeFile(join(dir, 'task-1.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-1"\n---\n\nOne.\n')
  await writeFile(join(dir, 'task-2.md'), '---\ncwd: "d:/code/p"\nsession_id: "s-2"\n---\n\nTwo.\n')
  const service = await worker(dir, port)
  await waitUntil(() => service.status().runningIds.length === 2)

  await writeFile(join(dir, 'cancel-c1.md'), '---\ntarget: "1"\nreason: "drop one"\n---\n')
  const ack = await waitForFile(join(dir, 'cancel-ack-c1.md'))
  assert.deepEqual(bodyOf(ack), { outcome: 'cancelling_running' })

  const r1 = await waitForFile(join(dir, 'result-1.md'))
  assert.equal(fieldsOf(r1).get('status'), 'error')
  assert.equal(fieldsOf(r1).get('error'), 'cancelled')
  assert.match(r1, /Reason: drop one/u)
  assert.deepEqual(service.status().runningIds, ['2'])

  held2.resolve({ kind: 'settled', text: 'Two done.', reason: { kind: 'completed' } })
  const r2 = await waitForFile(join(dir, 'result-2.md'))
  assert.equal(fieldsOf(r2).get('status'), 'done')
  await waitUntil(() => service.status().runningIds.length === 0)
  await service.stop()
})

test('a finished task reports the session context level it measured', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-ctx.md'), '---\ncwd: "d:/code/p"\nsession_id: "session-ctx"\n---\n\nDo it.\n')
  const port = new FakePort()
  port.measurement = { contextTokens: 12345, contextWindow: 200000 }
  const service = await worker(dir, port)
  try {
    const result = await waitForFile(join(dir, 'result-ctx.md'))
    const fields = fieldsOf(result)
    assert.equal(fields.get('context_tokens'), '12345')
    assert.equal(fields.get('context_window'), '200000')
    assert.equal(fields.get('context_ratio'), '0.062')
    // The measurement is of the conversation that just ran, not of anything else.
    assert.deepEqual(port.measured, ['session-ctx'])

    // The same numbers travel in a `task` answer, so an orchestrator that lost
    // the result file can still decide whether the next dispatch needs a compaction.
    await writeFile(join(dir, 'query-q-ctx.md'), '---\nkind: "task"\ntarget: "ctx"\n---\n')
    const body = bodyOf(await waitForFile(join(dir, 'answer-q-ctx.md'))) as LiveAnswer
    assert.equal(body.state, 'finished')
    assert.equal(body.result?.context_tokens, 12345)
    assert.equal(body.result?.context_window, 200000)
    assert.equal(body.result?.context_ratio, 0.062)
  } finally {
    await service.stop()
  }
})

test('a deployment with no measurement source writes no context fields at all', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-nomeasure.md'), '---\ncwd: "d:/code/p"\n---\n\nDo it.\n')
  const port = new FakePort()
  port.measureThrows = true
  const service = await worker(dir, port)
  try {
    const result = await waitForFile(join(dir, 'result-nomeasure.md'))
    assert.equal(fieldsOf(result).get('status'), 'done')
    // A measurement that throws loses a number, never the result: the upstream
    // is blocked on this file.
    for (const key of ['context_tokens', 'context_window', 'context_ratio', 'compacted']) {
      assert.equal(fieldsOf(result).get(key), undefined, key)
    }
  } finally {
    await service.stop()
  }
})

test('a compact task records whether the compaction actually ran', async () => {
  for (const ran of [true, false]) {
    const dir = await inbox()
    const port = new FakePort()
    port.outcome = { kind: 'settled', text: 'Compacted run.', reason: { kind: 'completed' }, compacted: ran }
    const service = await worker(dir, port)
    try {
      await writeFile(
        join(dir, 'task-c.md'),
        '---\ncwd: "d:/code/p"\nsession_id: "session-c"\ncompact: true\n---\n\nContinue.\n',
      )
      const result = await waitForFile(join(dir, 'result-c.md'))
      assert.equal(fieldsOf(result).get('status'), 'done')
      assert.equal(fieldsOf(result).get('compacted'), String(ran))
      // The request reached the port, which is what actually compacts.
      assert.deepEqual(port.compactRequests, [true])
    } finally {
      await service.stop()
    }
  }
})

test('a compact task without a session is refused before any conversation is opened', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-nosession.md'), '---\ncwd: "d:/code/p"\ncompact: true\n---\n\nContinue.\n')
  const port = new FakePort()
  const service = await worker(dir, port)
  try {
    const result = await waitForFile(join(dir, 'result-nosession.md'))
    const fields = fieldsOf(result)
    assert.equal(fields.get('status'), 'error')
    assert.match(fields.get('error') ?? '', /no history to compact/u)
    assert.deepEqual(port.created, [])
    assert.deepEqual(port.prompts, [])
  } finally {
    await service.stop()
  }
})

test('a running task query reports the live context level', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-live-ctx.md'), '---\ncwd: "d:/code/p"\n---\n\nLong job.\n')
  const port = new FakePort()
  const held = Promise.withResolvers<RunOutcome>()
  port.gate = held.promise
  port.live = { contextTokens: 64000, contextWindow: 128000 }
  const service = await worker(dir, port)
  try {
    await waitUntil(() => port.prompts.length === 1)
    await writeFile(join(dir, 'query-q-live-ctx.md'), '---\nkind: "task"\ntarget: "live-ctx"\n---\n')
    const body = bodyOf(await waitForFile(join(dir, 'answer-q-live-ctx.md'))) as LiveAnswer
    assert.equal(body.state, 'running')
    assert.equal(body.progress?.context_tokens, 64000)
    assert.equal(body.progress?.context_window, 128000)
    assert.equal(body.progress?.context_ratio, 0.5)
  } finally {
    held.resolve({ kind: 'settled', text: 'Done.', reason: { kind: 'completed' } })
    await service.stop()
  }
})

test('a session query reports idle, running, and cold without waking the conversation', async () => {
  const dir = await inbox()
  const port = new FakePort()
  port.statuses.set('session-idle', 'idle')
  port.statuses.set('session-running', 'running')
  port.measurement = { contextTokens: 64000, contextWindow: 128000 }
  const service = await worker(dir, port)
  try {
    const cases = [
      ['session-idle', 'idle'],
      ['session-running', 'running'],
      ['session-cold', 'cold'],
    ] as const
    for (const [sessionId, expected] of cases) {
      const queryId = `q-${sessionId}`
      await writeFile(join(dir, `query-${queryId}.md`), `---\nkind: "session"\ntarget: ${JSON.stringify(sessionId)}\n---\n`)
      const answer = await waitForFile(join(dir, `answer-${queryId}.md`))
      assert.equal(fieldsOf(answer).get('kind'), 'session')
      assert.equal(fieldsOf(answer).get('target'), sessionId)
      assert.deepEqual(bodyOf(answer), {
        session_id: sessionId,
        status: expected,
        context_tokens: 64000,
        context_window: 128000,
        context_ratio: 0.5,
      })
    }
    // The same read answers every case, including the cold one: nothing was woken.
    assert.deepEqual(port.measured, ['session-idle', 'session-running', 'session-cold'])
  } finally {
    await service.stop()
  }
})

test('a session query without a target is refused with a reason the client can act on', async () => {
  const dir = await inbox()
  const service = await worker(dir, new FakePort())
  try {
    await writeFile(join(dir, 'query-q-empty-session.md'), '---\nkind: "session"\n---\n')
    const answer = await waitForFile(join(dir, 'answer-q-empty-session.md'))
    const fields = fieldsOf(answer)
    assert.equal(fields.get('ok'), 'false')
    assert.equal(fields.get('kind'), '')
    assert.match(fields.get('error') ?? '', /target is required for a "session" query/u)
  } finally {
    await service.stop()
  }
})
