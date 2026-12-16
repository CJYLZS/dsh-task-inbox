/**
 * End-to-end tests for the bundled skill CLI against a live inbox HTTP server.
 *
 * Every test starts a real {@link InboxHttpServer} on `127.0.0.1:0` behind a fake
 * {@link SessionPort}, writes its discovery file into a temporary directory, and
 * spawns `skills/dsh-worker/scripts/dsh-inbox.mjs` as a child process. That is the
 * whole contract the orchestrator gets: the discovery file, the Bearer token, the
 * JSON routes, and one Server-Sent Events stream per task.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import {
  CANCELLED_ABORT,
  type ApprovalAnswer,
  type ApprovalRequestInfo,
  type QuestionAnswerResult,
  type QuestionRequestInfo,
  type RunOptions,
  type RunOutcome,
  type SessionPort,
  type SessionStatus,
  type SessionSummary,
} from '../src/dispatch.ts'
import { InboxHttpServer } from '../src/http-server.ts'
import type { ContextMeasurement } from '../src/measure.ts'
import type { ProgressEvent } from '../src/progress.ts'
import type { AskUserQuestionItem } from '../src/question.ts'
import { WorkerEngine, type WorkerEngineConfig } from '../src/worker-engine.ts'
import type {
  ExecCommandInput,
  ExecCommandResult,
  ExecPort,
} from '../src/exec.ts'
import type {
  EnsureAnchorResult,
  RemoteAnchorSummary,
  RemoteDevelopmentPort,
  RemoteMachineSummary,
} from '../src/remote.ts'

/** The CLI under test. */
const CLI_PATH = resolve(import.meta.dirname, '..', 'skills', 'dsh-worker', 'scripts', 'dsh-inbox.mjs')

/** Directories this suite created, removed when it finishes. */
const created: string[] = []

/** Servers this suite started, stopped when it finishes. */
const servers: InboxHttpServer[] = []

/** Problems the server reported instead of throwing. */
const warnings: string[] = []

after(async () => {
  await Promise.all(servers.map(server => server.stop()))
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Logger the server and engine write to. */
const logger = {
  /**
   * @param message - what failed.
   */
  warn(message: string): void {
    warnings.push(message)
  },
}

/** The engine configuration every test runs with. */
const TEST_CONFIG: WorkerEngineConfig = {
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 4000,
  maxProgressChars: 2000,
}

/** One permission request the fake port can raise mid-turn. */
interface FakeApproval {
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: string
  readonly toolArguments?: string
}

/** One question batch the fake port can raise mid-turn. */
interface FakeQuestion {
  readonly questions: readonly AskUserQuestionItem[]
  readonly callId?: string
  readonly timed?: boolean
}

/** A port whose answers each test controls, and whose turns a test can hold open. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly prompts: { sessionId: string; prompt: string; mode: string }[] = []
  readonly statuses = new Map<string, SessionStatus>()
  /** Facts reported as soon as a turn starts, standing in for session events. */
  readonly emits: ProgressEvent[] = []
  outcome: RunOutcome = { kind: 'settled', text: 'Summary: all checks passed.', reason: { kind: 'completed' } }
  /** Whether every run is held until a test releases it. */
  holdAll = false
  /** When set, the run asks its approval forwarder before it settles. */
  approval: FakeApproval | undefined
  readonly approvalRequests: ApprovalRequestInfo[] = []
  readonly approvalAnswers: ApprovalAnswer[] = []
  /** When set, the run asks its question forwarder before it settles. */
  question: FakeQuestion | undefined
  readonly questionRequests: QuestionRequestInfo[] = []
  readonly questionAnswers: QuestionAnswerResult[] = []
  measurement: ContextMeasurement | undefined
  summaries: readonly SessionSummary[] | undefined
  private createdCount = 0
  private readonly releases = new Map<string, (() => void)[]>()

  /**
   * @param sessionId - session identity.
   * @returns the status this fake was told to report.
   */
  status(sessionId: string): SessionStatus | undefined {
    return this.statuses.get(sessionId)
  }

  /**
   * @param cwd - directory the conversation is created in.
   * @returns a fresh session id, so two ephemeral tasks never share one.
   */
  async create(cwd: string): Promise<string> {
    this.created.push(cwd)
    this.createdCount += 1
    return `session-${String(this.createdCount)}`
  }

  /**
   * @param sessionId - session prompted.
   * @param prompt - model-visible text.
   * @param options - sandbox mode, cancellation, and forwarding sinks.
   * @returns how the turn ended.
   */
  async run(sessionId: string, prompt: string, options: RunOptions): Promise<RunOutcome> {
    this.prompts.push({ sessionId, prompt, mode: options.mode })
    for (const event of this.emits) options.onProgress(event)
    if (this.approval !== undefined && options.onApproval !== undefined) {
      const approvalAbort = new AbortController()
      const stop = (): void => { approvalAbort.abort() }
      if (options.signal.aborted) stop()
      else options.signal.addEventListener('abort', stop, { once: true })
      const info: ApprovalRequestInfo = { ...this.approval, signal: approvalAbort.signal }
      this.approvalRequests.push(info)
      try {
        this.approvalAnswers.push(await options.onApproval(info))
      } finally {
        options.signal.removeEventListener('abort', stop)
      }
    }
    if (this.question !== undefined && options.onQuestion !== undefined) {
      const questionAbort = new AbortController()
      const stop = (): void => { questionAbort.abort() }
      if (options.signal.aborted) stop()
      else options.signal.addEventListener('abort', stop, { once: true })
      const info: QuestionRequestInfo = { ...this.question, signal: questionAbort.signal }
      this.questionRequests.push(info)
      try {
        this.questionAnswers.push(await options.onQuestion(info))
      } finally {
        options.signal.removeEventListener('abort', stop)
      }
    }
    if (this.holdAll) {
      await new Promise<void>((resolvePromise) => {
        const waiting = this.releases.get(sessionId) ?? []
        waiting.push(resolvePromise)
        this.releases.set(sessionId, waiting)
        const stop = (): void => { resolvePromise() }
        if (options.signal.aborted) stop()
        else options.signal.addEventListener('abort', stop, { once: true })
      })
    }
    if (options.signal.aborted) {
      return {
        kind: 'aborted',
        cause: options.signal.reason === CANCELLED_ABORT ? 'cancelled' : 'plugin-stopped',
      }
    }
    return this.outcome
  }

  /**
   * Release one held turn.
   * @param sessionId - session whose turn may finish.
   */
  release(sessionId: string): void {
    this.releases.get(sessionId)?.shift()?.()
  }

  /** Release every held turn. */
  releaseAll(): void {
    for (const sessionId of [...this.releases.keys()]) {
      while ((this.releases.get(sessionId)?.length ?? 0) > 0) this.release(sessionId)
    }
  }

  /**
   * @param _sessionId - session asked about.
   * @returns the measurement this fake was told to report.
   */
  async measure(_sessionId: string): Promise<ContextMeasurement | undefined> {
    return this.measurement
  }

  /**
   * @returns the live context level this fake was told to report.
   */
  liveContext(): ContextMeasurement | undefined {
    return this.measurement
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
]

/** One WSL distribution a fake remote service can expose. */
const FAKE_WSL_MACHINE: RemoteMachineSummary = {
  id: 'wsl:Ubuntu',
  name: 'Ubuntu',
  kind: 'wsl',
  distro: 'Ubuntu',
  host: 'wsl',
  port: 0,
  username: '',
  workspace: '',
  color: '#00aa00',
}

/** A remote-development fake: anchors are `/anchors/<machine-id><remote-path>`. */
class FakeRemote implements RemoteDevelopmentPort {
  readonly machines: readonly RemoteMachineSummary[]
  readonly ensured: { machineQuery: string; remotePath: string }[] = []
  private readonly anchorsByDir = new Map<string, RemoteAnchorSummary>()

  /**
   * @param machines - the machines this fake publishes.
   */
  constructor(machines: readonly RemoteMachineSummary[] = FAKE_MACHINES) {
    this.machines = machines
  }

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

/** An exec fake whose answers a test controls per call. */
class FakeExec implements ExecPort {
  readonly calls: ExecCommandInput[] = []
  /** When set, produces the result for each call. */
  respond: ((input: ExecCommandInput) => ExecCommandResult) | undefined
  /** When set, the execution itself fails with this operational error. */
  failWith: Error | undefined

  /**
   * @param input - the command requested.
   * @returns a successful echo unless `respond` says otherwise.
   */
  async execute(input: ExecCommandInput): Promise<ExecCommandResult> {
    this.calls.push(input)
    if (this.failWith !== undefined) throw this.failWith
    if (this.respond !== undefined) return this.respond(input)
    return {
      ok: true,
      cwd: input.cwd,
      ...(input.remote === undefined ? {} : { remote: input.remote }),
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      durationMs: 1200,
      stdout: 'hello\n',
      stderr: '',
    }
  }
}

/** One running server plus the fake behind it. */
interface Harness {
  readonly server: InboxHttpServer
  readonly endpointFile: string
  readonly port: FakePort
}

/**
 * Start one inbox server on an ephemeral port and publish its discovery file.
 * @param port - fake session port behind the worker.
 * @param options - heartbeat override for tests that must observe pings.
 * @returns the server, its discovery file, and the fake.
 */
async function startServer(
  port: FakePort,
  options: { pingIntervalMs?: number; remote?: FakeRemote; exec?: FakeExec } = {},
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skill-cli-'))
  created.push(dir)
  const endpointFile = join(dir, 'server.json')
  const server = new InboxHttpServer({
    createEngine: () => new WorkerEngine({
      port,
      config: () => TEST_CONFIG,
      logger,
      ...(options.remote === undefined ? {} : { remoteDevelopment: options.remote }),
      ...(options.exec === undefined ? {} : { exec: options.exec }),
    }),
    endpointFile: () => endpointFile,
    logger,
    ...(options.pingIntervalMs === undefined ? {} : { pingIntervalMs: options.pingIntervalMs }),
  })
  servers.push(server)
  await server.start(0)
  return { server, endpointFile, port }
}

/** One CLI invocation's result. */
interface CliOutput {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Run the CLI as a child process, capturing its output through files.
 *
 * Files rather than pipes: a confined host can refuse to hand a child a named
 * pipe, and a file descriptor works everywhere. Every test must not inherit a
 * discovery variable from the machine running it, so the environment is cleared
 * before `extraEnv` is applied.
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
    const env: Record<string, string | undefined> = { ...process.env }
    delete env.DSH_INBOX_ARCHIVE
    delete env.DSH_INBOX_ENDPOINT
    delete env.DSH_INBOX_DIR
    delete env.DSH_HOME
    const code = await new Promise<number>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, ...args], {
        stdio: [inFd ?? 'ignore', outFd, errFd],
        env: { ...env, ...extraEnv },
        windowsHide: true,
      })
      // A wait whose checkpoint never fires would otherwise hang the suite; the
      // deadline is longer than any checkpoint this suite passes.
      const killer = setTimeout(() => { child.kill() }, 30_000)
      killer.unref()
      child.on('error', error => {
        clearTimeout(killer)
        reject(error)
      })
      child.on('close', value => {
        clearTimeout(killer)
        resolvePromise(value ?? -1)
      })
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

/**
 * Wait until a condition holds, or fail the test.
 * @param predicate - condition to poll.
 * @param what - description used in the failure message.
 */
async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/**
 * Create one absolute directory a dispatch can name as its cwd.
 * @returns the directory path.
 */
async function makeCwd(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skill-cli-cwd-'))
  created.push(dir)
  return dir
}

/**
 * Read a task's state straight from the worker, for synchronization only.
 * @param harness - server under test.
 * @param taskId - task to read.
 * @returns the state, or `unknown` before the engine exists.
 */
function taskState(harness: Harness, taskId: string): string {
  return harness.server.worker?.getTask(taskId).state ?? 'unknown'
}

/**
 * Parse the one compact JSON document a `--json` invocation prints.
 *
 * The default text output is dense, and so is the machine output: a document is
 * one line with no indentation, so parsing it is still `JSON.parse` while the
 * transport pays for no whitespace.
 * @param output - the invocation.
 * @returns the decoded value.
 */
function jsonOf(output: CliOutput): Record<string, unknown> {
  const text = output.stdout.trim()
  assert.ok(text.startsWith('{') && text.endsWith('}'), `expected one JSON document, got ${JSON.stringify(text)}`)
  assert.doesNotMatch(text, /\n/u, 'a --json document must be a single line')
  return JSON.parse(text) as Record<string, unknown>
}

/**
 * Count how many times one token appears in some text.
 * @param text - text to search.
 * @param needle - literal token.
 * @returns the number of occurrences.
 */
function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1
}

test('status reports a listening worker and exits 2 when nothing is listening', async () => {
  const harness = await startServer(new FakePort())

  const online = await runCli(['status', '--endpoint', harness.endpointFile])
  assert.equal(online.code, 0, online.stderr)
  assert.match(online.stdout, /^ok http:\/\/127\.0\.0\.1:\d+ pid=\d+ stats=0\/0\/0$/mu)
  // An idle worker has nothing to say about running, queued, or last work, and
  // the dense format says it by leaving those fields out rather than printing
  // `(idle)` and `(none)`.
  assert.doesNotMatch(online.stdout, /^running=/mu)
  assert.doesNotMatch(online.stdout, /^queued=/mu)
  assert.doesNotMatch(online.stdout, /^last=/mu)

  // The discovery file is also resolved from the environment variable, which is
  // how an operator configures a shell once instead of on every call.
  const fromEnv = await runCli(['status'], undefined, { DSH_INBOX_ENDPOINT: harness.endpointFile })
  assert.equal(fromEnv.code, 0, fromEnv.stderr)
  assert.match(fromEnv.stdout, /^ok http:\/\/127\.0\.0\.1:\d+ pid=\d+ stats=0\/0\/0$/mu)

  const json = await runCli(['status', '--endpoint', harness.endpointFile, '--json'])
  assert.equal(json.code, 0, json.stderr)
  const parsed = jsonOf(json)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.pid, process.pid)
  assert.deepEqual(parsed.stats, { submitted: 0, finished: 0, cancelled: 0 })
  // The document names the discovery file once: `endpointFile` would repeat the
  // path the client already reports as `endpoint`.
  assert.equal(parsed.endpoint, harness.endpointFile)
  assert.equal(parsed.endpointFile, undefined)

  const empty = await makeCwd()
  const offline = await runCli(['status', '--dir', empty])
  assert.equal(offline.code, 2)
  assert.match(offline.stderr, /discovery file/u)
  assert.match(offline.stderr, /server\.json/u)
  assert.equal(offline.stdout.trim(), '')

  const offlineJson = await runCli(['status', '--dir', empty, '--json'])
  assert.equal(offlineJson.code, 2)
  assert.equal(jsonOf(offlineJson).stage, 'unreachable')

  // The directory-protocol flags stay accepted: an existing command line must
  // keep working even though the HTTP server has nothing to wait for or archive.
  const legacy = await runCli([
    'status',
    '--endpoint', harness.endpointFile,
    '--archive',
    '--probe-ms', '100',
  ])
  assert.equal(legacy.code, 0, legacy.stderr)
  assert.match(legacy.stdout, /^ok http:\/\/127\.0\.0\.1:\d+ pid=\d+ stats=0\/0\/0$/mu)

  // A discovery file an interrupted write left half-finished is refused by name
  // instead of being parsed into a connection to nowhere.
  const corrupt = join(empty, 'corrupt.json')
  await writeFile(corrupt, '{"url": "http://127.0.0.1:', 'utf8')
  const corruptRun = await runCli(['status', '--endpoint', corrupt])
  assert.equal(corruptRun.code, 2)
  assert.match(corruptRun.stderr, /not a JSON document/u)

  const refusedFile = join(empty, 'refused.json')
  await writeFile(refusedFile, JSON.stringify({ url: 'http://127.0.0.1:1', token: 'stale' }), 'utf8')
  const refusedRun = await runCli(['status', '--endpoint', refusedFile])
  assert.equal(refusedRun.code, 2)
  assert.match(refusedRun.stderr, /cannot reach/u)
})

test('sessions lists live conversations and session reads one measurement', async () => {
  const port = new FakePort()
  port.statuses.set('s1', 'idle')
  port.measurement = { contextTokens: 1000, contextWindow: 4000 }
  port.summaries = [
    { session_id: 's1', state: 'idle', cwd: '/work', context_tokens: 338_000, context_window: 1_000_000, context_ratio: 0.34 },
    { session_id: 's2', state: 'running' },
  ]
  const harness = await startServer(port)

  const listing = await runCli(['sessions', '--endpoint', harness.endpointFile])
  assert.equal(listing.code, 0, listing.stderr)
  assert.match(listing.stdout, /^sessions: 2$/mu)
  // One header row names the columns once; each conversation is one row. A
  // conversation with no readable measurement shows `0`, not an invented count.
  assert.match(listing.stdout, /^id \| state \| ctx \| cwd$/mu)
  assert.match(listing.stdout, /^s1 \| idle \| 338k\(34%\) \| \/work$/mu)
  assert.match(listing.stdout, /^s2 \| running \| 0 \| -$/mu)
  assert.equal(listing.stdout.trim().split('\n').length, 4)

  const one = await runCli(['session', 's1', '--endpoint', harness.endpointFile])
  assert.equal(one.code, 0, one.stderr)
  assert.equal(one.stdout.trim(), 'session id=s1 state=idle ctx=1k(25%)')

  // A conversation this process holds no Agent for is reported cold, with no
  // invented measurement.
  port.statuses.delete('s1')
  port.measurement = undefined
  const cold = await runCli(['session', 's1', '--endpoint', harness.endpointFile, '--json'])
  assert.equal(cold.code, 0, cold.stderr)
  assert.equal(jsonOf(cold).state, 'cold')
  assert.equal(jsonOf(cold).context_tokens, undefined)

  const coldText = await runCli(['session', 's1', '--endpoint', harness.endpointFile])
  assert.equal(coldText.stdout.trim(), 'session id=s1 state=cold')

  const missing = await runCli(['session', '--endpoint', harness.endpointFile])
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /requires a <session-id>/u)
})

test('dispatch waits for a done task and prints a dense head with the raw body', async () => {
  const port = new FakePort()
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const result = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--mode', 'edit',
    '--body', 'Find and fix the failing test.',
    '--task-id', 'a1',
    '--checkpoint', '10',
  ])
  assert.equal(result.code, 0, result.stderr)
  // The head is one `k=v` line with the stage token first, and the body follows
  // `---` as raw text: no JSON escaping, no repeated key names.
  assert.match(result.stdout, /^done task=a1 sid=session-1 \d+s$/mu)
  assert.match(result.stdout, /^---$/mu)
  assert.ok(result.stdout.endsWith('Summary: all checks passed.\n'), result.stdout)
  assert.doesNotMatch(result.stdout, /^task_id:/mu)
  assert.doesNotMatch(result.stdout, /\\n/u)

  // The mode reaches the port as the enforcement hint, and the work order is
  // composed around the body rather than replacing it.
  assert.equal(port.prompts[0]?.mode, 'edit')
  assert.match(port.prompts[0]?.prompt ?? '', /Mode: edit — you may create/u)
  assert.match(port.prompts[0]?.prompt ?? '', /Find and fix the failing test\./u)

  const json = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Return as JSON.',
    '--task-id', 'a2',
    '--checkpoint', '10',
    '--json',
  ])
  assert.equal(json.code, 0, json.stderr)
  const parsed = jsonOf(json)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.stage, 'done')
  assert.equal(parsed.taskId, 'a2')
  assert.equal(parsed.status, 'done')
})

test('dispatch exits 1 with the error message when the turn fails', async () => {
  const port = new FakePort()
  port.outcome = {
    kind: 'settled',
    text: 'The build failed before anything changed.',
    reason: { kind: 'error', error: { message: 'provider exploded' } },
  }
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const result = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Do the impossible.',
    '--task-id', 'bad',
    '--checkpoint', '10',
  ])
  assert.equal(result.code, 1)
  // The failure reason rides on the head line, before the duration, so the
  // verdict is readable without parsing the body.
  assert.match(result.stdout, /^error task=bad sid=session-1 err=provider exploded \d+s$/mu)
  assert.match(result.stdout, /^---$/mu)
  assert.match(result.stdout, /The build failed before anything changed\./u)

  const json = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Do the impossible again.',
    '--task-id', 'worse',
    '--checkpoint', '10',
    '--json',
  ])
  assert.equal(json.code, 1)
  assert.equal(jsonOf(json).stage, 'error')
  assert.equal(jsonOf(json).ok, false)
})

test('dispatch --no-wait prints the task id and wait then blocks for it', async () => {
  const port = new FakePort()
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const dispatched = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Start it and return.',
    '--task-id', 'later',
    '--no-wait',
  ])
  assert.equal(dispatched.code, 0, dispatched.stderr)
  assert.equal(dispatched.stdout.trim(), 'queued task=later')

  const waited = await runCli(['wait', 'later', '--endpoint', harness.endpointFile, '--checkpoint', '10'])
  assert.equal(waited.code, 0, waited.stderr)
  assert.match(waited.stdout, /^done task=later sid=session-1 \d+s$/mu)
  assert.match(waited.stdout, /Summary: all checks passed\./u)

  const jsonDispatch = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Start another and return.',
    '--task-id', 'later-2',
    '--no-wait',
    '--json',
  ])
  assert.equal(jsonDispatch.code, 0, jsonDispatch.stderr)
  assert.equal(jsonOf(jsonDispatch).dispatched, true)
  assert.equal(jsonOf(jsonDispatch).taskId, 'later-2')
})

test('a checkpoint reports progress instead of killing the task and exits 3', async () => {
  const port = new FakePort()
  port.holdAll = true
  port.emits.push(
    { kind: 'text', at: Date.now(), text: 'Reading the parser before editing it.' },
    { kind: 'tool', at: Date.now(), name: 'read', hint: 'a.py' },
    { kind: 'tool', at: Date.now(), name: 'edit', hint: 'a.py' },
    { kind: 'tool', at: Date.now(), name: 'pwsh', hint: 'python -m unittest' },
    { kind: 'tool', at: Date.now(), name: 'pwsh', hint: 'python -m unittest' },
    { kind: 'tool', at: Date.now(), name: 'pwsh', hint: 'python -m unittest' },
    { kind: 'stream', at: Date.now(), phase: 'reasoning', reasoningChars: 4000 },
    { kind: 'usage', at: Date.now(), reasoningTokens: 1200, outputTokens: 340 },
  )
  // A short heartbeat proves that `: ping` comments are ignored rather than
  // mistaken for a closed stream or a malformed frame.
  const harness = await startServer(port, { pingIntervalMs: 20 })
  const cwd = await makeCwd()

  const result = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Take your time.',
    '--task-id', 'slow',
    '--checkpoint', '1',
  ])
  assert.equal(result.code, 3, result.stderr)
  // One line carries every progress field; empty defaults (`window_sec`, `ctx`
  // before a measurement) are simply absent.
  assert.match(
    result.stdout,
    /^checkpoint task=slow elapsed=\d+s phase=reasoning chunk=\d+s calls=5 r_tok=1200 o_tok=340$/mu,
  )
  assert.match(result.stdout, /^tools: read\(a\.py\) -> edit\(a\.py\) -> pwsh\(python -m unittest\) x3$/mu)
  // The report is a state, not advice: no `next:` block and no prose. The
  // `recent:` samples are windowed to the checkpoint length, so a sample from
  // the first second may fall outside it; the unwindowed `task` query below is
  // where that line is asserted.
  assert.doesNotMatch(result.stdout, /^next:$/mu)

  // The task was not touched: it is still inside its turn.
  assert.equal(taskState(harness, 'slow'), 'running')

  // The same facts are available as one JSON document, with the stage a parser
  // uses instead of the exit code.
  const checkpointJson = await runCli([
    'wait', 'slow',
    '--endpoint', harness.endpointFile,
    '--checkpoint', '0.4',
    '--json',
  ])
  assert.equal(checkpointJson.code, 3, checkpointJson.stderr)
  const checkpointPayload = jsonOf(checkpointJson)
  assert.equal(checkpointPayload.stage, 'checkpoint')
  assert.equal(checkpointPayload.taskId, 'slow')
  assert.equal(checkpointPayload.state, 'running')
  const progress = checkpointPayload.progress as Record<string, unknown>
  assert.equal(progress.phase, 'reasoning')
  assert.equal(progress.turn_reasoning_tokens, 1200)
  assert.equal(progress.turn_output_tokens, 340)

  const queried = await runCli([
    'task', 'slow',
    '--endpoint', harness.endpointFile,
    '--limit', '3',
    '--window-sec', '0',
    '--json',
  ])
  assert.equal(queried.code, 0, queried.stderr)
  const view = jsonOf(queried)
  assert.equal(view.ok, true)
  assert.equal(view.state, 'running')
  const viewProgress = view.progress as Record<string, unknown>
  assert.equal(viewProgress.window_sec, 0)
  assert.equal((viewProgress.recent_tools as unknown[]).length, 5)

  // The same running state in text mode reuses the checkpoint progress fields
  // with a `running` stage token instead of the checkpoint one.
  const queriedText = await runCli([
    'task', 'slow',
    '--endpoint', harness.endpointFile,
    '--limit', '3',
    '--window-sec', '0',
  ])
  assert.equal(queriedText.code, 0, queriedText.stderr)
  assert.match(
    queriedText.stdout,
    /^running task=slow elapsed=\d+s phase=reasoning chunk=\d+s calls=5 r_tok=1200 o_tok=340$/mu,
  )
  assert.match(queriedText.stdout, /^tools: read\(a\.py\) -> /mu)
  assert.match(queriedText.stdout, /^recent: \[0s\] Reading the parser before editing it\.$/mu)

  // An id the worker never saw is its own stage, not an error.
  const unknownText = await runCli(['task', 'never-asked', '--endpoint', harness.endpointFile])
  assert.equal(unknownText.code, 0, unknownText.stderr)
  assert.equal(unknownText.stdout.trim(), 'unknown task=never-asked')

  port.releaseAll()
  const finished = await runCli(['wait', 'slow', '--endpoint', harness.endpointFile, '--checkpoint', '10'])
  assert.equal(finished.code, 0, finished.stderr)
  assert.match(finished.stdout, /^done task=slow sid=session-1 \d+s$/mu)
})

test('dispatch wakes on a pending approval at 4 and approve --wait finishes the task', async () => {
  const port = new FakePort()
  port.approval = {
    toolName: 'bash',
    callId: 'call-1',
    reason: 'wants to run the tests',
    displayReason: 'Run the test suite',
    toolArguments: '{"command":"pnpm test"}',
  }
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const blocked = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Run the tests.',
    '--task-id', 'asking',
    '--checkpoint', '10',
  ])
  assert.equal(blocked.code, 4, blocked.stderr)
  assert.match(blocked.stdout, /^approval id=ap-[0-9a-f]+ task=asking tool=bash$/mu)
  // One reason, not the `reason` / `displayReason` echo, and the JSON `command`
  // is unwrapped instead of being printed as an escaped blob.
  assert.match(blocked.stdout, /^reason: wants to run the tests$/mu)
  assert.doesNotMatch(blocked.stdout, /display_reason|Run the test suite/u)
  assert.match(blocked.stdout, /^cmd: pnpm test$/mu)
  assert.doesNotMatch(blocked.stdout, /\{"command":/u)
  // The progress block appears once, whatever the payload carries internally.
  assert.equal(countOf(blocked.stdout, 'prog:'), 1)
  const approvalId = /^approval id=(\S+)/mu.exec(blocked.stdout)?.[1]
  assert.ok(approvalId !== undefined)
  if (approvalId === undefined) return

  // The blocking event is also the JSON stage, so a parser need not read the
  // exit code that PowerShell 5.1 may fold into 1. The embedded payload's own
  // `progress` is dropped: the top-level field is the same snapshot.
  const asJson = await runCli(['wait', 'asking', '--endpoint', harness.endpointFile, '--json'])
  assert.equal(asJson.code, 4, asJson.stderr)
  const approvalPayload = jsonOf(asJson)
  assert.equal(approvalPayload.stage, 'approval')
  assert.equal(approvalPayload.approvalRequired, true)
  assert.equal(approvalPayload.approvalId, approvalId)
  assert.equal(approvalPayload.taskId, 'asking')
  assert.equal(countOf(asJson.stdout, '"progress"'), 1)
  const nestedApproval = approvalPayload.approval as Record<string, unknown>
  assert.equal(nestedApproval.progress, undefined)
  assert.equal(typeof approvalPayload.progress, 'object')
  assert.equal((approvalPayload.progress as Record<string, unknown>).phase, 'waiting_api')

  const approved = await runCli([
    'approve', approvalId,
    '--endpoint', harness.endpointFile,
    '--wait',
    '--checkpoint', '10',
  ])
  assert.equal(approved.code, 0, approved.stderr)
  assert.match(approved.stdout, new RegExp(`^approval id=${escapeRegExp(approvalId)} task=asking decision=allow outcome=applied$`, 'mu'))
  assert.match(approved.stdout, /^done task=asking sid=session-1 \d+s$/mu)
  assert.deepEqual(port.approvalAnswers, ['allowed-once'])
})

test('approve prints a receipt and exits 0 when --wait is omitted', async () => {
  const port = new FakePort()
  port.approval = { toolName: 'bash' }
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const blocked = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Attempt a shell command.',
    '--task-id', 'receipt',
    '--checkpoint', '10',
  ])
  assert.equal(blocked.code, 4, blocked.stderr)
  const approvalId = /^approval id=(\S+)/mu.exec(blocked.stdout)?.[1]
  assert.ok(approvalId !== undefined)
  if (approvalId === undefined) return

  const receipt = await runCli(['approve', approvalId, '--endpoint', harness.endpointFile])
  assert.equal(receipt.code, 0, receipt.stderr)
  // One receipt line: the `allow` / `reject` spelling the command line uses,
  // not the wire decision, plus the outcome the worker reported.
  assert.match(receipt.stdout, new RegExp(`^approval id=${escapeRegExp(approvalId)} task=receipt decision=allow outcome=applied$`, 'mu'))
  await waitUntil(() => taskState(harness, 'receipt') === 'finished', 'the approved task to finish')

  const receiptJson = await runCli(['approve', approvalId, '--endpoint', harness.endpointFile, '--json'])
  // The approval is no longer pending: the second decision is refused, which is
  // still one compact document.
  assert.equal(receiptJson.code, 1)
  assert.equal(jsonOf(receiptJson).stage, 'error')
})

test('reject --wait records the decision and still waits for the task', async () => {
  const port = new FakePort()
  port.approval = { toolName: 'bash' }
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const blocked = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Attempt a shell command.',
    '--task-id', 'denied',
    '--checkpoint', '10',
  ])
  assert.equal(blocked.code, 4, blocked.stderr)
  const approvalId = /^approval id=(\S+)/mu.exec(blocked.stdout)?.[1]
  assert.ok(approvalId !== undefined)
  if (approvalId === undefined) return

  const rejected = await runCli([
    'reject', approvalId,
    '--endpoint', harness.endpointFile,
    '--reason', 'out of scope',
    '--wait',
    '--checkpoint', '10',
  ])
  assert.equal(rejected.code, 0, rejected.stderr)
  assert.match(rejected.stdout, new RegExp(`^approval id=${escapeRegExp(approvalId)} task=denied decision=reject outcome=applied$`, 'mu'))
  assert.match(rejected.stdout, /^done task=denied sid=session-1 \d+s$/mu)
  assert.deepEqual(port.approvalAnswers, ['rejected'])

  // A decision on an id that is not pending is refused, not retried forever.
  const missing = await runCli(['approve', 'ap-missing', '--endpoint', harness.endpointFile])
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /approve refused/u)
  assert.match(missing.stderr, /not_found|no approval with id/u)
})

test('a question wakes dispatch at 5, an invalid batch stays pending, and --select answers it', async () => {
  const port = new FakePort()
  port.question = {
    questions: [{
      id: 'scope',
      question: 'Which scope should the refactor cover?',
      header: 'Scope',
      detail: 'Pick exactly one.',
      options: [{ label: 'Tool only', description: 'Only the CLI' }, { label: 'Whole repo' }],
    }],
    timed: true,
  }
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const blocked = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Refactor it.',
    '--task-id', 'uncertain',
    '--checkpoint', '10',
  ])
  assert.equal(blocked.code, 5, blocked.stderr)
  assert.match(blocked.stdout, /^question id=q-[0-9a-f]+ task=uncertain timed=true$/mu)
  // One line per question: the id the answer echoes, the prompt, and the
  // numbered labels, with `custom` because the CLI can answer with free text.
  assert.match(
    blocked.stdout,
    /^\[scope\] Which scope should the refactor cover\?: \(1\) Tool only \| \(2\) Whole repo \| custom$/mu,
  )
  assert.match(blocked.stdout, /^  detail: Pick exactly one\.$/mu)
  assert.equal(countOf(blocked.stdout, 'prog:'), 1)
  const questionId = /^question id=(\S+)/mu.exec(blocked.stdout)?.[1]
  assert.ok(questionId !== undefined)
  if (questionId === undefined) return

  // The JSON document keeps one `progress` as well: the embedded request copy
  // is dropped in favour of the top-level field.
  const asJson = await runCli(['wait', 'uncertain', '--endpoint', harness.endpointFile, '--json'])
  assert.equal(asJson.code, 5, asJson.stderr)
  const questionPayload = jsonOf(asJson)
  assert.equal(questionPayload.stage, 'question')
  assert.equal(questionPayload.questionRequired, true)
  assert.equal(questionPayload.timed, true)
  assert.equal((questionPayload.questions as unknown[]).length, 1)
  assert.equal(countOf(asJson.stdout, '"progress"'), 1)
  assert.equal((questionPayload.question as Record<string, unknown>).progress, undefined)
  assert.equal(typeof questionPayload.progress, 'object')

  // A batch naming an unknown question is refused, and the question must remain
  // answerable under the same id.
  const invalid = await runCli([
    'answer', questionId,
    '--endpoint', harness.endpointFile,
    '--answers-json', '{"answers":[{"id":"unknown-question","selected":[]}]}',
  ])
  assert.equal(invalid.code, 1)
  assert.match(invalid.stderr, /question is still pending/u)
  assert.equal(
    harness.server.worker?.getTask('uncertain').progress?.pending_question?.question_id,
    questionId,
  )

  const answered = await runCli([
    'answer', questionId,
    '--endpoint', harness.endpointFile,
    '--select', 'Tool only',
    '--wait',
    '--checkpoint', '10',
  ])
  assert.equal(answered.code, 0, answered.stderr)
  assert.match(answered.stdout, new RegExp(`^question id=${escapeRegExp(questionId)} task=uncertain action=answer outcome=answered$`, 'mu'))
  assert.match(answered.stdout, /^done task=uncertain sid=session-1 \d+s$/mu)
  assert.deepEqual(port.questionAnswers, [
    { kind: 'answered', answers: [{ id: 'scope', selected: ['Tool only'] }] },
  ])
})

test('answer --cancel withdraws a question and --wait resumes waiting', async () => {
  const port = new FakePort()
  port.question = { questions: [{ id: 'q1', question: 'Proceed?' }] }
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const blocked = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Ask first.',
    '--task-id', 'withdrawn',
    '--checkpoint', '10',
  ])
  assert.equal(blocked.code, 5, blocked.stderr)
  // A question with no options is still one line: `[q1] Proceed?`.
  assert.match(blocked.stdout, /^\[q1\] Proceed\?$/mu)
  const questionId = /^question id=(\S+)/mu.exec(blocked.stdout)?.[1]
  assert.ok(questionId !== undefined)
  if (questionId === undefined) return

  const cancelled = await runCli([
    'answer', questionId,
    '--endpoint', harness.endpointFile,
    '--cancel',
    '--reason', 'plan changed',
    '--wait',
    '--checkpoint', '10',
  ])
  assert.equal(cancelled.code, 0, cancelled.stderr)
  assert.match(cancelled.stdout, new RegExp(`^question id=${escapeRegExp(questionId)} task=withdrawn action=cancel outcome=cancelled$`, 'mu'))
  assert.match(cancelled.stdout, /^done task=withdrawn sid=session-1 \d+s$/mu)
  assert.deepEqual(port.questionAnswers, [{ kind: 'cancelled', reason: 'plan changed' }])
})

test('single-question flags refuse a multi-question batch before answering', async () => {
  const port = new FakePort()
  port.question = {
    questions: [
      { id: 'one', question: 'First?' },
      { id: 'two', question: 'Second?' },
    ],
  }
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const blocked = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Ask two things.',
    '--task-id', 'two-questions',
    '--checkpoint', '10',
  ])
  assert.equal(blocked.code, 5, blocked.stderr)
  assert.match(blocked.stdout, /^\[one\] First\?$/mu)
  assert.match(blocked.stdout, /^\[two\] Second\?$/mu)
  const questionId = /^question id=(\S+)/mu.exec(blocked.stdout)?.[1]
  assert.ok(questionId !== undefined)
  if (questionId === undefined) return

  const refused = await runCli([
    'answer', questionId,
    '--endpoint', harness.endpointFile,
    '--select', 'one',
  ])
  assert.equal(refused.code, 2)
  assert.match(refused.stderr, /exactly one question/u)
  assert.equal(port.questionAnswers.length, 0)

  // The complete batch is still the way to answer it, and without `--wait` the
  // receipt is what the orchestrator reads.
  const answered = await runCli([
    'answer', questionId,
    '--endpoint', harness.endpointFile,
    '--answers-json', '{"answers":[{"id":"one","selected":["a"]},{"id":"two","selected":[]}]}',
  ])
  assert.equal(answered.code, 0, answered.stderr)
  assert.match(answered.stdout, new RegExp(`^question id=${escapeRegExp(questionId)} task=two-questions action=answer outcome=answered$`, 'mu'))
  assert.equal(port.questionAnswers[0]?.kind, 'answered')
  await waitUntil(() => taskState(harness, 'two-questions') === 'finished', 'the answered task to finish')
})

test('cancel reports a queued branch, a running branch, and an unknown id', async () => {
  const port = new FakePort()
  port.holdAll = true
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const first = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--session', 's1',
    '--body', 'Run for a while.',
    '--task-id', 'a',
    '--no-wait',
  ])
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.stdout.trim(), 'queued task=a sid=s1')
  const second = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--session', 's1',
    '--body', 'Wait behind it.',
    '--task-id', 'b',
    '--no-wait',
  ])
  assert.equal(second.code, 0, second.stderr)
  assert.equal(second.stdout.trim(), 'queued task=b sid=s1')
  await waitUntil(() => taskState(harness, 'a') === 'running', 'the first task to start')
  assert.equal(taskState(harness, 'b'), 'queued')

  // A busy worker says so on the second `status` line, and each task query
  // answers with its own stage token.
  const busy = await runCli(['status', '--endpoint', harness.endpointFile])
  assert.equal(busy.code, 0, busy.stderr)
  assert.match(busy.stdout, /^running=a queued=1$/mu)

  const queuedView = await runCli(['task', 'b', '--endpoint', harness.endpointFile])
  assert.equal(queuedView.code, 0, queuedView.stderr)
  assert.equal(queuedView.stdout.trim(), 'queued task=b')

  const runningView = await runCli(['task', 'a', '--endpoint', harness.endpointFile])
  assert.equal(runningView.code, 0, runningView.stderr)
  assert.match(runningView.stdout, /^running task=a elapsed=\d+s phase=waiting_api calls=0$/mu)

  const dequeued = await runCli([
    'cancel', 'b',
    '--endpoint', harness.endpointFile,
    '--reason', 'not needed',
  ])
  assert.equal(dequeued.code, 0, dequeued.stderr)
  assert.equal(dequeued.stdout.trim(), 'cancel task=b outcome=cancelled_queued')
  assert.match(harness.server.worker?.getTask('b').result?.body ?? '', /Reason: not needed/u)

  const stopping = await runCli([
    'cancel', 'a',
    '--endpoint', harness.endpointFile,
    '--reason', 'stop it',
  ])
  assert.equal(stopping.code, 0, stopping.stderr)
  assert.equal(stopping.stdout.trim(), 'cancel task=a outcome=cancelling_running')
  await waitUntil(() => taskState(harness, 'a') === 'finished', 'the running task to settle')
  assert.match(harness.server.worker?.getTask('a').result?.body ?? '', /Reason: stop it/u)

  // Nothing runs and nothing queues, so only the most recent result is left.
  const settled = await runCli(['status', '--endpoint', harness.endpointFile])
  assert.equal(settled.code, 0, settled.stderr)
  assert.equal(settled.stdout.trim().split('\n')[1], 'last=a:error')

  const unknown = await runCli(['cancel', 'never', '--endpoint', harness.endpointFile])
  assert.equal(unknown.code, 1)
  assert.equal(unknown.stdout.trim(), 'cancel task=never outcome=unknown')
  assert.match(unknown.stderr, /never saw that task id|no task or finished result/u)
})

test('cancel reports already_finished without overwriting the stored result', async () => {
  const port = new FakePort()
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const dispatched = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Finish immediately.',
    '--task-id', 'done-already',
    '--checkpoint', '10',
  ])
  assert.equal(dispatched.code, 0, dispatched.stderr)

  const again = await runCli(['cancel', 'done-already', '--endpoint', harness.endpointFile])
  assert.equal(again.code, 0, again.stderr)
  assert.equal(again.stdout.trim(), 'cancel task=done-already outcome=already_finished')
  assert.equal(harness.server.worker?.getTask('done-already').result?.status, 'done')

  // The stored result is still readable through `task`, in the same form a
  // `dispatch` that waited would have printed.
  const view = await runCli(['task', 'done-already', '--endpoint', harness.endpointFile])
  assert.equal(view.code, 0, view.stderr)
  assert.match(view.stdout, /^done task=done-already sid=session-1 \d+s$/mu)
  assert.match(view.stdout, /^---$/mu)
  assert.match(view.stdout, /^Summary: all checks passed\.$/mu)
})

test('a malformed command line exits 2 without touching the worker', async () => {
  const port = new FakePort()
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const relativeCwd = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', 'relative/path',
    '--body', 'Nope.',
  ])
  assert.equal(relativeCwd.code, 2)
  assert.match(relativeCwd.stderr, /--cwd must be an absolute path/u)

  const badMode = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--mode', 'god',
    '--body', 'Nope.',
  ])
  assert.equal(badMode.code, 2)
  assert.match(badMode.stderr, /--mode must be one of/u)

  const compact = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--compact',
    '--body', 'Nope.',
  ])
  assert.equal(compact.code, 2)
  assert.match(compact.stderr, /--compact requires --session/u)

  const emptyBody = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
  ])
  assert.equal(emptyBody.code, 2)
  assert.match(emptyBody.stderr, /task body is empty/u)

  const bothCheckpoints = await runCli([
    'wait', 'x',
    '--endpoint', harness.endpointFile,
    '--checkpoint', '1',
    '--wait-sec', '2',
  ])
  assert.equal(bothCheckpoints.code, 2)
  assert.match(bothCheckpoints.stderr, /the same option/u)

  assert.equal(port.prompts.length, 0)
})

test('a worker that stops mid-wait is reported as unreachable with exit 2', async () => {
  const port = new FakePort()
  port.holdAll = true
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const dispatched = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--body', 'Do not finish.',
    '--task-id', 'orphan',
    '--no-wait',
  ])
  assert.equal(dispatched.code, 0, dispatched.stderr)
  await waitUntil(() => taskState(harness, 'orphan') === 'running', 'the orphaned task to start')

  // Start the wait, give it time to subscribe, then take the worker away. The
  // stream ends without a terminal event, which must not look like success.
  const waiting = runCli(['wait', 'orphan', '--endpoint', harness.endpointFile, '--checkpoint', '30'])
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  await harness.server.stop()

  const result = await waiting
  assert.equal(result.code, 2)
  assert.match(result.stderr, /event stream|cannot reach|closed before/u)
})

test('dispatch reads a multi-line work order from stdin', async () => {
  const port = new FakePort()
  const harness = await startServer(port)
  const cwd = await makeCwd()

  const result = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--mode', 'read-only',
    '--task-id', 'stdin-task',
    '--checkpoint', '10',
  ], 'First line.\nSecond line.\n')
  assert.equal(result.code, 0, result.stderr)
  assert.match(port.prompts[0]?.prompt ?? '', /First line\.\nSecond line\./u)
  assert.equal(port.prompts[0]?.mode, 'read-only')
})

test('remotes lists machines and anchors as tables, and reports unavailable plainly', async () => {
  const bare = await startServer(new FakePort())
  const unavailable = await runCli(['remotes', '--endpoint', bare.endpointFile])
  assert.equal(unavailable.code, 0, unavailable.stderr)
  assert.equal(unavailable.stdout.trim(), 'remotes: unavailable')
  const unavailableJson = await runCli(['remotes', '--endpoint', bare.endpointFile, '--json'])
  assert.equal(unavailableJson.code, 0, unavailableJson.stderr)
  const barePayload = jsonOf(unavailableJson)
  assert.equal(barePayload.available, false)
  assert.deepEqual(barePayload.machines, [])
  assert.deepEqual(barePayload.anchors, [])

  const remote = new FakeRemote()
  remote.ensureAnchor('build-box', '/srv/app')
  const harness = await startServer(new FakePort(), { remote })
  const listing = await runCli(['remotes', '--endpoint', harness.endpointFile])
  assert.equal(listing.code, 0, listing.stderr)
  assert.match(listing.stdout, /^machines: 2$/mu)
  assert.match(listing.stdout, /^id \| kind \| name \| target \| workspace$/mu)
  assert.match(listing.stdout, /^build-box \| ssh \| Build Box \| root@1\.2\.3\.4 \| \/srv$/mu)
  assert.match(listing.stdout, /^gpu \| ssh \| GPU \| dev@gpu\.local:2222 \| \/home\/dev$/mu)
  assert.match(listing.stdout, /^anchors: 1$/mu)
  assert.match(listing.stdout, /^kind \| target \| dir$/mu)
  assert.match(listing.stdout, /^ssh \| root@1\.2\.3\.4:\/srv\/app \| \/anchors\/build-box\/srv\/app$/mu)

  const asJson = await runCli(['remotes', '--endpoint', harness.endpointFile, '--json'])
  assert.equal(asJson.code, 0, asJson.stderr)
  const payload = jsonOf(asJson)
  assert.equal(payload.available, true)
  assert.equal((payload.machines as unknown[]).length, 2)
  assert.equal((payload.anchors as unknown[]).length, 1)

  // Legacy summaries without `kind` default to ssh, and WSL machines/anchors
  // render as `wsl:<distro>` coordinates rather than `@wsl:0`.
  const mixed = new FakeRemote([...FAKE_MACHINES, FAKE_WSL_MACHINE])
  mixed.ensureAnchor('build-box', '/srv/app')
  mixed.ensureAnchor('wsl:Ubuntu', '/home/app')
  const mixedHarness = await startServer(new FakePort(), { remote: mixed })
  const mixedListing = await runCli(['remotes', '--endpoint', mixedHarness.endpointFile])
  assert.equal(mixedListing.code, 0, mixedListing.stderr)
  assert.match(mixedListing.stdout, /^machines: 3$/mu)
  assert.match(mixedListing.stdout, /^gpu \| ssh \| GPU \| dev@gpu\.local:2222 \| \/home\/dev$/mu)
  assert.match(mixedListing.stdout, /^wsl:Ubuntu \| wsl \| Ubuntu \| wsl:Ubuntu \| -$/mu)
  assert.match(mixedListing.stdout, /^anchors: 2$/mu)
  assert.match(mixedListing.stdout, /^ssh \| root@1\.2\.3\.4:\/srv\/app \| \/anchors\/build-box\/srv\/app$/mu)
  assert.match(mixedListing.stdout, /^wsl \| wsl:Ubuntu:\/home\/app \| \/anchors\/wsl:Ubuntu\/home\/app$/mu)
  assert.ok(!mixedListing.stdout.includes('@wsl:0'), mixedListing.stdout)

  const mixedJson = await runCli(['remotes', '--endpoint', mixedHarness.endpointFile, '--json'])
  assert.equal(mixedJson.code, 0, mixedJson.stderr)
  const mixedPayload = jsonOf(mixedJson)
  const wslMachine = (mixedPayload.machines as Record<string, unknown>[])
    .find(machine => machine.id === 'wsl:Ubuntu')
  assert.equal(wslMachine?.kind, 'wsl')
  assert.equal(wslMachine?.distro, 'Ubuntu')
  const wslAnchor = (mixedPayload.anchors as Record<string, unknown>[])
    .find(anchor => anchor.dir === '/anchors/wsl:Ubuntu/home/app')
  assert.equal(wslAnchor?.kind, 'wsl')
  assert.equal(wslAnchor?.distro, 'Ubuntu')
})

test('dispatch --remote runs in the ensured anchor and refuses flag combinations', async () => {
  const port = new FakePort()
  const remote = new FakeRemote()
  const harness = await startServer(port, { remote })
  const cwd = await makeCwd()

  const result = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--remote', 'build-box:/srv/app',
    '--mode', 'edit',
    '--body', 'Work on the remote tree.',
    '--task-id', 'remote-1',
    '--checkpoint', '10',
  ])
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /^done task=remote-1 sid=session-1 \d+s$/mu)
  assert.deepEqual(port.created, ['/anchors/build-box/srv/app'])

  // The SSH-coordinate spelling splits at the first `:/` just the same.
  const byCoordinate = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--remote', 'root@1.2.3.4:22:/srv/other',
    '--body', 'Another remote directory.',
    '--task-id', 'remote-2',
    '--no-wait',
  ])
  assert.equal(byCoordinate.code, 0, byCoordinate.stderr)
  await waitUntil(() => taskState(harness, 'remote-2') === 'finished', 'the coordinate task to finish')
  assert.deepEqual(port.created, ['/anchors/build-box/srv/app', '/anchors/build-box/srv/other'])

  const both = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--remote', 'build-box:/srv/app',
    '--body', 'Ambiguous.',
  ])
  assert.equal(both.code, 2)
  assert.match(both.stderr, /exactly one of --cwd/u)

  const neither = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--body', 'Nowhere.',
  ])
  assert.equal(neither.code, 2)
  assert.match(neither.stderr, /exactly one of --cwd/u)

  const malformed = await runCli([
    'dispatch',
    '--endpoint', harness.endpointFile,
    '--remote', 'no-slash-after-colon',
    '--body', 'Malformed.',
  ])
  assert.equal(malformed.code, 2)
  assert.match(malformed.stderr, /--remote must be/u)
  assert.equal(port.created.length, 2)
})

test('dispatch --remote parses WSL specs and resolves them to WSL anchors', async () => {
  const port = new FakePort()
  const remote = new FakeRemote([
    ...FAKE_MACHINES,
    FAKE_WSL_MACHINE,
    { id: 'user-host', name: 'User Host', host: 'host', port: 2222, username: 'user', workspace: '/srv', color: '#123456' },
  ])
  const harness = await startServer(port, { remote })

  const specs: readonly [string, string][] = [
    ['wsl:Ubuntu:/home/app', '/anchors/wsl:Ubuntu/home/app'],
    ['wsl:default:/tmp', '/anchors/wsl:Ubuntu/tmp'],
    ['wsl:/tmp', '/anchors/wsl:Ubuntu/tmp'],
    ['Ubuntu:/home/app', '/anchors/wsl:Ubuntu/home/app'],
    ['user@host:2222:/srv/app', '/anchors/user-host/srv/app'],
  ]
  for (const [index, [spec, dir]] of specs.entries()) {
    const result = await runCli([
      'dispatch',
      '--endpoint', harness.endpointFile,
      '--remote', spec,
      '--mode', 'read-only',
      '--body', 'Inspect the remote tree.',
      '--task-id', `wsl-parse-${String(index)}`,
      '--checkpoint', '10',
    ])
    assert.equal(result.code, 0, `${spec}: ${result.stderr}`)
    assert.equal(port.created[index], dir, spec)
  }
  assert.deepEqual(remote.ensured, [
    { machineQuery: 'wsl:Ubuntu', remotePath: '/home/app' },
    { machineQuery: 'wsl:default', remotePath: '/tmp' },
    { machineQuery: 'wsl', remotePath: '/tmp' },
    { machineQuery: 'Ubuntu', remotePath: '/home/app' },
    { machineQuery: 'user@host:2222', remotePath: '/srv/app' },
  ])
})

test('exec prints the verdict line and raw streams, and mirrors the exit code', async () => {
  const exec = new FakeExec()
  const harness = await startServer(new FakePort(), { exec })
  const cwd = await makeCwd()

  const ran = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
  ], 'echo hello')
  assert.equal(ran.code, 0, ran.stderr)
  assert.match(ran.stdout, /^ok exit=0 1\.2s$/mu)
  assert.match(ran.stdout, /^---$/mu)
  assert.ok(ran.stdout.includes('hello\n'), ran.stdout)
  assert.equal(exec.calls[0]?.command, 'echo hello')
  assert.equal(exec.calls[0]?.mode, 'read-only')
  assert.equal(exec.calls[0]?.timeoutMs, 30_000)

  const script = join(cwd, 'script.sh')
  await writeFile(script, 'echo hello world\n', 'utf8')
  const fromFile = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--mode', 'edit',
    '--timeout', '5',
    '--command-file', script,
  ])
  assert.equal(fromFile.code, 0, fromFile.stderr)
  assert.equal(exec.calls[1]?.command, 'echo hello world\n')
  assert.equal(exec.calls[1]?.mode, 'edit')
  assert.equal(exec.calls[1]?.timeoutMs, 5000)

  exec.respond = input => ({
    ok: false,
    cwd: input.cwd,
    exitCode: 3,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 250,
    stdout: '',
    stderr: 'boom\n',
  })
  const failed = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
  ], 'false')
  assert.equal(failed.code, 1)
  assert.match(failed.stdout, /^error exit=3 0\.3s$/mu)
  assert.match(failed.stdout, /^\[stderr\]$/mu)
  assert.ok(failed.stdout.includes('boom'), failed.stdout)

  exec.respond = undefined
  const asJson = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--json',
  ], 'echo hello')
  assert.equal(asJson.code, 0, asJson.stderr)
  const payload = jsonOf(asJson)
  assert.equal(payload.ok, true)
  assert.equal(payload.exitCode, 0)
  assert.equal(payload.stdout, 'hello\n')
})

test('exec --remote annotates the verdict line with the remote target', async () => {
  const remote = new FakeRemote()
  const exec = new FakeExec()
  const harness = await startServer(new FakePort(), { remote, exec })

  const ran = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--remote', 'dev@gpu.local:/home/dev/app',
  ], 'pwd')
  assert.equal(ran.code, 0, ran.stderr)
  assert.match(ran.stdout, /^ok exit=0 1\.2s \[remote=dev@gpu\.local:2222:\/home\/dev\/app\]$/mu)
  assert.equal(exec.calls[0]?.cwd, '/anchors/gpu/home/dev/app')

  const asJson = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--remote', 'build-box:/srv/app',
    '--json',
  ], 'pwd')
  assert.equal(asJson.code, 0, asJson.stderr)
  const payload = jsonOf(asJson)
  assert.equal(payload.remote, 'root@1.2.3.4:/srv/app')
  assert.equal(payload.cwd, '/anchors/build-box/srv/app')
})

test('exec --remote annotates a WSL target as wsl:<distro>:/path', async () => {
  const remote = new FakeRemote([...FAKE_MACHINES, FAKE_WSL_MACHINE])
  const exec = new FakeExec()
  const harness = await startServer(new FakePort(), { remote, exec })

  const ran = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--remote', 'wsl:Ubuntu:/home/app',
  ], 'pwd')
  assert.equal(ran.code, 0, ran.stderr)
  assert.match(ran.stdout, /^ok exit=0 1\.2s \[remote=wsl:Ubuntu:\/home\/app\]$/mu)
  assert.equal(exec.calls[0]?.cwd, '/anchors/wsl:Ubuntu/home/app')
  assert.equal(exec.calls[0]?.remote, 'wsl:Ubuntu:/home/app')

  const asJson = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--remote', 'wsl:default:/home/app',
    '--json',
  ], 'pwd')
  assert.equal(asJson.code, 0, asJson.stderr)
  const payload = jsonOf(asJson)
  assert.equal(payload.remote, 'wsl:Ubuntu:/home/app')
  assert.equal(payload.cwd, '/anchors/wsl:Ubuntu/home/app')
})

test('exec refuses malformed command lines with exit 2 before any command runs', async () => {
  const exec = new FakeExec()
  const harness = await startServer(new FakePort(), { exec })
  const cwd = await makeCwd()

  const neither = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
  ], 'echo hi')
  assert.equal(neither.code, 2)
  assert.match(neither.stderr, /exactly one of --cwd/u)

  const both = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--remote', 'build-box:/srv/app',
  ], 'echo hi')
  assert.equal(both.code, 2)
  assert.match(both.stderr, /exactly one of --cwd/u)

  const noCommand = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
  ])
  assert.equal(noCommand.code, 2)
  assert.match(noCommand.stderr, /requires a command/u)
  assert.match(noCommand.stderr, /stdin|--command-file/u)

  const badMode = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--mode', 'god',
  ], 'echo hi')
  assert.equal(badMode.code, 2)
  assert.match(badMode.stderr, /--mode must be one of/u)

  // Inline commands are refused whatever spelling carried them: the script
  // must arrive whole, via stdin or a file, never flattened by a shell.
  const positional = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--',
    'echo',
    'hi',
  ], 'echo hi')
  assert.equal(positional.code, 2)
  assert.match(positional.stderr, /stdin|--command-file/u)

  const inline = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--command', 'echo hi',
  ])
  assert.equal(inline.code, 2)
  assert.match(inline.stderr, /stdin|--command-file/u)

  const missingFile = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--command-file', join(cwd, 'no-such-script.sh'),
  ])
  assert.equal(missingFile.code, 2)
  assert.match(missingFile.stderr, /--command-file/u)
  assert.deepEqual(exec.calls, [])
})

test('exec --max-chars caps text output with a hint while --json stays lossless', async () => {
  const exec = new FakeExec()
  const long = 'x'.repeat(20_000)
  exec.respond = input => ({
    ok: true,
    cwd: input.cwd,
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 10,
    stdout: long,
    stderr: '',
  })
  const harness = await startServer(new FakePort(), { exec })
  const cwd = await makeCwd()

  const capped = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
  ], 'echo long')
  assert.equal(capped.code, 0, capped.stderr)
  assert.match(capped.stdout, /^ok exit=0 /mu)
  assert.ok(
    capped.stdout.includes('…[truncated, pass --max-chars 16000 or --json for full output]'),
    capped.stdout.slice(0, 200),
  )
  assert.ok(capped.stdout.trim().length <= 16000, String(capped.stdout.trim().length))
  assert.ok(!capped.stdout.includes(long))

  const small = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--max-chars', '2000',
  ], 'echo long')
  assert.equal(small.code, 0, small.stderr)
  assert.ok(small.stdout.includes('pass --max-chars 2000 or --json'), small.stdout.slice(0, 200))
  assert.ok(small.stdout.trim().length <= 2000, String(small.stdout.trim().length))

  const asJson = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--json',
  ], 'echo long')
  assert.equal(asJson.code, 0, asJson.stderr)
  assert.equal(jsonOf(asJson).stdout, long)
})

test('exec surfaces a 502 exec_failed operational error and exits 2', async () => {
  const exec = new FakeExec()
  exec.failWith = new Error("cannot use remote working directory '/missing': No such file or directory")
  const harness = await startServer(new FakePort(), { exec })
  const cwd = await makeCwd()

  const ran = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
  ], 'echo hi')
  assert.equal(ran.code, 2)
  assert.match(ran.stderr, /cannot use remote working directory/u)

  const asJson = await runCli([
    'exec',
    '--endpoint', harness.endpointFile,
    '--cwd', cwd,
    '--json',
  ], 'echo hi')
  assert.equal(asJson.code, 2)
  const payload = jsonOf(asJson)
  assert.equal(payload.stage, 'unreachable')
  assert.match(String(payload.error), /cannot use remote working directory/u)
})

test('sessions shows the remote target in place of the anchor cwd', async () => {
  const port = new FakePort()
  port.statuses.set('s1', 'idle')
  port.measurement = { contextTokens: 1000, contextWindow: 4000 }
  const remote = new FakeRemote()
  const ensured = remote.ensureAnchor('build-box', '/srv/app')
  port.summaries = [
    { session_id: 's1', state: 'idle', cwd: ensured.dir },
    { session_id: 's2', state: 'idle', cwd: '/work/local' },
  ]
  const harness = await startServer(port, { remote })

  const listing = await runCli(['sessions', '--endpoint', harness.endpointFile])
  assert.equal(listing.code, 0, listing.stderr)
  assert.match(listing.stdout, /^s1 \| idle \| 0 \| root@1\.2\.3\.4:\/srv\/app$/mu)
  assert.match(listing.stdout, /^s2 \| idle \| 0 \| \/work\/local$/mu)

  const asJson = await runCli(['sessions', '--endpoint', harness.endpointFile, '--json'])
  assert.equal(asJson.code, 0, asJson.stderr)
  const sessions = jsonOf(asJson).sessions as Record<string, unknown>[]
  assert.equal(sessions[0]?.remote, 'root@1.2.3.4:/srv/app')
  assert.equal(sessions[0]?.cwd, '/anchors/build-box/srv/app')
  assert.equal(sessions[1]?.remote, undefined)

  const one = await runCli(['session', 's1', '--endpoint', harness.endpointFile])
  assert.equal(one.code, 0, one.stderr)
  assert.match(one.stdout, /remote=root@1\.2\.3\.4:\/srv\/app/u)
})

/**
 * Escape one literal string for use inside a regular expression.
 * @param text - literal text.
 * @returns the escaped pattern.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}
