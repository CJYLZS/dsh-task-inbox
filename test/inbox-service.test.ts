/**
 * The worker end to end against a real directory and a fake port: what it picks
 * up, what it refuses, and what it leaves behind for the upstream agent.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InboxService } from '../src/inbox-service.ts'
import type { InboxConfig } from '../src/config.ts'
import type { RunOutcome, SessionPort, SessionStatus } from '../src/dispatch.ts'
import { splitFrontmatter } from '../src/protocol.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

after(async () => {
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Default configuration for these tests. */
const CONFIG: InboxConfig = { inboxDir: '', defaultTimeoutSec: 60, maxResultChars: 2000, sweepIntervalMs: 60_000 }

/** A port whose answers each test controls. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly prompts: { sessionId: string; prompt: string }[] = []
  readonly statuses = new Map<string, SessionStatus>()
  outcome: RunOutcome = { kind: 'settled', text: 'All done.', reason: { kind: 'completed' } }
  failWith: Error | undefined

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
   * @returns the outcome this fake was told to report.
   */
  async run(sessionId: string, prompt: string): Promise<RunOutcome> {
    this.prompts.push({ sessionId, prompt })
    if (this.failWith !== undefined) throw this.failWith
    return this.outcome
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
