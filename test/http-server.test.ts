/**
 * The local HTTP + SSE surface, exercised over a real loopback socket.
 *
 * Every test drives the server the way the upstream client will: read the
 * discovery file, present the token, and follow an event stream. The worker
 * behind it is a fake port, so the assertions are about the protocol rather
 * than about a live harness.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { CANCELLED_ABORT } from '../src/dispatch.ts'
import type {
  ApprovalAnswer,
  ApprovalRequestInfo,
  QuestionAnswerResult,
  QuestionRequestInfo,
  RunOptions,
  RunOutcome,
  SessionPort,
  SessionStatus,
  SessionSummary,
} from '../src/dispatch.ts'
import { InboxHttpServer, type InboxEndpoint } from '../src/http-server.ts'
import type { ContextMeasurement } from '../src/measure.ts'
import type { ProgressEvent } from '../src/progress.ts'
import type { AskUserQuestionItem } from '../src/question.ts'
import { WorkerEngine, type TaskView, type WorkerEngineConfig } from '../src/worker-engine.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

/** Servers this test started, stopped when it finishes. */
const servers: InboxHttpServer[] = []

/** Problems the server reported instead of throwing. */
const warnings: string[] = []

after(async () => {
  await Promise.all(servers.map(server => server.stop()))
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Logger that records what it was told. */
const logger = {
  /**
   * @param message - what failed.
   */
  warn(message: string): void {
    warnings.push(message)
  },
}

/** A port whose answers each test controls. */
class FakePort implements SessionPort {
  readonly created: string[] = []
  readonly statuses = new Map<string, SessionStatus>()
  readonly emits: ProgressEvent[] = []
  outcome: RunOutcome = { kind: 'settled', text: 'All done.', reason: { kind: 'completed' } }
  /** Whether every run is held until a test releases it. */
  holdAll = false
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
  readonly approvalRequests: ApprovalRequestInfo[] = []
  readonly approvalAnswers: ApprovalAnswer[] = []
  /** When set, the run asks its question forwarder before it settles. */
  question:
    | {
      readonly questions: readonly AskUserQuestionItem[]
      readonly callId?: string
      readonly timed?: boolean
    }
    | undefined
  readonly questionRequests: QuestionRequestInfo[] = []
  readonly questionAnswers: QuestionAnswerResult[] = []
  measurement: ContextMeasurement | undefined
  live: ContextMeasurement | undefined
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
   * @param _cwd - directory the conversation is created in.
   * @returns a fresh session id.
   */
  async create(_cwd: string): Promise<string> {
    this.created.push(_cwd)
    this.createdCount += 1
    return `session-${String(this.createdCount)}`
  }

  /**
   * @param sessionId - session prompted.
   * @param _prompt - model-visible text.
   * @param options - sandbox mode, cancellation, and forwarding sinks.
   * @returns how the turn ended.
   */
  async run(sessionId: string, _prompt: string, options: RunOptions): Promise<RunOutcome> {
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
      await new Promise<void>((resolve) => {
        const waiting = this.releases.get(sessionId) ?? []
        waiting.push(resolve)
        this.releases.set(sessionId, waiting)
        const stop = (): void => { resolve() }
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
    return this.live
  }

  /**
   * @returns the summaries this fake was told to report.
   */
  listSessions(): readonly SessionSummary[] {
    return this.summaries ?? []
  }
}

/** One running server and the facts a client needs to talk to it. */
interface Harness {
  readonly server: InboxHttpServer
  readonly endpoint: InboxEndpoint
  readonly host: FakePort
}

/** Configuration overrides one test may set. */
interface ServerOverrides {
  readonly maxBodyBytes?: number
  readonly pingIntervalMs?: number
  readonly forwardApprovals?: boolean
  readonly forwardQuestions?: boolean
}

/**
 * Start one server on an ephemeral port and read its discovery file.
 * @param host - fake host capabilities.
 * @param overrides - configuration differences from the defaults.
 * @returns the harness.
 */
async function startServer(host: FakePort, overrides: ServerOverrides = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-inbox-http-'))
  created.push(dir)
  const endpointFile = join(dir, 'server.json')
  const config: WorkerEngineConfig = {
    forwardApprovals: overrides.forwardApprovals ?? true,
    forwardQuestions: overrides.forwardQuestions ?? true,
    maxResultChars: 2000,
    maxProgressChars: 2000,
    maxFinishedTasks: 200,
  }
  const server = new InboxHttpServer({
    createEngine: () => new WorkerEngine({ port: host, config: () => config, logger }),
    endpointFile: () => endpointFile,
    logger,
    ...(overrides.maxBodyBytes === undefined ? {} : { maxBodyBytes: overrides.maxBodyBytes }),
    ...(overrides.pingIntervalMs === undefined ? {} : { pingIntervalMs: overrides.pingIntervalMs }),
  })
  await server.start(0)
  servers.push(server)
  const endpoint = JSON.parse(await readFile(endpointFile, 'utf8')) as InboxEndpoint
  return { server, endpoint, host }
}

/** One HTTP response reduced to what these tests read. */
interface HttpResult {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

/** Options one API call may carry. */
interface CallOptions {
  /** Token to present; `null` sends no Authorization header at all. */
  readonly token?: string | null
  /** JSON body to serialize. */
  readonly body?: unknown
  /** Raw body text, for malformed-JSON and size tests. */
  readonly text?: string
  /** Extra headers, including a Host override. */
  readonly headers?: Record<string, string>
}

/**
 * Send one request to a harness over a fresh connection.
 * @param harness - running server.
 * @param method - HTTP method.
 * @param path - request path.
 * @param options - body, token, and extra headers.
 * @returns the response.
 */
async function call(
  harness: Harness,
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { connection: 'close', ...options.headers }
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? harness.endpoint.token}`
  let payload: string | undefined
  if (options.text !== undefined) {
    payload = options.text
  } else if (options.body !== undefined) {
    payload = JSON.stringify(options.body)
    headers['content-type'] = 'application/json'
  }
  if (payload !== undefined) headers['content-length'] = String(Buffer.byteLength(payload))
  return await new Promise<HttpResult>((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: harness.endpoint.port,
      method,
      path,
      headers,
      agent: false,
    }, (res: IncomingMessage) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

/**
 * Parse one JSON response.
 * @param result - HTTP response.
 * @returns the parsed body.
 */
function jsonOf<T = Record<string, unknown>>(result: HttpResult): T {
  return JSON.parse(result.body) as T
}

/**
 * Wait until a condition holds.
 * @param condition - predicate to poll.
 * @param timeoutMs - how long to wait.
 */
async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * Read one task over HTTP.
 * @param harness - running server.
 * @param taskId - task to read.
 * @returns the task view.
 */
async function task(harness: Harness, taskId: string): Promise<TaskView> {
  const result = await call(harness, 'GET', `/v1/tasks/${encodeURIComponent(taskId)}`)
  assert.equal(result.status, 200)
  return jsonOf<TaskView>(result)
}

/**
 * Wait until one task reaches a state.
 * @param harness - running server.
 * @param taskId - task to poll.
 * @param state - state to wait for.
 */
async function waitForState(harness: Harness, taskId: string, state: string): Promise<void> {
  await waitUntil(async () => (await task(harness, taskId)).state === state)
}

/** One event an event stream delivered. */
interface SseEvent {
  readonly event: string
  readonly data: unknown
}

/** A streaming reader over one task's event stream. */
class SseReader {
  private readonly req: ClientRequest
  private readonly queued: SseEvent[] = []
  private buffer = ''
  private ended = false
  private pings = 0

  /**
   * @param req - request that opened the stream.
   * @param res - streaming response.
   */
  constructor(req: ClientRequest, res: IncomingMessage) {
    this.req = req
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => {
      this.buffer += chunk
      this.drain()
    })
    res.on('end', () => { this.ended = true })
    res.on('close', () => { this.ended = true })
    res.on('error', () => { this.ended = true })
  }

  /** Split every complete SSE block out of the buffer. */
  private drain(): void {
    for (;;) {
      const index = this.buffer.indexOf('\n\n')
      if (index < 0) return
      const block = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 2)
      if (block.startsWith(':')) {
        this.pings += 1
        continue
      }
      let event = 'message'
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) event = line.slice('event:'.length).trim()
        else if (line.startsWith('data:')) data += line.slice('data:'.length).trimStart()
      }
      if (data !== '') this.queued.push({ event, data: JSON.parse(data) as unknown })
    }
  }

  /**
   * Read the next event.
   * @param timeoutMs - how long to wait.
   * @returns the event, or `undefined` when the stream ended.
   */
  async next(timeoutMs = 3000): Promise<SseEvent | undefined> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const event = this.queued.shift()
      if (event !== undefined) return event
      if (this.ended) return undefined
      if (Date.now() > deadline) throw new Error('timed out waiting for an SSE event')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }

  /**
   * Read until one event type arrives, skipping the others.
   * @param type - event type to wait for.
   * @param timeoutMs - how long to wait.
   * @returns the event of that type.
   */
  async until(type: string, timeoutMs = 3000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const event = await this.next(Math.max(1, deadline - Date.now()))
      if (event === undefined) throw new Error(`stream ended before the ${type} event`)
      if (event.event === type) return event
    }
  }

  /** Abandon the stream. */
  close(): void {
    this.req.destroy()
  }

  /** @returns how many heartbeat comments the stream delivered. */
  get pingCount(): number {
    return this.pings
  }
}

/**
 * Open one task's event stream.
 * @param harness - running server.
 * @param taskId - task to watch.
 * @returns the reader, once the response headers arrived.
 */
async function openEvents(harness: Harness, taskId: string): Promise<SseReader> {
  const req = httpRequest({
    hostname: '127.0.0.1',
    port: harness.endpoint.port,
    method: 'GET',
    path: `/v1/tasks/${encodeURIComponent(taskId)}/events`,
    headers: {
      authorization: `Bearer ${harness.endpoint.token}`,
      accept: 'text/event-stream',
      connection: 'keep-alive',
    },
    agent: false,
  })
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    req.once('error', reject)
    req.once('response', resolve)
    req.end()
  })
  return new SseReader(req, res)
}

test('the discovery file names the running server and its token', async () => {
  const harness = await startServer(new FakePort())
  assert.equal(harness.endpoint.version, 1)
  assert.equal(harness.endpoint.pid, process.pid)
  assert.match(harness.endpoint.token, /^[0-9a-f]{64}$/u)
  assert.equal(harness.endpoint.url, `http://127.0.0.1:${String(harness.endpoint.port)}`)
  assert.equal(Number.isNaN(Date.parse(harness.endpoint.startedAt)), false)
  const status = harness.server.status()
  assert.equal(status.listening, true)
  assert.equal(status.url, harness.endpoint.url)
  assert.equal(status.port, harness.endpoint.port)
  assert.match(status.endpointFile, /server\.json$/u)
})

test('the status route reports the endpoint and the worker counters', async () => {
  const harness = await startServer(new FakePort())
  const result = await call(harness, 'GET', '/v1/status')
  assert.equal(result.status, 200)
  const body = jsonOf(result)
  assert.equal(body.url, harness.endpoint.url)
  assert.equal(body.port, harness.endpoint.port)
  assert.equal(body.pid, process.pid)
  assert.equal(body.startedAt, harness.endpoint.startedAt)
  assert.deepEqual(body.stats, { submitted: 0, finished: 0, cancelled: 0 })
  assert.deepEqual(body.runningIds, [])
  assert.deepEqual(body.queuedIds, [])
})

test('every API route requires the bearer token', async () => {
  const harness = await startServer(new FakePort())
  const missing = await call(harness, 'GET', '/v1/status', { token: null })
  assert.equal(missing.status, 401)
  assert.match(missing.headers['www-authenticate'] ?? '', /Bearer/u)
  assert.equal((await call(harness, 'GET', '/v1/status', { token: 'wrong' })).status, 401)
  assert.equal((await call(harness, 'GET', '/v1/status', { token: '0'.repeat(64) })).status, 401)
  assert.equal((await call(harness, 'GET', '/v1/status', { token: harness.endpoint.token })).status, 200)
})

test('a request addressed to another host is refused before the token is read', async () => {
  const harness = await startServer(new FakePort())
  const hostile = await call(harness, 'GET', '/v1/status', { token: null, headers: { host: 'evil.example' } })
  assert.equal(hostile.status, 403)
  const rebinding = await call(harness, 'GET', '/v1/status', { headers: { host: '127.0.0.1.evil.example' } })
  assert.equal(rebinding.status, 403)
  const ipv6 = await call(harness, 'GET', '/v1/status', { headers: { host: '[::1]' } })
  assert.equal(ipv6.status, 403)
  const localhost = await call(harness, 'GET', '/v1/status', {
    headers: { host: `localhost:${String(harness.endpoint.port)}` },
  })
  assert.equal(localhost.status, 200)
})

test('unknown routes are 404 and known routes with the wrong method are 405', async () => {
  const harness = await startServer(new FakePort())
  const unknown = await call(harness, 'GET', '/v1/nowhere')
  assert.equal(unknown.status, 404)
  const outside = await call(harness, 'GET', '/health')
  assert.equal(outside.status, 404)
  const wrongMethod = await call(harness, 'GET', '/v1/tasks')
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')
  const statusPost = await call(harness, 'POST', '/v1/status', { body: {} })
  assert.equal(statusPost.status, 405)
  assert.equal(statusPost.headers.allow, 'GET')
  const deleteTask = await call(harness, 'DELETE', '/v1/tasks/a1')
  assert.equal(deleteTask.status, 405)
})

test('a task runs through the REST surface and its duplicate is refused with 409', async () => {
  const host = new FakePort()
  host.holdAll = true
  const harness = await startServer(host)
  const submission = {
    id: 'a1',
    cwd: '/work/project',
    session_id: 's1',
    mode: 'edit',
    body: 'Fix the race.',
  }
  const accepted = await call(harness, 'POST', '/v1/tasks', { body: submission })
  assert.equal(accepted.status, 202)
  assert.deepEqual(jsonOf(accepted), { taskId: 'a1', state: 'running' })

  const duplicate = await call(harness, 'POST', '/v1/tasks', { body: submission })
  assert.equal(duplicate.status, 409)
  const refusal = jsonOf<{ code: string }>(duplicate)
  assert.equal(refusal.code, 'duplicate_task_id')

  const running = await task(harness, 'a1')
  assert.equal(running.state, 'running')
  assert.equal(running.progress?.session_id, 's1')

  host.releaseAll()
  await waitForState(harness, 'a1', 'finished')
  const finished = await task(harness, 'a1')
  assert.equal(finished.result?.status, 'done')
  assert.equal(finished.result?.session_id, 's1')
  assert.equal(finished.result?.body, 'All done.')
  const status = jsonOf(await call(harness, 'GET', '/v1/status'))
  assert.deepEqual(status.stats, { submitted: 1, finished: 1, cancelled: 0 })
  assert.deepEqual(status.last, { id: 'a1', status: 'done' })
})

test('an invalid submission is a 400 with the refusal the worker reported', async () => {
  const harness = await startServer(new FakePort())
  const relative = await call(harness, 'POST', '/v1/tasks', {
    body: { cwd: 'work/project', mode: 'edit', body: 'Do it.' },
  })
  assert.equal(relative.status, 400)
  const refusal = jsonOf<{ ok: boolean; code: string; error: string }>(relative)
  assert.equal(refusal.ok, false)
  assert.equal(refusal.code, 'invalid_request')
  assert.match(refusal.error, /absolute/u)

  const array = await call(harness, 'POST', '/v1/tasks', { body: [] })
  assert.equal(array.status, 400)
})

test('a malformed body is 400 and an oversized one is 413', async () => {
  const harness = await startServer(new FakePort(), { maxBodyBytes: 64 })
  const malformed = await call(harness, 'POST', '/v1/tasks', { text: '{not json' })
  assert.equal(malformed.status, 400)
  assert.match(jsonOf<{ error: string }>(malformed).error, /not valid JSON/u)
  const oversized = await call(harness, 'POST', '/v1/tasks', { text: `{"body":"${'x'.repeat(200)}"}` })
  assert.equal(oversized.status, 413)
  assert.match(jsonOf<{ error: string }>(oversized).error, /exceeds 64 bytes/u)
})

test('a task query reads queued, running, finished, and unknown states over HTTP', async () => {
  const host = new FakePort()
  host.holdAll = true
  host.emits.push({ kind: 'text', at: Date.now(), text: 'Reading the failing test.' })
  const harness = await startServer(host)
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'b1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Later.' } })
  await waitUntil(async () => (await task(harness, 'a1')).state === 'running')

  const queued = await task(harness, 'b1')
  assert.equal(queued.state, 'queued')
  const running = jsonOf<TaskView>(await call(harness, 'GET', '/v1/tasks/a1?limit=1&window_sec=60'))
  assert.equal(running.state, 'running')
  assert.equal(running.progress?.recent.length, 1)
  assert.equal(running.progress?.window_sec, 60)
  assert.deepEqual(await task(harness, 'never-seen'), { state: 'unknown' })

  host.releaseAll()
  await waitUntil(async () => (await task(harness, 'b1')).state === 'running')
  host.releaseAll()
  await waitForState(harness, 'b1', 'finished')
})

test('a cancel reports its branch and repeats the reason in the result', async () => {
  const host = new FakePort()
  host.holdAll = true
  const harness = await startServer(host)
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'b1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Later.' } })
  await waitUntil(async () => (await task(harness, 'a1')).state === 'running')

  const queuedCancel = await call(harness, 'POST', '/v1/tasks/b1/cancel', { body: { reason: 'changed my mind' } })
  assert.equal(queuedCancel.status, 200)
  assert.deepEqual(jsonOf(queuedCancel), { ok: true, outcome: 'cancelled_queued' })
  const queuedResult = await task(harness, 'b1')
  assert.equal(queuedResult.result?.error, 'cancelled')
  assert.match(queuedResult.result?.body ?? '', /Reason: changed my mind/u)

  const runningCancel = await call(harness, 'POST', '/v1/tasks/a1/cancel', { body: { reason: 'stop it' } })
  assert.deepEqual(jsonOf(runningCancel), { ok: true, outcome: 'cancelling_running' })
  await waitForState(harness, 'a1', 'finished')
  const runningResult = await task(harness, 'a1')
  assert.equal(runningResult.result?.error, 'cancelled')
  assert.match(runningResult.result?.body ?? '', /Reason: stop it/u)

  const unknown = await call(harness, 'POST', '/v1/tasks/never/cancel', { body: {} })
  assert.equal(unknown.status, 200)
  const unknownBody = jsonOf<{ ok: boolean; outcome: string }>(unknown)
  assert.equal(unknownBody.ok, false)
  assert.equal(unknownBody.outcome, 'unknown')
})

test('an approval is answered over REST, and an invalid decision keeps it pending', async () => {
  const host = new FakePort()
  host.approval = { toolName: 'bash', callId: 'call-1', reason: 'wants to run the tests' }
  const harness = await startServer(host)
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
  await waitUntil(async () => (await task(harness, 'a1')).progress?.pending_approval !== undefined)
  const pending = (await task(harness, 'a1')).progress?.pending_approval
  assert.ok(pending !== undefined)
  if (pending === undefined) return
  assert.equal(pending.tool_name, 'bash')
  assert.equal(pending.reason, 'wants to run the tests')

  const invalid = await call(harness, 'POST', `/v1/approvals/${pending.approval_id}`, { body: { decision: 'maybe' } })
  assert.equal(invalid.status, 400)
  assert.equal(jsonOf<{ code: string }>(invalid).code, 'invalid_decision')
  assert.ok((await task(harness, 'a1')).progress?.pending_approval !== undefined)

  // The pending request is readable without settling it, which is what a client
  // needs to turn a single-question shortcut into an answer item.
  const read = await call(harness, 'GET', `/v1/approvals/${pending.approval_id}`)
  assert.equal(read.status, 200)
  assert.equal(jsonOf<{ toolName: string; taskId: string }>(read).toolName, 'bash')
  assert.equal(jsonOf<{ toolName: string; taskId: string }>(read).taskId, 'a1')

  const applied = await call(harness, 'POST', `/v1/approvals/${pending.approval_id}`, {
    body: { decision: 'allowed-once', reason: 'in scope' },
  })
  assert.equal(applied.status, 200)
  assert.deepEqual(jsonOf(applied), { ok: true, outcome: 'applied', taskId: 'a1' })
  await waitForState(harness, 'a1', 'finished')
  assert.deepEqual(host.approvalAnswers, ['allowed-once'])

  const missing = await call(harness, 'POST', '/v1/approvals/missing', { body: { decision: 'rejected' } })
  assert.equal(missing.status, 404)
  assert.equal(jsonOf<{ code: string }>(missing).code, 'not_found')
  const missingRead = await call(harness, 'GET', '/v1/approvals/missing')
  assert.equal(missingRead.status, 404)
})

test('a question is validated over REST and a refused batch can be retried', async () => {
  const host = new FakePort()
  host.question = { questions: [{ id: 'which', question: 'Which file?' }], timed: true }
  const harness = await startServer(host)
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
  await waitUntil(async () => (await task(harness, 'a1')).progress?.pending_question !== undefined)
  const pending = (await task(harness, 'a1')).progress?.pending_question
  assert.ok(pending !== undefined)
  if (pending === undefined) return
  assert.equal(pending.first_question, 'Which file?')

  // The pending batch is readable without settling it, so a client can build an
  // answer item from the question the host actually asked.
  const read = await call(harness, 'GET', `/v1/questions/${pending.question_id}`)
  assert.equal(read.status, 200)
  assert.equal(jsonOf<{ questions: { id: string }[] }>(read).questions[0]?.id, 'which')
  assert.equal(jsonOf<{ taskId: string }>(read).taskId, 'a1')

  const invalid = await call(harness, 'POST', `/v1/questions/${pending.question_id}`, {
    body: { action: 'answer', answers: [{ id: 'unknown', selected: [] }] },
  })
  assert.equal(invalid.status, 400)
  assert.equal(jsonOf<{ code: string }>(invalid).code, 'invalid_answers')
  // A refused batch leaves the question in place so the caller can fix it.
  assert.ok((await task(harness, 'a1')).progress?.pending_question !== undefined)

  const malformed = await call(harness, 'POST', `/v1/questions/${pending.question_id}`, {
    body: { action: 'answer', answers: 'not an array' },
  })
  assert.equal(malformed.status, 400)
  assert.equal(jsonOf<{ code: string }>(malformed).code, 'invalid_answers')

  const invalidAction = await call(harness, 'POST', `/v1/questions/${pending.question_id}`, {
    body: { action: 'maybe' },
  })
  assert.equal(invalidAction.status, 400)
  assert.equal(jsonOf<{ code: string }>(invalidAction).code, 'invalid_action')
  assert.ok((await task(harness, 'a1')).progress?.pending_question !== undefined)

  const answered = await call(harness, 'POST', `/v1/questions/${pending.question_id}`, {
    body: { action: 'answer', answers: [{ id: 'which', selected: ['a.ts'] }] },
  })
  assert.equal(answered.status, 200)
  assert.deepEqual(jsonOf(answered), { ok: true, outcome: 'answered', taskId: 'a1' })
  await waitForState(harness, 'a1', 'finished')
  assert.deepEqual(host.questionAnswers, [
    { kind: 'answered', answers: [{ id: 'which', selected: ['a.ts'] }] },
  ])

  const missing = await call(harness, 'POST', '/v1/questions/missing', { body: { action: 'delegate' } })
  assert.equal(missing.status, 404)
  const missingRead = await call(harness, 'GET', '/v1/questions/missing')
  assert.equal(missingRead.status, 404)
})

test('a question can be cancelled instead of answered', async () => {
  const host = new FakePort()
  host.question = { questions: [{ id: 'q1', question: 'Proceed?' }] }
  const harness = await startServer(host)
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
  await waitUntil(async () => (await task(harness, 'a1')).progress?.pending_question !== undefined)
  const questionId = (await task(harness, 'a1')).progress?.pending_question?.question_id
  assert.ok(questionId !== undefined)
  if (questionId === undefined) return
  const cancelled = await call(harness, 'POST', `/v1/questions/${questionId}`, {
    body: { action: 'cancel', reason: 'not needed' },
  })
  assert.equal(cancelled.status, 200)
  assert.deepEqual(jsonOf(cancelled), { ok: true, outcome: 'cancelled', taskId: 'a1' })
  await waitForState(harness, 'a1', 'finished')
  assert.deepEqual(host.questionAnswers, [{ kind: 'cancelled', reason: 'not needed' }])
})

test('the session routes list live conversations and measure one', async () => {
  const host = new FakePort()
  host.statuses.set('s1', 'idle')
  host.measurement = { contextTokens: 1000, contextWindow: 4000 }
  host.summaries = [
    { session_id: 's1', state: 'idle', cwd: '/work' },
    { session_id: 's2', state: 'running' },
  ]
  const harness = await startServer(host)

  const listing = await call(harness, 'GET', '/v1/sessions')
  assert.equal(listing.status, 200)
  assert.deepEqual(jsonOf(listing), { sessions: host.summaries })

  const one = await call(harness, 'GET', '/v1/sessions/s1')
  assert.equal(one.status, 200)
  assert.deepEqual(jsonOf(one), {
    session_id: 's1',
    state: 'idle',
    context_tokens: 1000,
    context_window: 4000,
    context_ratio: 0.25,
  })

  host.measurement = undefined
  const cold = await call(harness, 'GET', '/v1/sessions/nobody')
  assert.deepEqual(jsonOf(cold), { session_id: 'nobody', state: 'cold' })
})

test('an event stream starts with a snapshot and ends after finished', async () => {
  const host = new FakePort()
  host.emits.push({ kind: 'text', at: Date.now(), text: 'Looking at the parser.' })
  const harness = await startServer(host)
  const stream = await openEvents(harness, 'a1')
  try {
    const snapshot = await stream.next()
    assert.equal(snapshot?.event, 'snapshot')
    const snapshotData = snapshot?.data as { state: string; taskId: string }
    assert.equal(snapshotData.state, 'unknown')
    assert.equal(snapshotData.taskId, 'a1')

    const submitted = await call(harness, 'POST', '/v1/tasks', {
      body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' },
    })
    assert.equal(submitted.status, 202)

    // The first progress event is the dispatch reporting the session, before
    // any text exists; wait for the sample this test is about.
    let progressData: { progress: { recent: { text: string }[] } } | undefined
    while (progressData === undefined) {
      const event = await stream.until('progress')
      const data = event.data as { progress: { recent: { text: string }[] } }
      if (data.progress.recent.some(sample => /parser/u.test(sample.text))) progressData = data
    }
    assert.match(progressData.progress.recent[0]?.text ?? '', /parser/u)

    const finished = await stream.until('finished')
    const finishedData = finished.data as { result: { status: string; body: string } }
    assert.equal(finishedData.result.status, 'done')
    assert.equal(finishedData.result.body, 'All done.')
    assert.equal(await stream.next(), undefined)
  } finally {
    stream.close()
  }
})

test('an event stream carries the pending approval and question, and closes on finished', async () => {
  const host = new FakePort()
  host.approval = { toolName: 'bash' }
  host.question = { questions: [{ id: 'q1', question: 'Proceed?' }] }
  const harness = await startServer(host)
  const stream = await openEvents(harness, 'a1')
  try {
    const snapshot = await stream.next()
    assert.equal(snapshot?.event, 'snapshot')

    await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
    const approval = await stream.until('approval_required')
    const approvalData = approval.data as { approval: { approvalId: string; toolName: string; taskId: string } }
    assert.equal(approvalData.approval.toolName, 'bash')
    assert.equal(approvalData.approval.taskId, 'a1')
    const approvalAnswer = await call(harness, 'POST', `/v1/approvals/${approvalData.approval.approvalId}`, {
      body: { decision: 'allowed-once' },
    })
    assert.equal(approvalAnswer.status, 200)

    const question = await stream.until('question_required')
    const questionData = question.data as { question: { questionId: string; questions: { id: string }[] } }
    assert.equal(questionData.question.questions[0]?.id, 'q1')
    const questionAnswer = await call(harness, 'POST', `/v1/questions/${questionData.question.questionId}`, {
      body: { action: 'answer', answers: [{ id: 'q1', selected: [] }] },
    })
    assert.equal(questionAnswer.status, 200)

    const finished = await stream.until('finished')
    assert.ok(finished.data !== undefined)
    assert.equal(await stream.next(), undefined)
  } finally {
    stream.close()
  }
})

test('a stream for a running task snapshots its progress and pending request', async () => {
  const host = new FakePort()
  host.holdAll = true
  host.approval = { toolName: 'bash' }
  const harness = await startServer(host)
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
  await waitUntil(async () => (await task(harness, 'a1')).progress?.pending_approval !== undefined)

  const stream = await openEvents(harness, 'a1')
  try {
    const snapshot = await stream.next()
    assert.equal(snapshot?.event, 'snapshot')
    const data = snapshot?.data as {
      state: string
      progress?: { session_id: string | null }
      pendingApproval?: { toolName: string }
    }
    assert.equal(data.state, 'running')
    assert.equal(data.progress?.session_id, 's1')
    assert.equal(data.pendingApproval?.toolName, 'bash')
    host.releaseAll()
  } finally {
    stream.close()
  }
})

test('a stream opened after the result exists replays it and closes', async () => {
  const host = new FakePort()
  const harness = await startServer(host)
  await call(harness, 'POST', '/v1/tasks', { body: { id: 'a1', cwd: '/work', session_id: 's1', mode: 'edit', body: 'Go.' } })
  await waitForState(harness, 'a1', 'finished')
  const stream = await openEvents(harness, 'a1')
  try {
    const snapshot = await stream.next()
    assert.equal(snapshot?.event, 'snapshot')
    const data = snapshot?.data as { state: string; result?: { status: string } }
    assert.equal(data.state, 'finished')
    assert.equal(data.result?.status, 'done')
    assert.equal(await stream.next(), undefined)
  } finally {
    stream.close()
  }
})

test('an idle stream is kept alive with a heartbeat comment', async () => {
  const harness = await startServer(new FakePort(), { pingIntervalMs: 20 })
  const stream = await openEvents(harness, 'never-seen')
  try {
    const snapshot = await stream.next()
    assert.equal(snapshot?.event, 'snapshot')
    await waitUntil(() => stream.pingCount > 0)
    assert.ok(stream.pingCount > 0)
  } finally {
    stream.close()
  }
})

test('stopping closes the stream, the listener, and the discovery file', async () => {
  const host = new FakePort()
  host.holdAll = true
  const harness = await startServer(host)
  const stream = await openEvents(harness, 'a1')
  const snapshot = await stream.next()
  assert.equal(snapshot?.event, 'snapshot')
  const removed = harness.server.status().endpointFile

  await harness.server.stop()

  assert.equal(await stream.next(), undefined)
  assert.equal(harness.server.status().listening, false)
  assert.equal(harness.server.status().url, undefined)
  let gone = false
  try {
    await readFile(removed, 'utf8')
  } catch {
    gone = true
  }
  assert.equal(gone, true)
  await assert.rejects(call(harness, 'GET', '/v1/status'))
  stream.close()
})

test('a stop leaves a discovery file another process already replaced', async () => {
  const harness = await startServer(new FakePort())
  const endpointFile = harness.server.status().endpointFile
  const replacement = { ...harness.endpoint, pid: 987_654, token: 'a'.repeat(64) }
  await writeFile(endpointFile, `${JSON.stringify(replacement, null, 2)}\n`, { encoding: 'utf8' })
  await harness.server.stop()
  const text = await readFile(endpointFile, 'utf8')
  assert.deepEqual(JSON.parse(text), replacement)
})

test('a stopped server can start again with a fresh token and worker', async () => {
  const harness = await startServer(new FakePort())
  const first = { ...harness.endpoint }
  await harness.server.start(0)
  const second = JSON.parse(await readFile(harness.server.status().endpointFile, 'utf8')) as InboxEndpoint
  assert.notEqual(second.token, first.token)
  assert.equal(harness.server.status().listening, true)
  assert.equal(harness.server.status().stats.submitted, 0)
})

test('a port beyond the TCP range is refused instead of attempted', async () => {
  const harness = await startServer(new FakePort())
  await assert.rejects(harness.server.start(70_000), /port must be an integer/u)
  await assert.rejects(harness.server.start(1.5), /port must be an integer/u)
  // The refused start left the running server alone.
  assert.equal(harness.server.status().listening, true)
})
