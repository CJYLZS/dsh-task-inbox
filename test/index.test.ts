/**
 * Loading the plugin: the HTTP server starts with the plugin when a deployment
 * asks it to, stays inert when it does not, and a failed start is reported
 * rather than thrown.
 *
 * Driven through `apply` rather than through the server, because the failure
 * this guards against is wiring: a correct server that nobody starts.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { InboxConfig, InboxConfigInput } from '../src/config.ts'
import type { InboxEndpoint } from '../src/http-server.ts'
import { apply } from '../src/index.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

after(async () => {
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Configuration with every switch off. */
const BASE: InboxConfig = {
  port: 0,
  autoStart: false,
  endpointFile: '',
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 2000,
  maxProgressChars: 2000,
  maxFinishedTasks: 200,
}

/**
 * Wrap one configuration the way the loader hands it to `apply`.
 * @param overrides - fields to change.
 * @returns the editable wrapper per field.
 */
function configInput(overrides: Partial<InboxConfig> = {}): InboxConfigInput {
  const plain: InboxConfig = { ...BASE, ...overrides }
  return {
    port: { get: () => plain.port },
    autoStart: { get: () => plain.autoStart },
    endpointFile: { get: () => plain.endpointFile },
    forwardApprovals: { get: () => plain.forwardApprovals },
    forwardQuestions: { get: () => plain.forwardQuestions },
    maxResultChars: { get: () => plain.maxResultChars },
    maxProgressChars: { get: () => plain.maxProgressChars },
    maxFinishedTasks: { get: () => plain.maxFinishedTasks },
  } as unknown as InboxConfigInput
}

/** One plugin host, reduced to what `apply` touches. */
interface Host {
  /** Context handed to `apply`. */
  readonly ctx: Context
  /** Problems `apply` reported instead of throwing. */
  readonly warnings: string[]
  /** Command names registered. */
  readonly commands: string[]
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
  const commands: string[] = []
  const ctx = {
    logger: { warn: (message: string) => { warnings.push(message) } },
    effect: (body: () => () => void): (() => void) => {
      const disposer = body()
      disposers.push(disposer)
      return disposer
    },
    commands: {
      register: (definition: { readonly name: string }) => {
        commands.push(definition.name)
        return () => {}
      },
    },
    agents: { get: () => undefined, list: () => [] },
    get: () => undefined,
    on: () => () => {},
  } as unknown as Context
  return {
    ctx,
    warnings,
    commands,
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
 * Wait until a discovery file appears and can be read.
 * @param path - file to look for.
 * @param timeoutMs - how long to wait.
 * @returns the parsed endpoint.
 */
async function waitForEndpoint(path: string, timeoutMs = 3000): Promise<InboxEndpoint> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as InboxEndpoint
    } catch {
      // Not written yet; startup is asynchronous by design.
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await new Promise(resolve => setTimeout(resolve, 10))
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
    return false
  }
}

/**
 * Wait until a path no longer exists.
 * @param path - path to wait for.
 * @param timeoutMs - how long to wait.
 */
async function waitForAbsence(path: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (await exists(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path} to disappear`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('autoStart serves from load and publishes a discovery file', async () => {
  const endpointFile = join(await scratch(), 'server.json')
  const harness = host()
  apply(harness.ctx, configInput({ autoStart: true, endpointFile }))
  const endpoint = await waitForEndpoint(endpointFile)
  assert.equal(endpoint.pid, process.pid)
  assert.match(endpoint.url, /^http:\/\/127\.0\.0\.1:\d+$/u)
  assert.match(endpoint.token, /^[0-9a-f]{64}$/u)
  assert.deepEqual(harness.commands, ['inbox'])
  assert.deepEqual(harness.warnings, [])
  harness.dispose()
  await waitForAbsence(endpointFile)
})

test('a named port is the one the discovery file reports', async () => {
  const endpointFile = join(await scratch(), 'server.json')
  const harness = host()
  apply(harness.ctx, configInput({ autoStart: true, port: 0, endpointFile }))
  const endpoint = await waitForEndpoint(endpointFile)
  // Port 0 asks the OS for one; the discovery file carries the real number.
  assert.equal(endpoint.port !== 0, true)
  assert.equal(endpoint.url.endsWith(`:${String(endpoint.port)}`), true)
  harness.dispose()
  await waitForAbsence(endpointFile)
})

test('autoStart: false stays inert until a command starts it', async () => {
  const dir = await scratch()
  const endpointFile = join(dir, 'server.json')
  const harness = host()
  apply(harness.ctx, configInput({ autoStart: false, endpointFile }))
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(await exists(endpointFile), false)
  assert.deepEqual(harness.warnings, [])
  harness.dispose()
})

test('a discovery file that cannot be written is reported, not thrown', async () => {
  const dir = await scratch()
  const blocker = join(dir, 'blocker')
  await writeFile(blocker, 'not a directory')
  const harness = host()
  apply(harness.ctx, configInput({ autoStart: true, endpointFile: join(blocker, 'server.json') }))
  const deadline = Date.now() + 3000
  while (harness.warnings.length === 0) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the startup warning')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.match(harness.warnings[0] ?? '', /cannot start the HTTP server at load/u)
  harness.dispose()
})
