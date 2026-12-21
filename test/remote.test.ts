/**
 * Remote targets, exercised through the ports and the HTTP surface.
 *
 * The remote-development service is a fake with the same shape the host
 * service publishes — synchronous remote reads and anchors — so these tests
 * pin the integration contract (target text, anchor-as-cwd, task routing and
 * session annotation) without a live harness or a live machine.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type {
  RunOptions,
  RunOutcome,
  SessionPort,
  SessionStatus,
  SessionSummary,
} from '../src/dispatch.ts'
import { InboxHttpServer, type InboxEndpoint } from '../src/http-server.ts'
import {
  createRemotePort,
  formatRemoteTarget,
  isRemoteDevelopmentUnavailable,
  type EnsureAnchorResult,
  type RemoteAnchorSummary,
  type RemoteDevelopmentPort,
  type RemoteMachineSummary,
} from '../src/remote.ts'
import { WorkerEngine, type WorkerEngineConfig } from '../src/worker-engine.ts'

/** Directories this suite created, removed when it finishes. */
const created: string[] = []

/** Servers this suite started, stopped when it finishes. */
const servers: InboxHttpServer[] = []

after(async () => {
  await Promise.all(servers.map(server => server.stop()))
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Logger that drops what it is told. */
const logger = {
  /**
   * @param _message - what failed.
   */
  warn(_message: string): void {
    // Recorded nowhere: these tests assert on answers, not on log lines.
  },
}

/** The engine configuration every test runs with. */
const TEST_CONFIG: WorkerEngineConfig = {
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 4000,
  maxProgressChars: 2000,
}

/** A port whose only job is to record where conversations were created. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly statuses = new Map<string, SessionStatus>()
  summaries: readonly SessionSummary[] | undefined
  private createdCount = 0

  /**
   * @param sessionId - session identity.
   * @returns the status this fake was told to report.
   */
  status(sessionId: string): SessionStatus | undefined {
    return this.statuses.get(sessionId)
  }

  /**
   * @param cwd - directory the conversation is created in.
   * @returns a fresh session id.
   */
  async create(cwd: string): Promise<string> {
    this.created.push(cwd)
    this.createdCount += 1
    return `session-${String(this.createdCount)}`
  }

  /**
   * @param _sessionId - session prompted.
   * @param _prompt - model-visible text.
   * @param _options - sandbox mode, cancellation, and forwarding sinks.
   * @returns a completed turn.
   */
  async run(_sessionId: string, _prompt: string, _options: RunOptions): Promise<RunOutcome> {
    return { kind: 'settled', text: 'All done.', reason: { kind: 'completed' } }
  }

  /**
   * @returns the summaries this fake was told to report.
   */
  listSessions(): readonly SessionSummary[] {
    return this.summaries ?? []
  }
}

/** Machines the fake remote service starts configured with. */
const FAKE_MACHINES: readonly RemoteMachineSummary[] = [
  { id: 'build-box', name: 'Build Box', host: '1.2.3.4', port: 22, username: 'root', workspace: '/srv', color: '#888888' },
  { id: 'gpu', name: 'GPU', host: 'gpu.local', port: 2222, username: 'dev', workspace: '/home/dev', color: '#ff0000' },
  {
    id: 'wsl:Ubuntu',
    name: 'Ubuntu',
    kind: 'wsl',
    distro: 'Ubuntu',
    host: 'wsl',
    port: 0,
    username: '',
    workspace: '',
    color: '#00aa00',
  },
]

/** A remote-development fake: anchors are `/anchors/<machine-id><remote-path>`. */
class FakeRemote implements RemoteDevelopmentPort {
  readonly machines: readonly RemoteMachineSummary[] = FAKE_MACHINES
  readonly ensured: { machineQuery: string; remotePath: string }[] = []
  /** When set, `ensureAnchor` throws it, standing in for a refused machine. */
  ensureError: Error | undefined
  private readonly anchorsByDir = new Map<string, RemoteAnchorSummary>()

  /**
   * @returns the configured machines.
   */
  listMachines(): RemoteMachineSummary[] {
    return [...this.machines]
  }

  /**
   * @returns the anchors ensured so far.
   */
  listAnchors(): RemoteAnchorSummary[] {
    return [...this.anchorsByDir.values()]
  }

  /**
   * @param machineQuery - machine id, name, `user@host`, or host.
   * @param remotePath - absolute remote directory.
   * @returns the anchor directory and machine summary.
   */
  ensureAnchor(machineQuery: string, remotePath: string): EnsureAnchorResult {
    if (this.ensureError !== undefined) throw this.ensureError
    let machine = this.machines.find(candidate => candidate.id === machineQuery
      || candidate.name === machineQuery
      || `${candidate.username}@${candidate.host}:${String(candidate.port)}` === machineQuery
      || `${candidate.username}@${candidate.host}` === machineQuery
      || candidate.host === machineQuery)
    if (machine === undefined && (machineQuery === 'wsl:default' || machineQuery === 'wsl')) {
      machine = this.machines.find(candidate => candidate.kind === 'wsl')
    }
    if (machine === undefined) throw new Error(`unknown remote machine "${machineQuery}"`)
    this.ensured.push({ machineQuery, remotePath })
    const dir = `/anchors/${machine.id}${remotePath}`
    if (!this.anchorsByDir.has(dir)) {
      this.anchorsByDir.set(dir, {
        dir,
        ...(machine.kind === undefined ? {} : { kind: machine.kind }),
        ...(machine.distro === undefined ? {} : { distro: machine.distro }),
        host: machine.host,
        port: machine.port,
        username: machine.username,
        remotePath,
        machineId: machine.id,
        machineName: machine.name,
      })
    }
    return { dir, remotePath, machine }
  }

  /**
   * @param localPath - local path to classify.
   * @returns the longest matching anchor, with the subpath mapped across.
   */
  anchorForPath(localPath: string): RemoteAnchorSummary | null {
    let best: RemoteAnchorSummary | undefined
    for (const anchor of this.anchorsByDir.values()) {
      if (localPath === anchor.dir || localPath.startsWith(`${anchor.dir}/`)) {
        if (best === undefined || anchor.dir.length > best.dir.length) best = anchor
      }
    }
    if (best === undefined) return null
    const suffix = localPath.slice(best.dir.length)
    return { ...best, remotePath: suffix === '' ? best.remotePath : `${best.remotePath}${suffix}` }
  }
}

/** One running server plus the fakes behind it. */
interface Harness {
  readonly server: InboxHttpServer
  readonly endpoint: InboxEndpoint
  readonly port: FakePort
  readonly remote?: FakeRemote
}

/** Overrides one test may set on its harness. */
interface HarnessOverrides {
  readonly remote?: FakeRemote
  readonly summaries?: readonly SessionSummary[]
}

/**
 * Start one server on an ephemeral port and read its discovery file.
 * @param overrides - remote fake and summaries to mount, when any.
 * @returns the harness.
 */
async function startServer(overrides: HarnessOverrides = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-'))
  created.push(dir)
  const endpointFile = join(dir, 'server.json')
  const port = new FakePort()
  if (overrides.summaries !== undefined) port.summaries = overrides.summaries
  const server = new InboxHttpServer({
    createEngine: () => new WorkerEngine({
      port,
      config: () => TEST_CONFIG,
      logger,
      ...(overrides.remote === undefined ? {} : { remoteDevelopment: overrides.remote }),
    }),
    endpointFile: () => endpointFile,
    logger,
  })
  servers.push(server)
  await server.start(0)
  const endpoint = JSON.parse(await readFile(endpointFile, 'utf8')) as InboxEndpoint
  return {
    server,
    endpoint,
    port,
    ...(overrides.remote === undefined ? {} : { remote: overrides.remote }),
  }
}

/** One HTTP response reduced to status and JSON. */
interface HttpAnswer {
  readonly status: number
  readonly body: Record<string, unknown>
}

/**
 * Send one authenticated JSON request to a harness.
 * @param harness - running server.
 * @param method - HTTP method.
 * @param path - request path.
 * @param body - JSON body, when the method takes one.
 * @returns the status and decoded body.
 */
async function callJson(
  harness: Harness,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpAnswer> {
  const response = await fetch(new URL(path, harness.endpoint.url), {
    method,
    headers: {
      authorization: `Bearer ${harness.endpoint.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text === '' ? {} : JSON.parse(text) as Record<string, unknown>,
  }
}

/**
 * Wait until one condition holds.
 * @param condition - predicate to poll.
 */
async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * Cast a partial context double to the plugin context type.
 * @param partial - the double's `get` implementation.
 * @returns the double as a context.
 */
function asContext(partial: { get(key: string): unknown }): Context {
  return partial as unknown as Context
}

test('formatRemoteTarget omits the default SSH port and spells any other', () => {
  assert.equal(
    formatRemoteTarget({ username: 'root', host: '1.2.3.4', port: 22, remotePath: '/srv/app' }),
    'root@1.2.3.4:/srv/app',
  )
  assert.equal(
    formatRemoteTarget({ username: 'dev', host: 'gpu.local', port: 2222, remotePath: '/home/dev/app' }),
    'dev@gpu.local:2222:/home/dev/app',
  )
  // An absent kind remains SSH for older remote-development services.
  assert.equal(
    formatRemoteTarget({ kind: 'ssh', username: 'dev', host: 'gpu.local', port: 2222, remotePath: '/home/dev/app' }),
    'dev@gpu.local:2222:/home/dev/app',
  )
})

test('formatRemoteTarget renders WSL targets from the distribution, never @wsl:0', () => {
  assert.equal(
    formatRemoteTarget({
      kind: 'wsl',
      distro: 'Ubuntu',
      username: '',
      host: 'wsl',
      port: 0,
      remotePath: '/home/rookie/app',
    }),
    'wsl:Ubuntu:/home/rookie/app',
  )
  // Lean WSL summaries may omit SSH coordinates entirely.
  assert.equal(
    formatRemoteTarget({ kind: 'wsl', distro: 'Debian', remotePath: '/tmp' }),
    'wsl:Debian:/tmp',
  )
  assert.equal(
    formatRemoteTarget({ kind: 'wsl', host: 'Arch', remotePath: '/work' }),
    'wsl:Arch:/work',
  )
  assert.equal(
    formatRemoteTarget({ kind: 'wsl', remotePath: '/work' }),
    'wsl:default:/work',
  )
})

test('createRemotePort reads the service lazily on every call', () => {
  const services = new Map<string, unknown>()
  let reads = 0
  const ctx = asContext({
    get(key: string): unknown {
      reads += 1
      return services.get(key)
    },
  })
  const port = createRemotePort(ctx)
  assert.equal(port.isAvailable?.(), false)
  assert.equal(port.anchorForPath('/anchors/build-box/srv/app'), null)
  assert.throws(
    () => port.ensureAnchor('build-box', '/srv/app'),
    (error: unknown) => isRemoteDevelopmentUnavailable(error),
  )

  const remote = new FakeRemote()
  services.set('remoteDevelopment', remote)
  assert.equal(port.isAvailable?.(), true)
  assert.deepEqual(port.listMachines(), FAKE_MACHINES)
  const ensured = port.ensureAnchor('build-box', '/srv/app')
  assert.equal(ensured.dir, '/anchors/build-box/srv/app')
  assert.equal(port.anchorForPath('/anchors/build-box/srv/app/sub')?.remotePath, '/srv/app/sub')

  // A hot-reloaded replacement service is the one read from now on.
  const replacement = new FakeRemote()
  replacement.ensureAnchor('gpu', '/home/dev/app')
  services.set('remoteDevelopment', replacement)
  assert.deepEqual(port.listAnchors(), replacement.listAnchors())
  assert.ok(reads >= 6, `expected a context read per call, got ${String(reads)}`)
})

test('GET /v1/remotes reports unavailable without a mounted service', async () => {
  const harness = await startServer()
  const answer = await callJson(harness, 'GET', '/v1/remotes')
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body, { available: false, machines: [], anchors: [] })
})

test('GET /v1/remotes lists the configured machines and anchors', async () => {
  const remote = new FakeRemote()
  remote.ensureAnchor('build-box', '/srv/app')
  remote.ensureAnchor('wsl:Ubuntu', '/home/app')
  const harness = await startServer({ remote })
  const answer = await callJson(harness, 'GET', '/v1/remotes')
  assert.equal(answer.status, 200)
  assert.equal(answer.body.available, true)
  assert.deepEqual(answer.body.machines, FAKE_MACHINES)
  const anchors = answer.body.anchors as Record<string, unknown>[]
  assert.equal(anchors.length, 2)
  assert.equal(anchors[0]?.dir, '/anchors/build-box/srv/app')
  assert.equal(anchors[0]?.machineId, 'build-box')
  const wslAnchor = anchors.find(anchor => anchor.dir === '/anchors/wsl:Ubuntu/home/app')
  assert.equal(wslAnchor?.kind, 'wsl')
  assert.equal(wslAnchor?.distro, 'Ubuntu')
})

test('POST /v1/tasks with a WSL remote runs in the ensured WSL anchor', async () => {
  const remote = new FakeRemote()
  const harness = await startServer({ remote })
  const answer = await callJson(harness, 'POST', '/v1/tasks', {
    id: 'wsl-task',
    remote: { machine: 'wsl:Ubuntu', path: '/home/app' },
    mode: 'edit',
    body: 'Work on the WSL tree.',
  })
  assert.equal(answer.status, 202, JSON.stringify(answer.body))
  assert.equal(answer.body.taskId, 'wsl-task')
  await waitUntil(() => harness.server.worker?.getTask('wsl-task').state === 'finished')
  assert.deepEqual(harness.port.created, ['/anchors/wsl:Ubuntu/home/app'])
  assert.equal(harness.server.worker?.getTask('wsl-task').result?.cwd, '/anchors/wsl:Ubuntu/home/app')
})

test('POST /v1/tasks with a remote runs in the ensured anchor directory', async () => {
  const remote = new FakeRemote()
  const harness = await startServer({ remote })
  const answer = await callJson(harness, 'POST', '/v1/tasks', {
    id: 'remote-1',
    remote: { machine: 'build-box', path: '/srv/app' },
    mode: 'edit',
    body: 'Work on the remote tree.',
  })
  assert.equal(answer.status, 202, JSON.stringify(answer.body))
  assert.equal(answer.body.taskId, 'remote-1')
  await waitUntil(() => harness.server.worker?.getTask('remote-1').state === 'finished')
  assert.deepEqual(harness.port.created, ['/anchors/build-box/srv/app'])
  assert.equal(harness.server.worker?.getTask('remote-1').result?.cwd, '/anchors/build-box/srv/app')
  assert.deepEqual(remote.ensured, [{ machineQuery: 'build-box', remotePath: '/srv/app' }])
})

test('POST /v1/tasks refuses a remote without the service, and bad shapes', async () => {
  const bare = await startServer()
  const unavailable = await callJson(bare, 'POST', '/v1/tasks', {
    remote: { machine: 'build-box', path: '/srv/app' },
    mode: 'edit',
    body: 'Work remotely.',
  })
  assert.equal(unavailable.status, 400)
  assert.equal(unavailable.body.code, 'remote-development-unavailable')

  const remote = new FakeRemote()
  const harness = await startServer({ remote })
  const unknown = await callJson(harness, 'POST', '/v1/tasks', {
    remote: { machine: 'nope', path: '/srv/app' },
    mode: 'edit',
    body: 'Work remotely.',
  })
  assert.equal(unknown.status, 400)
  assert.match(String(unknown.body.error), /unknown remote machine/u)

  const both = await callJson(harness, 'POST', '/v1/tasks', {
    cwd: '/work',
    remote: { machine: 'build-box', path: '/srv/app' },
    mode: 'edit',
    body: 'Ambiguous.',
  })
  assert.equal(both.status, 400)
  assert.match(String(both.body.error), /mutually exclusive/u)

  const neither = await callJson(harness, 'POST', '/v1/tasks', {
    mode: 'edit',
    body: 'Nowhere.',
  })
  assert.equal(neither.status, 400)
  assert.equal(neither.body.code, 'invalid_request')
  assert.deepEqual(remote.ensured, [])
})

test('the engine itself resolves a synchronous remote submission', async () => {
  const remote = new FakeRemote()
  const port = new FakePort()
  const engine = new WorkerEngine({
    port,
    config: () => TEST_CONFIG,
    logger,
    remoteDevelopment: remote,
  })
  const accepted = engine.submitTask({
    remote: { machine: 'gpu', path: '/home/dev/app' },
    mode: 'read-only',
    body: 'Inspect the GPU box.',
  })
  assert.equal(accepted.ok, true)
  if (!accepted.ok) return
  await waitUntil(() => engine.getTask(accepted.taskId).state === 'finished')
  assert.deepEqual(port.created, ['/anchors/gpu/home/dev/app'])

  const bare = new WorkerEngine({ port: new FakePort(), config: () => TEST_CONFIG, logger })
  const refused = bare.submitTask({
    remote: { machine: 'gpu', path: '/home/dev/app' },
    mode: 'read-only',
    body: 'Inspect the GPU box.',
  })
  assert.equal(refused.ok, false)
  if (refused.ok) return
  assert.equal(refused.code, 'remote-development-unavailable')
})

test('session reads annotate conversations rooted under a remote anchor', async () => {
  const remote = new FakeRemote()
  const ensured = remote.ensureAnchor('build-box', '/srv/app')
  const wslEnsured = remote.ensureAnchor('wsl:Ubuntu', '/home/app')
  const harness = await startServer({
    remote,
    summaries: [
      { session_id: 's1', state: 'idle', cwd: ensured.dir },
      { session_id: 's2', state: 'idle', cwd: '/work/local' },
      { session_id: 's3', state: 'idle', cwd: wslEnsured.dir },
    ],
  })

  const listing = await callJson(harness, 'GET', '/v1/sessions')
  assert.equal(listing.status, 200)
  const sessions = listing.body.sessions as Record<string, unknown>[]
  assert.equal(sessions[0]?.remote, 'root@1.2.3.4:/srv/app')
  assert.equal(sessions[0]?.cwd, '/anchors/build-box/srv/app')
  assert.equal(sessions[1]?.remote, undefined)
  assert.equal(sessions[2]?.remote, 'wsl:Ubuntu:/home/app')

  const one = await callJson(harness, 'GET', '/v1/sessions/s1')
  assert.equal(one.status, 200)
  assert.equal(one.body.remote, 'root@1.2.3.4:/srv/app')

  const local = await callJson(harness, 'GET', '/v1/sessions/s2')
  assert.equal(local.body.remote, undefined)

  const wslOne = await callJson(harness, 'GET', '/v1/sessions/s3')
  assert.equal(wslOne.status, 200)
  assert.equal(wslOne.body.remote, 'wsl:Ubuntu:/home/app')
})

test('GET /v1/remotes refuses the wrong method', async () => {
  const harness = await startServer()
  assert.equal((await callJson(harness, 'POST', '/v1/remotes', {})).status, 405)
})
