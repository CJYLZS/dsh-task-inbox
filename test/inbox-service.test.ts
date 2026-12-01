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
import type { RunOutcome, RunOptions, SessionPort, SessionStatus } from '../src/dispatch.ts'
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
  defaultTimeoutSec: 60,
  maxResultChars: 2000,
  sweepIntervalMs: 60_000,
}

/** A port whose answers each test controls. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly prompts: { sessionId: string; prompt: string }[] = []
  readonly statuses = new Map<string, SessionStatus>()
  outcome: RunOutcome = { kind: 'settled', text: 'All done.', reason: { kind: 'completed' } }
  failWith: Error | undefined
  /** When set, `run` waits on it so a test can hold one turn open. */
  gate: Promise<RunOutcome> | undefined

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
    if (this.failWith !== undefined) throw this.failWith
    if (this.gate === undefined) return this.outcome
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
    return Promise.race([this.gate, abandoned])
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
 * @param condition - predicate to poll.
 * @param timeoutMs - how long to wait.
 */
async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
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
  await writeFile(join(dir, 'task-1.md'), '---\ncwd: "d:/code/p"\n---\n\nFirst.\n')
  await writeFile(join(dir, 'task-2.md'), '---\ncwd: "d:/code/p"\n---\n\nSecond.\n')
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
      session_id: 'session-new',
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
    status: 'timeout',
    sessionId: 'session-abc',
    cwd: 'd:/code/x',
    durationSec: 30,
    error: 'timeout',
    body: 'Gave up.',
  }))
  const service = await worker(dir, new FakePort())
  await writeFile(join(dir, 'query-q-old.md'), '---\nkind: "task"\ntarget: "old"\n---\n')

  assert.deepEqual(bodyOf(await waitForFile(join(dir, 'answer-q-old.md'))), {
    state: 'finished',
    result: {
      status: 'timeout',
      session_id: 'session-abc',
      cwd: 'd:/code/x',
      duration_sec: 30,
      error: 'timeout',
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
  assert.match(fields.get('error') ?? '', /must be one of status \| task/u)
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

test('a cancel for a queued task reports it and never runs it', async () => {
  const dir = await inbox()
  await writeFile(join(dir, 'task-1.md'), '---\ncwd: "d:/code/p"\n---\n\nFirst.\n')
  await writeFile(join(dir, 'task-2.md'), '---\ncwd: "d:/code/p"\n---\n\nSecond.\n')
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
