/**
 * Loading the plugin: the ways a deployment can have the watcher running before
 * anyone types a command, and the silence when it opts out of all of them.
 *
 * Driven through `apply` rather than through the decision function, because the
 * failure this guards against is wiring: a correct answer that nobody acts on.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { InboxConfig, InboxConfigInput } from '../src/config.ts'
import { apply } from '../src/index.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

after(async () => {
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Configuration with every switch off. */
const BASE: InboxConfig = {
  inboxDir: '',
  autoWatch: false,
  archiveAfterHours: 0,
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 2000,
  maxProgressChars: 2000,
  sweepIntervalMs: 60_000,
}

/**
 * Wrap one configuration the way the loader hands it to `apply`.
 * @param overrides - fields to change.
 * @returns the editable wrapper per field.
 */
function configInput(overrides: Partial<InboxConfig> = {}): InboxConfigInput {
  const plain: InboxConfig = { ...BASE, ...overrides }
  return {
    inboxDir: { get: () => plain.inboxDir },
    autoWatch: { get: () => plain.autoWatch },
    archiveAfterHours: { get: () => plain.archiveAfterHours },
    forwardApprovals: { get: () => plain.forwardApprovals },
    forwardQuestions: { get: () => plain.forwardQuestions },
    maxResultChars: { get: () => plain.maxResultChars },
    maxProgressChars: { get: () => plain.maxProgressChars },
    sweepIntervalMs: { get: () => plain.sweepIntervalMs },
  } as unknown as InboxConfigInput
}

/** One plugin host, reduced to what `apply` touches. */
interface Host {
  /** Context handed to `apply`. */
  readonly ctx: Context
  /** Problems `apply` reported instead of throwing. */
  readonly warnings: string[]
  /** Release every effect, as an unload would. */
  dispose(): void
}

/**
 * Build a host that records effects instead of mounting a harness.
 * @returns the host.
 */
function host(): Host {
  const disposers: (() => void)[] = []
  const warnings: string[] = []
  const ctx = {
    logger: { warn: (message: string) => { warnings.push(message) } },
    effect: (body: () => () => void): (() => void) => {
      const disposer = body()
      disposers.push(disposer)
      return disposer
    },
    commands: { register: () => () => {} },
    agents: { get: () => undefined },
    get: () => undefined,
    on: () => () => {},
  } as unknown as Context
  return {
    ctx,
    warnings,
    dispose: () => {
      for (const disposer of disposers.reverse()) disposer()
    },
  }
}

/**
 * Create one scratch directory for a test.
 * @returns its absolute path.
 */
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-inbox-load-'))
  created.push(dir)
  return dir
}

/**
 * Wait until a directory exists.
 * @param path - directory to look for.
 * @param timeoutMs - how long to wait.
 */
async function waitForDir(path: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      if ((await stat(path)).isDirectory()) return
    } catch {
      // Not there yet; the watcher creates it as part of starting.
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Test whether a path exists.
 * @param path - path to look for.
 * @returns whether anything is there.
 */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    // Absence is the answer this helper reports, not a failure.
    return false
  }
}

/**
 * Run one body with some environment variables set, restoring them afterwards.
 * @param values - variables to set; `undefined` removes one for the body.
 * @param body - work to do while they are set.
 */
async function withEnv(values: Record<string, string | undefined>, body: () => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>()
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name])
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    await body()
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('a named directory is watched as soon as the plugin loads', async () => {
  const dir = join(await scratch(), 'inbox')
  const harness = host()
  apply(harness.ctx, configInput({ inboxDir: dir }))
  await waitForDir(dir)
  assert.deepEqual(harness.warnings, [])
  harness.dispose()
})

test('autoWatch watches the default directory without a command', async () => {
  const dir = join(await scratch(), 'inbox')
  await withEnv({ DSH_INBOX_DIR: dir }, async () => {
    const harness = host()
    apply(harness.ctx, configInput({ autoWatch: true }))
    await waitForDir(dir)
    harness.dispose()
  })
})

test('exporting DSH_INBOX_DIR is enough on its own', async () => {
  const dir = join(await scratch(), 'inbox')
  await withEnv({ DSH_INBOX_DIR: dir }, async () => {
    const harness = host()
    apply(harness.ctx, configInput())
    await waitForDir(dir)
    harness.dispose()
  })
})

test('a deployment that opts out and names no directory keeps the inbox untouched', async () => {
  const home = join(await scratch(), 'home')
  await withEnv({ DSH_INBOX_DIR: undefined, DSH_HOME: home }, async () => {
    const harness = host()
    // `autoWatch` is on by default, so inert at load has to be asked for.
    apply(harness.ctx, configInput({ autoWatch: false }))
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(await exists(join(home, 'inbox')), false)
    assert.deepEqual(harness.warnings, [])
    harness.dispose()
  })
})
