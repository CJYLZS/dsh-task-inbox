/**
 * The local HTTP + SSE surface in front of {@link WorkerEngine}.
 *
 * The file protocol was a rendezvous a single machine could share through a
 * directory. This is the same rendezvous over loopback: one process listens on
 * `127.0.0.1`, publishes a discovery file with a fresh Bearer token, and answers
 * task lifecycle, approval, question, and session reads as JSON. A task's event
 * stream is Server-Sent Events, because the interesting facts arrive over time
 * and a client that polls would either miss the snapshot it raced with or spend
 * a request per second learning nothing.
 *
 * Three rules make a loopback listener safe enough to leave running. The Host
 * header must name loopback, which refuses a browser page that resolves a
 * hostile name to `127.0.0.1`. Every `/v1/*` route needs the token from the
 * discovery file, compared in constant time. And request bodies are capped, so
 * one client cannot spend the worker's memory by accident.
 *
 * Nothing here imports a `@deepseek-ai/*` package at runtime: the host is
 * reached only through the engine the caller supplies.
 *
 * @module dsh-task-inbox/http-server
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import type { AskUserQuestionAnswerItem } from './question.ts'
import { TASK_MODES, type TaskMode } from './protocol.ts'
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  MAX_EXEC_TIMEOUT_MS,
  MIN_EXEC_TIMEOUT_MS,
  isShellUnavailableError,
  type ExecCommandInput,
  type ExecCommandResult,
} from './exec.ts'
import {
  MAX_FS_READ_MAX_CHARS,
  MIN_FS_READ_MAX_CHARS,
  fsErrorCode,
  isFsUnavailableError,
  type FsEditItem,
} from './fs.ts'
import {
  formatRemoteTarget,
  isRemoteDevelopmentUnavailable,
  type RemoteTargetInput,
} from './remote.ts'
import type {
  ApprovalDecisionInput,
  EngineApprovalDecision,
  EngineQuestionAction,
  QuestionAnswerInput,
  SubmitTaskInput,
  TaskViewOptions,
  WorkerEngine,
  WorkerStatus,
} from './worker-engine.ts'

/** Version of the discovery file's shape. */
export const ENDPOINT_VERSION = 1

/** Largest request body this server will read, in bytes. */
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024

/** How often an idle event stream is told the connection is still alive. */
export const EVENT_STREAM_PING_INTERVAL_MS = 15_000

/**
 * The discovery document a client reads to find and authenticate this server.
 *
 * It is written atomically and replaced on every start, so a client never reads
 * a half-written file or a token from a previous process.
 */
export interface InboxEndpoint {
  /** Shape version, so a client can refuse a file it does not understand. */
  readonly version: number
  /** Base URL, always loopback. */
  readonly url: string
  /** Bound port, which is the OS-assigned one when `port: 0` was requested. */
  readonly port: number
  /** Process that wrote the file; a stop only removes a file this pid owns. */
  readonly pid: number
  /** Bearer token every `/v1/*` request must present. */
  readonly token: string
  /** ISO-8601 instant this server started listening. */
  readonly startedAt: string
}

/** Collaborators one server needs. */
export interface InboxHttpServerOptions {
  /**
   * Build a fresh worker for each `start`.
   *
   * A worker is terminal: `stop()` aborts every attempt and clears its state, so
   * restarting the server means starting from a clean engine rather than
   * reviving one whose lifetime signal already fired.
   */
  readonly createEngine: () => WorkerEngine
  /**
   * Resolve the discovery file at start time.
   *
   * A function rather than a value because `endpointFile` is a volatile setting:
   * an edit must reach the next `start`, not the one that already happened. An
   * empty string disables discovery, which is what a test that talks to the
   * server directly wants.
   */
  readonly endpointFile: () => string
  /** Non-fatal problem reporting. */
  readonly logger: { warn(message: string): void }
  /** Request body cap in bytes; defaults to {@link DEFAULT_MAX_BODY_BYTES}. */
  readonly maxBodyBytes?: number
  /** Heartbeat interval in milliseconds; defaults to {@link EVENT_STREAM_PING_INTERVAL_MS}. */
  readonly pingIntervalMs?: number
}

/** What `status()` reports to the command and to `GET /v1/status`. */
export interface InboxHttpStatus extends WorkerStatus {
  /** Whether the HTTP listener is up. */
  readonly listening: boolean
  /** Base URL while listening. */
  readonly url: string | undefined
  /** Bound port while listening. */
  readonly port: number | undefined
  /** Process that owns this server. */
  readonly pid: number
  /** ISO-8601 instant the current listener started, or `undefined` when stopped. */
  readonly startedAt: string | undefined
  /** Discovery file this server writes. */
  readonly endpointFile: string
}

/** One open event stream, closed by the server on stop. */
interface OpenStream {
  /** End the response and release the subscription. */
  close(): void
}

/** What a status read reports when no engine exists yet. */
const STOPPED_WORKER: WorkerStatus = {
  running: undefined,
  runningIds: [],
  queuedIds: [],
  last: undefined,
  stats: { submitted: 0, finished: 0, cancelled: 0 },
}

/** Hosts this server answers: loopback with an optional port. */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/iu

/** One Bearer credential, whatever the scheme's capitalization. */
const BEARER = /^Bearer[ \t]+(.+)$/iu

/** A request body that did not become a JSON value. */
type BodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string }

/**
 * Test whether one Host header names loopback.
 *
 * The check exists to refuse a DNS-rebinding page: a browser that resolves an
 * attacker's name to `127.0.0.1` still sends that name in `Host`, so the request
 * never reaches the token check.
 * @param host - the request's Host header.
 * @returns whether the request is addressed to this machine.
 */
function hostAllowed(host: string | undefined): boolean {
  return typeof host === 'string' && LOOPBACK_HOST.test(host.trim())
}

/**
 * Test whether one value is a plain JSON object.
 * @param value - value to check.
 * @returns whether it is an object that is neither null nor an array.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param error - thrown value.
 * @returns a message safe to log.
 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable thrown value>'
  }
}

/**
 * Write one JSON response.
 * @param res - response to write.
 * @param status - HTTP status.
 * @param body - value to serialize.
 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text)),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

/**
 * Refuse a request whose method the route does not accept.
 * @param res - response to write.
 * @param method - method the request used.
 * @param allowed - methods the route accepts.
 * @returns whether the request may proceed.
 */
function methodAllowed(res: ServerResponse, method: string, allowed: readonly string[]): boolean {
  if (allowed.includes(method)) return true
  res.setHeader('Allow', allowed.join(', '))
  sendJson(res, 405, { error: `method ${method} is not allowed for this route` })
  return false
}

/**
 * Decode one path segment.
 * @param segment - raw segment, or `undefined` when the path is shorter.
 * @returns the decoded value, or `undefined` when it cannot be decoded.
 */
function decodeSegment(segment: string | undefined): string | undefined {
  if (segment === undefined) return undefined
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

/**
 * Validate one requested port.
 * @param port - value the caller asked for.
 * @throws when it is not an integer in `0..65535`.
 */
function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`port must be an integer from 0 to 65535, got ${String(port)}`)
  }
}

/**
 * Bind one HTTP server to loopback and resolve once it is listening.
 * @param server - server to bind.
 * @param port - requested port; `0` asks for an ephemeral one.
 * @returns the bound port.
 */
async function listen(server: Server, port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

/**
 * Close one server, including connections a client is holding open.
 * @param server - server to close.
 */
async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    // Keep-alive sockets and a streaming client would otherwise hold the close
    // callback for as long as they like; this server owns its own lifetime.
    server.closeAllConnections()
  })
}

/**
 * Turn one raw answer batch into items the engine can validate.
 *
 * The engine refuses a malformed batch without withdrawing the pending question,
 * but it reads the items as objects: a `null` entry would throw before that
 * refusal could be returned. Sanitizing here keeps every refusal a 400 with a
 * reason instead of a 500.
 * @param value - `answers` field of the request body.
 * @returns the items, or `undefined` when the array cannot be one.
 */
function toAnswerItems(value: readonly unknown[]): AskUserQuestionAnswerItem[] | undefined {
  const items: AskUserQuestionAnswerItem[] = []
  for (const raw of value) {
    if (!isRecord(raw)) return undefined
    const id = raw.id
    const selected = raw.selected
    if (typeof id !== 'string' || id === '') return undefined
    if (!Array.isArray(selected) || selected.some(label => typeof label !== 'string')) return undefined
    const custom = raw.custom
    if (custom !== undefined && typeof custom !== 'string') return undefined
    items.push({
      id,
      selected: [...selected] as string[],
      ...(custom === undefined ? {} : { custom }),
    })
  }
  return items
}

/** One local HTTP + SSE server over a {@link WorkerEngine}. */
export class InboxHttpServer {
  private readonly options: InboxHttpServerOptions
  private readonly maxBodyBytes: number
  private readonly pingIntervalMs: number
  private readonly streams = new Set<OpenStream>()
  private server: Server | undefined
  private engine: WorkerEngine | undefined
  private token: string | undefined
  private boundPort: number | undefined
  private startedAt: string | undefined
  private url: string | undefined
  private endpointFile = ''

  /**
   * Bind this server to its collaborators.
   * @param options - engine factory, discovery file source, and logger.
   */
  constructor(options: InboxHttpServerOptions) {
    this.options = options
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.pingIntervalMs = options.pingIntervalMs ?? EVENT_STREAM_PING_INTERVAL_MS
  }

  /**
   * The worker currently serving, when one is.
   *
   * Exposed for tests and for a host that wants to inspect state without going
   * through HTTP; the server remains the only thing that starts or stops it.
   * @returns the live engine, or `undefined` while stopped.
   */
  get worker(): WorkerEngine | undefined {
    return this.engine
  }

  /**
   * Start listening, publishing a fresh discovery file.
   *
   * A second call replaces the running server: the previous listener, its event
   * streams, and its worker are stopped first, so the token and the discovery
   * file always belong to the server that is actually answering.
   * @param portOverride - port to bind; defaults to `0` (an ephemeral port).
   * @returns the state after listening.
   * @throws when the port is invalid, the bind fails, or the discovery file cannot be written.
   */
  async start(portOverride?: number): Promise<InboxHttpStatus> {
    const requested = portOverride ?? 0
    assertPort(requested)
    if (this.server !== undefined) await this.stop()

    const engine = this.options.createEngine()
    const token = randomBytes(32).toString('hex')
    const startedAt = new Date().toISOString()
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        this.options.logger.warn(`dsh-task-inbox: cannot answer ${req.method ?? 'GET'} ${req.url ?? '/'}: ${describe(error)}`)
        if (res.headersSent) res.destroy()
        else sendJson(res, 500, { error: 'internal server error' })
      })
    })
    this.engine = engine
    this.token = token
    this.startedAt = startedAt
    this.server = server
    this.endpointFile = this.options.endpointFile().trim()

    try {
      this.boundPort = await listen(server, requested)
    } catch (error) {
      await engine.stop()
      this.reset()
      throw error
    }
    this.url = `http://127.0.0.1:${String(this.boundPort)}`
    try {
      await this.publishEndpoint()
    } catch (error) {
      // A server nobody can discover is a server nobody can use; reporting the
      // failure is more useful than listening silently.
      await closeServer(server)
      await engine.stop()
      this.reset()
      throw error
    }
    return this.status()
  }

  /**
   * Stop the listener, its event streams, its worker, and its discovery file.
   *
   * The discovery file is removed only when it still describes this process and
   * this token, so a replacement instance that already wrote its own file is
   * never left undiscoverable by an older server's shutdown.
   */
  async stop(): Promise<void> {
    for (const stream of [...this.streams]) stream.close()
    this.streams.clear()
    const server = this.server
    const engine = this.engine
    const endpointFile = this.endpointFile
    const token = this.token
    this.reset()
    if (server !== undefined) await closeServer(server)
    await engine?.stop()
    if (endpointFile !== '' && token !== undefined) await this.removeEndpoint(endpointFile, token)
  }

  /**
   * Read the server's observable state.
   * @returns listening facts plus the worker's own status.
   */
  status(): InboxHttpStatus {
    const worker = this.engine?.getStatus() ?? STOPPED_WORKER
    return {
      listening: this.server !== undefined,
      url: this.url,
      port: this.boundPort,
      pid: process.pid,
      startedAt: this.startedAt,
      endpointFile: this.endpointFile !== '' ? this.endpointFile : this.options.endpointFile().trim(),
      running: worker.running,
      runningIds: worker.runningIds,
      queuedIds: worker.queuedIds,
      last: worker.last,
      stats: worker.stats,
    }
  }

  /** Forget every fact about the listener that just went away. */
  private reset(): void {
    this.server = undefined
    this.engine = undefined
    this.token = undefined
    this.boundPort = undefined
    this.startedAt = undefined
    this.url = undefined
  }

  /**
   * Read the discovery document this server is publishing.
   * @returns the endpoint fields.
   * @throws when the server is not listening.
   */
  private endpoint(): InboxEndpoint {
    const url = this.url
    const port = this.boundPort
    const token = this.token
    const startedAt = this.startedAt
    if (url === undefined || port === undefined || token === undefined || startedAt === undefined) {
      throw new Error('dsh-task-inbox HTTP server is not listening')
    }
    return { version: ENDPOINT_VERSION, url, port, pid: process.pid, token, startedAt }
  }

  /**
   * Write the discovery file atomically.
   *
   * The temporary name lives beside the target so the rename stays on one
   * filesystem, and the mode is applied to the temporary file before it becomes
   * visible: a token readable by another user is the one thing this file must
   * never be.
   */
  private async publishEndpoint(): Promise<void> {
    if (this.endpointFile === '') return
    const endpoint = this.endpoint()
    await mkdir(dirname(this.endpointFile), { recursive: true })
    const temporary = `${this.endpointFile}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(endpoint, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      try {
        await chmod(temporary, 0o600)
      } catch {
        // Windows has no POSIX mode to set; the file is still inside the user's
        // own profile, which is the boundary that matters there.
      }
      await rename(temporary, this.endpointFile)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  /**
   * Remove the discovery file, but only while it still names this server.
   * @param path - discovery file path.
   * @param token - token this server published.
   */
  private async removeEndpoint(path: string, token: string): Promise<void> {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch {
      // Already gone, or never writable: nothing to clean up.
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(parsed) || parsed.pid !== process.pid || parsed.token !== token) return
    try {
      await rm(path, { force: true })
    } catch (error) {
      this.options.logger.warn(`dsh-task-inbox: cannot remove ${path}: ${describe(error)}`)
    }
  }

  /**
   * Answer one HTTP request.
   *
   * The checks run in the order that protects the most with the least work: a
   * hostile Host is refused before any parsing, the token before any route, and
   * only then does the request reach the worker.
   * @param req - incoming request.
   * @param res - response to write.
   */
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostAllowed(req.headers.host)) {
      sendJson(res, 403, {
        error: 'this server only answers requests addressed to 127.0.0.1 or localhost',
      })
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/v1' && !url.pathname.startsWith('/v1/')) {
      sendJson(res, 404, { error: `no route for ${req.method ?? 'GET'} ${url.pathname}` })
      return
    }
    if (!this.authorized(req.headers.authorization)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="dsh-task-inbox"')
      sendJson(res, 401, { error: 'missing or invalid bearer token' })
      return
    }
    const engine = this.engine
    if (engine === undefined) {
      sendJson(res, 503, { error: 'the worker is stopping' })
      return
    }
    await this.route(engine, req, res, url)
  }

  /**
   * Test one Authorization header against the current token.
   * @param header - raw header value.
   * @returns whether it carries this server's token.
   */
  private authorized(header: string | undefined): boolean {
    const token = this.token
    if (token === undefined || typeof header !== 'string') return false
    const match = BEARER.exec(header.trim())
    if (match === null) return false
    const given = Buffer.from(match[1] ?? '', 'utf8')
    const expected = Buffer.from(token, 'utf8')
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  /**
   * Dispatch one authenticated request to its route.
   * @param engine - worker to read or steer.
   * @param req - incoming request.
   * @param res - response to write.
   * @param url - parsed request URL.
   */
  private async route(
    engine: WorkerEngine,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const segments = url.pathname.split('/').filter(segment => segment !== '')
    const group = segments[1]
    switch (group) {
      case 'status':
        if (segments.length !== 2) break
        if (!methodAllowed(res, method, ['GET'])) return
        sendJson(res, 200, this.statusPayload())
        return
      case 'remotes':
        if (segments.length !== 2) break
        if (!methodAllowed(res, method, ['GET'])) return
        sendJson(res, 200, await engine.listRemotes())
        return
      case 'exec':
        if (segments.length !== 2) break
        if (!methodAllowed(res, method, ['POST'])) return
        await this.exec(engine, req, res)
        return
      case 'fs':
        await this.fsRoute(engine, req, res, segments)
        return
      case 'tasks':
        await this.taskRoute(engine, req, res, segments, url)
        return
      case 'sessions':
        await this.sessionRoute(engine, req, res, segments)
        return
      case 'approvals':
        await this.approvalRoute(engine, req, res, segments)
        return
      case 'questions':
        await this.questionRoute(engine, req, res, segments)
        return
      default:
        break
    }
    sendJson(res, 404, { error: `no route for ${method} ${url.pathname}` })
  }

  /**
   * Answer the task routes.
   * @param engine - worker to read or steer.
   * @param req - incoming request.
   * @param res - response to write.
   * @param segments - path segments after the leading slash.
   * @param url - parsed URL, for the task query's parameters.
   */
  private async taskRoute(
    engine: WorkerEngine,
    req: IncomingMessage,
    res: ServerResponse,
    segments: readonly string[],
    url: URL,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    if (segments.length === 2) {
      if (!methodAllowed(res, method, ['POST'])) return
      await this.submit(engine, req, res)
      return
    }
    const taskId = decodeSegment(segments[2])
    if (taskId === undefined || taskId === '') {
      sendJson(res, 400, { error: 'task id in the path is not a valid UTF-8 segment' })
      return
    }
    if (segments.length === 3) {
      if (!methodAllowed(res, method, ['GET'])) return
      sendJson(res, 200, engine.getTask(taskId, taskViewOptions(url)))
      return
    }
    if (segments.length === 4 && segments[3] === 'events') {
      if (!methodAllowed(res, method, ['GET'])) return
      this.openEvents(req, res, taskId)
      return
    }
    if (segments.length === 4 && segments[3] === 'cancel') {
      if (!methodAllowed(res, method, ['POST'])) return
      await this.cancel(engine, req, res, taskId)
      return
    }
    sendJson(res, 404, { error: `no route for ${method} ${url.pathname}` })
  }

  /**
   * Answer the session routes.
   * @param engine - worker to read.
   * @param req - incoming request.
   * @param res - response to write.
   * @param segments - path segments after the leading slash.
   */
  private async sessionRoute(
    engine: WorkerEngine,
    req: IncomingMessage,
    res: ServerResponse,
    segments: readonly string[],
  ): Promise<void> {
    const method = req.method ?? 'GET'
    if (segments.length === 2) {
      if (!methodAllowed(res, method, ['GET'])) return
      sendJson(res, 200, { sessions: engine.listSessions() })
      return
    }
    if (segments.length === 3) {
      if (!methodAllowed(res, method, ['GET'])) return
      const sessionId = decodeSegment(segments[2])
      if (sessionId === undefined || sessionId === '') {
        sendJson(res, 400, { error: 'session id in the path is not a valid UTF-8 segment' })
        return
      }
      // The measurement can read a cold session's log; if the client gives up
      // while it does, the read is abandoned rather than left running.
      const attempt = new AbortController()
      res.on('close', () => { attempt.abort() })
      const view = await engine.getSession(sessionId, attempt.signal)
      if (res.writableEnded || res.destroyed) return
      sendJson(res, 200, view)
      return
    }
    sendJson(res, 404, { error: `no route for ${method} /v1/sessions` })
  }

  /**
   * Answer the approval route.
   *
   * `GET` reads the pending request without settling it, which is what lets a
   * client decide how to answer a batch it only knows the id of; `POST` applies a
   * decision and reports the task the decision unblocked.
   * @param engine - worker to read or steer.
   * @param req - incoming request.
   * @param res - response to write.
   * @param segments - path segments after the leading slash.
   */
  private async approvalRoute(
    engine: WorkerEngine,
    req: IncomingMessage,
    res: ServerResponse,
    segments: readonly string[],
  ): Promise<void> {
    const method = req.method ?? 'GET'
    if (segments.length !== 3) {
      sendJson(res, 404, { error: `no route for ${method} /v1/approvals` })
      return
    }
    if (!methodAllowed(res, method, ['GET', 'POST'])) return
    const approvalId = decodeSegment(segments[2])
    if (approvalId === undefined || approvalId === '') {
      sendJson(res, 400, { error: 'approval id in the path is not a valid UTF-8 segment' })
      return
    }
    if (method === 'GET') {
      const pending = engine.getPendingApproval(approvalId)
      if (pending === undefined) {
        sendJson(res, 404, {
          error: `no approval with id ${JSON.stringify(approvalId)} is pending;`
            + ' it was answered, withdrawn, or the task ended',
        })
        return
      }
      sendJson(res, 200, pending)
      return
    }
    const body = await this.readJson(req)
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error })
      return
    }
    if (!isRecord(body.value)) {
      sendJson(res, 400, { ok: false, code: 'invalid_decision', error: 'body must be a JSON object with a "decision"' })
      return
    }
    const decision = typeof body.value.decision === 'string' ? body.value.decision : ''
    const input: ApprovalDecisionInput = {
      decision: decision as EngineApprovalDecision,
      ...(typeof body.value.reason === 'string' ? { reason: body.value.reason } : {}),
    }
    const result = engine.answerApproval(approvalId, input)
    if (result.ok) {
      sendJson(res, 200, result)
      return
    }
    sendJson(res, result.code === 'not_found' ? 404 : 400, result)
  }

  /**
   * Answer the question route.
   *
   * `GET` reads the pending batch without settling it, which is what a client
   * needs to turn `--select` into an answer item; `POST` applies an action and
   * reports the task the batch unblocked.
   * @param engine - worker to read or steer.
   * @param req - incoming request.
   * @param res - response to write.
   * @param segments - path segments after the leading slash.
   */
  private async questionRoute(
    engine: WorkerEngine,
    req: IncomingMessage,
    res: ServerResponse,
    segments: readonly string[],
  ): Promise<void> {
    const method = req.method ?? 'GET'
    if (segments.length !== 3) {
      sendJson(res, 404, { error: `no route for ${method} /v1/questions` })
      return
    }
    if (!methodAllowed(res, method, ['GET', 'POST'])) return
    const questionId = decodeSegment(segments[2])
    if (questionId === undefined || questionId === '') {
      sendJson(res, 400, { error: 'question id in the path is not a valid UTF-8 segment' })
      return
    }
    if (method === 'GET') {
      const pending = engine.getPendingQuestion(questionId)
      if (pending === undefined) {
        sendJson(res, 404, {
          error: `no question with id ${JSON.stringify(questionId)} is pending;`
            + ' it was answered, withdrawn, or the task ended',
        })
        return
      }
      sendJson(res, 200, pending)
      return
    }
    const body = await this.readJson(req)
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error })
      return
    }
    if (!isRecord(body.value)) {
      sendJson(res, 400, { ok: false, code: 'invalid_action', error: 'body must be a JSON object with an "action"' })
      return
    }
    const action = typeof body.value.action === 'string' ? body.value.action : ''
    let answers: readonly AskUserQuestionAnswerItem[] | undefined
    if (body.value.answers !== undefined) {
      if (!Array.isArray(body.value.answers)) {
        sendJson(res, 400, {
          ok: false,
          code: 'invalid_answers',
          error: '"answers" must be an array of answer items',
        })
        return
      }
      answers = toAnswerItems(body.value.answers)
      if (answers === undefined) {
        sendJson(res, 400, {
          ok: false,
          code: 'invalid_answers',
          error: 'every answer item must be an object with a string "id", a "selected" array of strings,'
            + ' and an optional string "custom"',
        })
        return
      }
    }
    const input: QuestionAnswerInput = {
      action: action as EngineQuestionAction,
      ...(answers === undefined ? {} : { answers }),
      ...(typeof body.value.reason === 'string' ? { reason: body.value.reason } : {}),
    }
    const result = engine.answerQuestion(questionId, input)
    if (result.ok) {
      sendJson(res, 200, result)
      return
    }
    sendJson(res, result.code === 'not_found' ? 404 : 400, result)
  }

  /**
   * Accept one task submission.
   * @param engine - worker to submit to.
   * @param req - incoming request.
   * @param res - response to write.
   */
  private async submit(engine: WorkerEngine, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req)
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error })
      return
    }
    if (!isRecord(body.value)) {
      sendJson(res, 400, { ok: false, code: 'invalid_request', error: 'body must be a JSON object describing a task' })
      return
    }
    // A `remote` target is resolved here, before submission, because this
    // surface can await the anchor while `submitTask` is synchronous: the
    // engine then receives the anchor directory as an ordinary `cwd` and
    // validates it exactly like a directly named one. A body naming both
    // `cwd` and `remote` is left for the engine to refuse, in one place.
    let input = body.value as unknown as SubmitTaskInput
    if (body.value.remote !== undefined && body.value.cwd === undefined) {
      const remote = body.value.remote as RemoteTargetInput
      try {
        const ensured = await engine.ensureRemoteAnchor(remote)
        const { remote: _named, ...rest } = input
        input = { ...rest, cwd: ensured.dir }
      } catch (error) {
        if (isRemoteDevelopmentUnavailable(error)) {
          sendJson(res, 400, { ok: false, code: 'remote-development-unavailable', error: describe(error) })
          return
        }
        sendJson(res, 400, { ok: false, code: 'invalid_request', error: describe(error) })
        return
      }
    }
    const result = engine.submitTask(input)
    if (result.ok) {
      sendJson(res, 202, { taskId: result.taskId, state: result.state })
      return
    }
    sendJson(res, result.code === 'duplicate_task_id' ? 409 : 400, result)
  }

  /**
   * Run one command directly, with no model turn.
   *
   * Validation runs before any host is touched, and in an order a caller can
   * act on: exactly one of `cwd` / `remote`, a non-empty command, a known
   * mode, a timeout inside the accepted range. Only then is a remote target
   * resolved to its anchor directory, the directory annotated with its remote
   * target when it sits under an anchor, and the command executed through the
   * engine's exec port. A mounted-shell absence is the one `503` here; every
   * refusal caused by the request itself is a `400`.
   * @param engine - worker to execute through.
   * @param req - incoming request.
   * @param res - response to write.
   */
  private async exec(engine: WorkerEngine, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const invalid = (error: string): void => {
      sendJson(res, 400, { ok: false, code: 'invalid_request', error })
    }
    const body = await this.readJson(req)
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error })
      return
    }
    if (!isRecord(body.value)) {
      invalid('body must be a JSON object describing a command execution')
      return
    }
    const value = body.value
    const hasCwd = value.cwd !== undefined
    const hasRemote = value.remote !== undefined
    if (hasCwd === hasRemote) {
      invalid('exactly one of "cwd" or "remote" is required; they are mutually exclusive')
      return
    }
    if (hasCwd && (typeof value.cwd !== 'string' || value.cwd.trim() === '')) {
      invalid('"cwd" must be a non-empty string')
      return
    }
    let remote: RemoteTargetInput | undefined
    if (hasRemote) {
      if (!isRecord(value.remote) || typeof value.remote.machine !== 'string'
        || value.remote.machine.trim() === '' || typeof value.remote.path !== 'string'
        || value.remote.path.trim() === '') {
        invalid('"remote" must be an object with non-empty string "machine" and "path"')
        return
      }
      remote = { machine: value.remote.machine, path: value.remote.path }
    }
    if (typeof value.command !== 'string' || value.command.trim() === '') {
      invalid('"command" must be a non-empty string')
      return
    }
    let mode: TaskMode = 'read-only'
    if (value.mode !== undefined) {
      if (typeof value.mode !== 'string' || !TASK_MODES.some(candidate => candidate === value.mode)) {
        invalid(`"mode" must be one of ${TASK_MODES.join(' | ')}, got ${JSON.stringify(value.mode)}`)
        return
      }
      mode = value.mode as TaskMode
    }
    let timeoutMs = DEFAULT_EXEC_TIMEOUT_MS
    if (value.timeoutMs !== undefined) {
      if (typeof value.timeoutMs !== 'number' || !Number.isFinite(value.timeoutMs)
        || !Number.isInteger(value.timeoutMs)
        || value.timeoutMs < MIN_EXEC_TIMEOUT_MS || value.timeoutMs > MAX_EXEC_TIMEOUT_MS) {
        invalid(
          `"timeoutMs" must be an integer from ${String(MIN_EXEC_TIMEOUT_MS)} to ${String(MAX_EXEC_TIMEOUT_MS)},`
          + ` got ${JSON.stringify(value.timeoutMs)}`,
        )
        return
      }
      timeoutMs = value.timeoutMs
    }

    let cwd = hasCwd ? value.cwd as string : ''
    let ensuredRemote: string | undefined
    if (remote !== undefined) {
      try {
        const ensured = await engine.ensureRemoteAnchor(remote)
        cwd = ensured.dir
        ensuredRemote = formatRemoteTarget({
          ...(ensured.machine.kind === undefined ? {} : { kind: ensured.machine.kind }),
          ...(ensured.machine.distro === undefined ? {} : { distro: ensured.machine.distro }),
          username: ensured.machine.username,
          host: ensured.machine.host,
          port: ensured.machine.port,
          remotePath: ensured.remotePath,
        })
      } catch (error) {
        if (isRemoteDevelopmentUnavailable(error)) {
          sendJson(res, 400, { ok: false, code: 'remote-development-unavailable', error: describe(error) })
          return
        }
        invalid(describe(error))
        return
      }
    }
    const annotated = engine.remoteTargetForPath(cwd) ?? ensuredRemote
    // A client that gives up mid-command abandons the execution with it,
    // exactly as a session read abandons its measurement.
    const attempt = new AbortController()
    res.on('close', () => { attempt.abort() })
    let result: ExecCommandResult
    try {
      const input: ExecCommandInput = {
        cwd,
        command: value.command,
        mode,
        timeoutMs,
        ...(annotated === undefined ? {} : { remote: annotated }),
        signal: attempt.signal,
      }
      result = await engine.runExec(input)
    } catch (error) {
      if (isShellUnavailableError(error)) {
        sendJson(res, 503, { ok: false, code: 'shell-unavailable', error: describe(error) })
        return
      }
      // A client that has already gone away cannot be answered, and the
      // abort it triggered is why the execution failed: there is nobody to
      // report to, and logging a dead client's disconnect as a failure
      // would only bury real ones.
      if (res.writableEnded || res.destroyed) return
      // Every other failure here is operational, not internal: an SSH
      // connect timeout, an auth or host-key refusal, a remote directory
      // that does not exist, a machine that is not configured. The caller
      // can act on the real cause, so it is passed through as the refused
      // exec's reason instead of a generic internal error.
      this.options.logger.warn(`dsh-task-inbox: exec failed: ${describe(error)}`)
      sendJson(res, 502, { ok: false, code: 'exec_failed', error: describe(error) })
      return
    }
    if (res.writableEnded || res.destroyed) return
    sendJson(res, 200, result)
  }

  /**
   * Dispatch `/v1/fs/read`, `/v1/fs/edit`, and `/v1/fs/write`.
   * @param engine - worker to drive.
   * @param req - incoming request.
   * @param res - response to write.
   * @param segments - path segments after the leading slash.
   */
  private async fsRoute(
    engine: WorkerEngine,
    req: IncomingMessage,
    res: ServerResponse,
    segments: readonly string[],
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const action = segments[2]
    if (segments.length !== 3 || (action !== 'read' && action !== 'edit' && action !== 'write')) {
      sendJson(res, 404, { error: `no route for ${method} /${segments.join('/')}` })
      return
    }
    if (!methodAllowed(res, method, ['POST'])) return

    const body = await this.readJson(req)
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error })
      return
    }
    const invalid = (error: string): void => {
      sendJson(res, 400, { ok: false, code: 'invalid_fs_request', error })
    }
    if (!isRecord(body.value)) {
      invalid('body must be a JSON object')
      return
    }
    const value = body.value
    const hasCwd = value.cwd !== undefined
    const hasRemote = value.remote !== undefined
    if (hasCwd === hasRemote) {
      invalid('exactly one of "cwd" or "remote" is required; they are mutually exclusive')
      return
    }
    if (hasCwd && (typeof value.cwd !== 'string' || value.cwd.trim() === '')) {
      invalid('"cwd" must be a non-empty string')
      return
    }
    let remote: RemoteTargetInput | undefined
    if (hasRemote) {
      if (!isRecord(value.remote) || typeof value.remote.machine !== 'string'
        || value.remote.machine.trim() === '' || typeof value.remote.path !== 'string'
        || value.remote.path.trim() === '') {
        invalid('"remote" must be an object with non-empty string "machine" and "path"')
        return
      }
      remote = { machine: value.remote.machine, path: value.remote.path }
    }
    if (typeof value.path !== 'string' || value.path.trim() === '') {
      invalid('"path" must be a non-empty string')
      return
    }
    const filePath = value.path.trim()

    let cwd = hasCwd ? (value.cwd as string) : ''
    let ensuredRemote: string | undefined
    if (remote !== undefined) {
      try {
        const ensured = await engine.ensureRemoteAnchor(remote)
        cwd = ensured.dir
        ensuredRemote = formatRemoteTarget({
          ...(ensured.machine.kind === undefined ? {} : { kind: ensured.machine.kind }),
          ...(ensured.machine.distro === undefined ? {} : { distro: ensured.machine.distro }),
          username: ensured.machine.username,
          host: ensured.machine.host,
          port: ensured.machine.port,
          remotePath: ensured.remotePath,
        })
      } catch (error) {
        if (isRemoteDevelopmentUnavailable(error)) {
          sendJson(res, 400, { ok: false, code: 'remote-development-unavailable', error: describe(error) })
          return
        }
        invalid(describe(error))
        return
      }
    }
    const annotated = engine.remoteTargetForPath(cwd) ?? ensuredRemote
    const attempt = new AbortController()
    res.on('close', () => { attempt.abort() })

    try {
      if (action === 'read') {
        let startLine: number | undefined
        if (value.startLine !== undefined) {
          if (typeof value.startLine !== 'number' || !Number.isInteger(value.startLine) || value.startLine < 1) {
            invalid('"startLine" must be a positive integer')
            return
          }
          startLine = value.startLine
        }
        let endLine: number | undefined
        if (value.endLine !== undefined) {
          if (typeof value.endLine !== 'number' || !Number.isInteger(value.endLine) || value.endLine < 1) {
            invalid('"endLine" must be a positive integer')
            return
          }
          endLine = value.endLine
        }
        let maxChars: number | undefined
        if (value.maxChars !== undefined) {
          if (typeof value.maxChars !== 'number' || !Number.isInteger(value.maxChars)
            || value.maxChars < MIN_FS_READ_MAX_CHARS || value.maxChars > MAX_FS_READ_MAX_CHARS) {
            invalid(
              `"maxChars" must be an integer from ${String(MIN_FS_READ_MAX_CHARS)} to ${String(MAX_FS_READ_MAX_CHARS)}`,
            )
            return
          }
          maxChars = value.maxChars
        }
        const result = await engine.readFile({
          cwd,
          path: filePath,
          ...(annotated === undefined ? {} : { remote: annotated }),
          ...(startLine === undefined ? {} : { startLine }),
          ...(endLine === undefined ? {} : { endLine }),
          ...(maxChars === undefined ? {} : { maxChars }),
          signal: attempt.signal,
        })
        if (res.writableEnded || res.destroyed) return
        sendJson(res, 200, result)
        return
      }

      // Mutating routes (`edit` / `write`) share `mode` and `expectedVersion`.
      let mode: TaskMode = 'edit'
      if (value.mode !== undefined) {
        if (typeof value.mode !== 'string' || !TASK_MODES.some(candidate => candidate === value.mode)) {
          invalid(`"mode" must be one of ${TASK_MODES.join(' | ')}, got ${JSON.stringify(value.mode)}`)
          return
        }
        mode = value.mode as TaskMode
      }
      let expectedVersion: string | undefined
      if (value.expectedVersion !== undefined) {
        if (typeof value.expectedVersion !== 'string' || value.expectedVersion === '') {
          invalid('"expectedVersion" must be a non-empty string')
          return
        }
        expectedVersion = value.expectedVersion
      }

      if (action === 'edit') {
        if (!Array.isArray(value.edits) || value.edits.length === 0) {
          invalid('"edits" must be a non-empty array of { target, replacement, replaceAll? }')
          return
        }
        const edits: FsEditItem[] = []
        for (let idx = 0; idx < value.edits.length; idx += 1) {
          const raw = value.edits[idx]
          if (!isRecord(raw) || typeof raw.target !== 'string' || raw.target.length === 0
            || typeof raw.replacement !== 'string') {
            invalid(`edits[${String(idx)}] must have a non-empty string "target" and a string "replacement"`)
            return
          }
          if (raw.replaceAll !== undefined && typeof raw.replaceAll !== 'boolean') {
            invalid(`edits[${String(idx)}].replaceAll must be a boolean`)
            return
          }
          edits.push({
            target: raw.target,
            replacement: raw.replacement,
            ...(raw.replaceAll === undefined ? {} : { replaceAll: raw.replaceAll }),
          })
        }
        const result = await engine.editFile({
          cwd,
          path: filePath,
          ...(annotated === undefined ? {} : { remote: annotated }),
          mode,
          edits,
          ...(expectedVersion === undefined ? {} : { expectedVersion }),
          signal: attempt.signal,
        })
        if (res.writableEnded || res.destroyed) return
        sendJson(res, 200, result)
        return
      }

      // `write`
      if (typeof value.content !== 'string') {
        invalid('"content" must be a string')
        return
      }
      if (value.createOnly !== undefined && typeof value.createOnly !== 'boolean') {
        invalid('"createOnly" must be a boolean')
        return
      }
      const result = await engine.writeFile({
        cwd,
        path: filePath,
        ...(annotated === undefined ? {} : { remote: annotated }),
        mode,
        content: value.content,
        ...(value.createOnly === true ? { createOnly: true } : {}),
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
        signal: attempt.signal,
      })
      if (res.writableEnded || res.destroyed) return
      sendJson(res, 200, result)
    } catch (error) {
      if (res.writableEnded || res.destroyed) return
      if (isFsUnavailableError(error)) {
        sendJson(res, 503, { ok: false, code: 'fs-unavailable', error: describe(error) })
        return
      }
      const code = fsErrorCode(error)
      if (code === 'FS_SANDBOX_DENIED') {
        sendJson(res, 403, { ok: false, code, error: describe(error) })
        return
      }
      if (code === 'FS_NOT_FOUND') {
        sendJson(res, 404, { ok: false, code, error: describe(error) })
        return
      }
      if (code === 'FS_STALE_VERSION' || code === 'FS_NOT_OBSERVED') {
        sendJson(res, 409, { ok: false, code, error: describe(error) })
        return
      }
      if (
        code === 'FS_NOT_TEXT'
        || code === 'FS_NOT_REGULAR_FILE'
        || code === 'FS_TOO_LARGE'
        || code === 'FS_EDIT_NOT_FOUND'
        || code === 'FS_AMBIGUOUS_EDIT'
      ) {
        sendJson(res, 400, { ok: false, code, error: describe(error) })
        return
      }
      this.options.logger.warn(`dsh-task-inbox: fs ${action} failed: ${describe(error)}`)
      sendJson(res, 502, { ok: false, code: 'fs_failed', error: describe(error) })
    }
  }

  /**
   * Stop one task.
   * @param engine - worker to steer.
   * @param req - incoming request.
   * @param res - response to write.
   * @param taskId - task to cancel.
   */
  private async cancel(
    engine: WorkerEngine,
    req: IncomingMessage,
    res: ServerResponse,
    taskId: string,
  ): Promise<void> {
    const body = await this.readJson(req)
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error })
      return
    }
    const reason = isRecord(body.value) && typeof body.value.reason === 'string'
      ? body.value.reason
      : undefined
    // `unknown` is an outcome of a well-formed cancel, not a transport failure:
    // the client asked about an id this worker never saw and learns exactly that.
    sendJson(res, 200, engine.cancelTask(taskId, reason))
  }

  /**
   * Open one task's event stream.
   *
   * The subscription happens after the headers, so the client's `open` and the
   * engine's snapshot cannot disagree: the snapshot is whatever the worker knew
   * when the stream opened, and every later fact arrives as an event. The stream
   * closes itself after `finished`, because a client waiting on that event would
   * otherwise hold a socket open for a task that can say nothing more.
   * @param req - incoming request, watched for a client disconnect.
   * @param res - response to stream into.
   * @param taskId - task to watch.
   */
  private openEvents(req: IncomingMessage, res: ServerResponse, taskId: string): void {
    const engine = this.engine
    if (engine === undefined) {
      sendJson(res, 503, { error: 'the worker is stopping' })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    res.flushHeaders()
    let closed = false
    let unsubscribe: () => void = () => {}
    let ping: NodeJS.Timeout | undefined
    const stream: OpenStream = {
      close: (): void => {
        if (closed) return
        closed = true
        if (ping !== undefined) clearInterval(ping)
        unsubscribe()
        this.streams.delete(stream)
        if (!res.writableEnded) res.end()
      },
    }
    this.streams.add(stream)
    ping = setInterval(() => {
      if (closed) return
      res.write(': ping\n\n')
    }, this.pingIntervalMs)
    // A heartbeat must never be the reason the process stays alive.
    ping.unref()
    req.on('close', stream.close)
    res.on('close', stream.close)
    unsubscribe = engine.subscribeTask(taskId, (event) => {
      if (closed) return
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      // A task already finished is told its result once and then released: a
      // client that reconnects after the fact must not hold a socket open for
      // an event that can never come.
      if (event.type === 'finished' || (event.type === 'snapshot' && event.state === 'finished')) {
        stream.close()
      }
    })
    // The initial snapshot is delivered before `subscribeTask` returns its
    // disposer, so a task that was already finished closed the stream while
    // `unsubscribe` was still the placeholder. Release the real subscription.
    if (closed) unsubscribe()
  }

  /**
   * Read one JSON request body, refusing one that is malformed or too large.
   * @param req - incoming request.
   * @returns the parsed value, or a status and message to answer with.
   */
  private async readJson(req: IncomingMessage): Promise<BodyResult> {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    await new Promise<void>((resolve) => {
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > this.maxBodyBytes) {
          // Keep draining so the client can read the 413, but stop spending
          // memory on a body this server will never use.
          tooLarge = true
          chunks.length = 0
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => { resolve() })
      req.on('close', () => { resolve() })
      req.on('error', () => { resolve() })
    })
    if (tooLarge) {
      return { ok: false, status: 413, error: `request body exceeds ${String(this.maxBodyBytes)} bytes` }
    }
    if (!req.complete) {
      return { ok: false, status: 400, error: 'client disconnected before the body was complete' }
    }
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (text === '') return { ok: true, value: {} }
    try {
      return { ok: true, value: JSON.parse(text) }
    } catch {
      return { ok: false, status: 400, error: 'request body is not valid JSON' }
    }
  }

  /**
   * Read the state a status request reports.
   * @returns the listening facts plus the worker's own status.
   */
  private statusPayload(): Record<string, unknown> {
    const worker = this.engine?.getStatus() ?? STOPPED_WORKER
    return {
      url: this.url,
      port: this.boundPort,
      pid: process.pid,
      startedAt: this.startedAt,
      endpointFile: this.endpointFile,
      running: worker.running,
      runningIds: worker.runningIds,
      queuedIds: worker.queuedIds,
      last: worker.last,
      stats: worker.stats,
    }
  }
}

/**
 * Read the `limit` and `window_sec` parameters of a task query.
 *
 * Unreadable values are omitted rather than refused: the engine clamps what it
 * accepts, and a checkpoint with a sloppy number should still get an answer.
 * @param url - parsed request URL.
 * @returns the limits the engine's `getTask` takes.
 */
function taskViewOptions(url: URL): TaskViewOptions {
  const limit = url.searchParams.get('limit')
  const windowSec = url.searchParams.get('window_sec')
  const parsedLimit = limit === null ? undefined : Number(limit)
  const parsedWindow = windowSec === null ? undefined : Number(windowSec)
  return {
    ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
    ...(parsedWindow !== undefined && Number.isFinite(parsedWindow) ? { windowSec: parsedWindow } : {}),
  }
}
