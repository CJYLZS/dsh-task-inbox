#!/usr/bin/env node
/**
 * Zero-dependency CLI client for the dsh-task-inbox local HTTP + SSE API.
 *
 * Lets an upstream orchestration agent (Antigravity, Claude Code, Codex, etc.)
 * probe the worker, dispatch tasks, block on a task's event stream with zero
 * model-turn polling, answer permission requests and user questions, and ask
 * the worker to abandon a task whose result nobody wants any more.
 *
 * The rendezvous is a discovery file (`server.json`) written by the plugin: it
 * names the loopback URL and the Bearer token every `/v1/*` request must carry.
 * Nothing here reads or writes protocol files, and nothing here polls in a
 * loop: a task's lifecycle arrives as Server-Sent Events.
 *
 * Requires Node.js >= 22 (native `fetch`, no external dependencies).
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

/** Exit code: the requested work succeeded. */
const EXIT_OK = 0
/** Exit code: the task finished with `status: error`, or a control request was refused. */
const EXIT_TASK_ERROR = 1
/** Exit code: the worker is unreachable, or the command line itself is wrong. */
const EXIT_UNREACHABLE = 2
/** Exit code: the checkpoint expired while the task is still running. */
const EXIT_CHECKPOINT = 3
/** Exit code: the task is blocked on a permission approval. */
const EXIT_APPROVAL = 4
/** Exit code: the task is blocked on a user question. */
const EXIT_QUESTION = 5

/** Discovery file name inside an inbox directory. */
const ENDPOINT_FILE_NAME = 'server.json'

/** Task modes the worker accepts. */
const TASK_MODES = new Set(['read-only', 'edit', 'full-access'])

/** Cancel outcomes the worker can report. */
const CANCEL_OUTCOMES = new Set([
  'cancelled_queued',
  'cancelling_running',
  'already_finished',
  'unknown',
])

/** Task id shape the worker accepts; validated before a request is sent. */
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/**
 * Seconds one blocking wait covers before it reports a checkpoint.
 *
 * This is a client-side checkpoint, not a task deadline: when it expires the
 * CLI asks the worker for the progress of the last window and returns it, so
 * the orchestrator decides whether to keep waiting or to cancel. The task
 * itself is never interrupted by this number.
 */
const DEFAULT_CHECKPOINT_SEC = 300

/** The only addresses this client will talk to. */
const LOOPBACK_URL = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:\/.*)?$/u

/** Separator between two SSE frames, whatever line ending produced it. */
const FRAME_BOUNDARY = /\r\n\r\n|\n\n|\r\r/u

/** Characters one `recent:` line keeps before it is cut. */
const RECENT_LINE_CHARS = 200

/** Characters the indented `detail:` line of a question keeps. */
const DETAIL_LINE_CHARS = 300

/** Characters the compact `args:` line of an approval keeps. */
const ARGUMENT_LINE_CHARS = 400

/** Characters the `reason:` line of an approval keeps. */
const REASON_LINE_CHARS = 300

/** Characters an `err=` field keeps, so a stack trace cannot bloat the result. */
const ERROR_LINE_CHARS = 300

/** Marker appended to text a line budget had to cut. */
const CUT_MARKER = '…'

/** Options every command accepts, whatever else it needs. */
const COMMON_OPTIONS = {
  endpoint: { type: 'string' },
  dir: { type: 'string' },
  // Accepted as a harmless no-op: the directory protocol is gone, but an
  // existing command line that still passes it must keep working.
  archive: { type: 'boolean', default: false },
  // The HTTP server answers immediately, so the probe budget has nothing to
  // wait for; the flag stays accepted for the same reason.
  'probe-ms': { type: 'string' },
  json: { type: 'boolean', default: false },
}

/**
 * A failure that carries the exit code this CLI must return.
 *
 * `stage` is what `--json` reports, so a parser can tell "the worker never
 * answered" from "the task failed" without reading the message.
 */
class CliError extends Error {
  /**
   * @param {number} exitCode - process exit code.
   * @param {string} message - what the user should fix.
   * @param {{stage?: string}} [options] - extra JSON document fields.
   */
  constructor(exitCode, message, options = {}) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
    this.stage = options.stage ?? 'error'
  }
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param {unknown} error - thrown value.
 * @returns {string} a message safe to print.
 */
function describe(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable thrown value>'
  }
}

/**
 * Read the checkpoint length out of the parsed options.
 *
 * `--wait-sec` is the pre-checkpoint spelling of the same option, kept so an
 * existing command line keeps working; accepting both at once would make the
 * effective value depend on argument order, so it is refused instead.
 * @param {Record<string, string | undefined>} values - parsed command options.
 * @returns {number} checkpoint length in seconds.
 */
function parseCheckpointSec(values) {
  const primary = values.checkpoint
  const alias = values['wait-sec']
  if (primary !== undefined && alias !== undefined) {
    throw new CliError(EXIT_UNREACHABLE, '--checkpoint and --wait-sec are the same option; pass only one of them')
  }
  if (primary !== undefined) return parsePositiveNumber(primary, '--checkpoint')
  if (alias !== undefined) return parsePositiveNumber(alias, '--wait-sec')
  return DEFAULT_CHECKPOINT_SEC
}

/**
 * Parse one strictly positive finite number.
 * @param {string} raw - flag value.
 * @param {string} flagName - name used in the failure message.
 * @returns {number} the number.
 */
function parsePositiveNumber(raw, flagName) {
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) {
    throw new CliError(EXIT_UNREACHABLE, `${flagName} must be a positive number, got ${JSON.stringify(raw)}`)
  }
  return num
}

/**
 * Parse one strictly positive integer.
 * @param {string} raw - flag value.
 * @param {string} flagName - name used in the failure message.
 * @returns {number} the integer.
 */
function parsePositiveInt(raw, flagName) {
  const num = Number(raw)
  if (!Number.isInteger(num) || num <= 0) {
    throw new CliError(EXIT_UNREACHABLE, `${flagName} must be a positive integer, got ${JSON.stringify(raw)}`)
  }
  return num
}

/**
 * Parse one non-negative integer.
 * @param {string} raw - flag value.
 * @param {string} flagName - name used in the failure message.
 * @returns {number} the integer.
 */
function parseNonNegativeInt(raw, flagName) {
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 0) {
    throw new CliError(EXIT_UNREACHABLE, `${flagName} must be a whole number of 0 or more, got ${JSON.stringify(raw)}`)
  }
  return num
}

/**
 * Split one `--remote` value into its machine query and remote path.
 *
 * The separator is the first `:/` — the colon immediately before the absolute
 * POSIX path — so `build-box:/srv/app`, `root@1.2.3.4:/srv/app`,
 * `root@1.2.3.4:2222:/srv/app`, `wsl:Ubuntu:/home/app`, and `wsl:/tmp` all
 * split the same way: everything before it is the machine query (an id, a
 * name, WSL coordinates, or SSH coordinates), everything from the slash on is
 * the absolute remote path.
 * @param {string} spec - raw flag value.
 * @returns {{machine: string, path: string}} the target.
 */
function parseRemoteSpec(spec) {
  const index = spec.indexOf(':/')
  const machine = index < 1 ? '' : spec.slice(0, index)
  const path = index < 1 ? '' : spec.slice(index + 1)
  if (machine.trim() === '' || !path.startsWith('/') || path === '') {
    throw new CliError(
      EXIT_UNREACHABLE,
      '--remote must be <machine>:/<remote-path> (for example build-box:/srv/app'
        + ' or wsl:Ubuntu:/home/app), got ' + JSON.stringify(spec),
    )
  }
  return { machine, path }
}

/**
 * Test whether one string can name a task.
 * @param {string} id - candidate task id.
 * @returns {boolean} true when the worker would accept it.
 */
function isTaskId(id) {
  return TASK_ID_PATTERN.test(id) && !id.endsWith('.tmp') && !id.endsWith('.running')
}

/**
 * Strip a leading UTF-8 BOM (`\uFEFF`) if present.
 *
 * Windows PowerShell 5.1 pipes and BOM-encoded files emit `EF BB BF` at the
 * start of UTF-8 streams, which breaks remote POSIX shells and JSON parsers.
 * @param {string} text - decoded UTF-8 text.
 * @returns {string} text without a leading BOM.
 */
function stripLeadingBom(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

/**
 * Read task instructions or payload text from stdin.
 *
 * A terminal means nobody piped anything in, and blocking on it would hang the
 * command; only a non-terminal stdin is read. Chunks are concatenated as raw
 * buffers before UTF-8 decoding so multibyte characters split across chunk
 * boundaries are never corrupted, and any leading UTF-8 BOM is stripped.
 * @returns {Promise<string>} the text, or an empty string.
 */
async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return stripLeadingBom(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Test whether a command line asks for JSON output.
 *
 * Used before parsing, because a discovery or usage failure must still produce
 * exactly one machine-readable document when `--json` was given.
 * @param {readonly string[]} argv - arguments after the subcommand.
 * @returns {boolean} whether `--json` appears.
 */
function wantsJson(argv) {
  return argv.some(argument => argument === '--json' || argument.startsWith('--json='))
}

/**
 * Read the default discovery file path, in the order the plugin documents.
 *
 * The order has to match `defaultEndpointFile()` in `src/config.ts`: an
 * operator exports one variable and both sides resolve the same file.
 * @param {NodeJS.ProcessEnv} [env] - environment to read.
 * @returns {string} the discovery file path.
 */
function defaultEndpointFile(env = process.env) {
  const named = env.DSH_INBOX_ENDPOINT?.trim()
  if (named !== undefined && named !== '') return named
  const inbox = env.DSH_INBOX_DIR?.trim()
  if (inbox !== undefined && inbox !== '') return join(inbox, ENDPOINT_FILE_NAME)
  const home = env.DSH_HOME?.trim()
  return join(home !== undefined && home !== '' ? home : join(homedir(), '.dsh'), 'inbox', ENDPOINT_FILE_NAME)
}

/**
 * Resolve the discovery file for one invocation.
 *
 * `--endpoint` is the most specific spelling and wins over everything, then the
 * environment variable, then `--dir`, and only then the defaults.
 * @param {{endpoint?: string, dir?: string}} values - parsed command options.
 * @param {NodeJS.ProcessEnv} [env] - environment to read.
 * @returns {{path: string, source: string}} the file and how it was chosen.
 */
function resolveEndpointPath(values, env = process.env) {
  const explicit = values.endpoint?.trim()
  if (explicit !== undefined && explicit !== '') {
    return { path: resolve(explicit), source: '--endpoint' }
  }
  const named = env.DSH_INBOX_ENDPOINT?.trim()
  if (named !== undefined && named !== '') return { path: named, source: 'DSH_INBOX_ENDPOINT' }
  const dir = values.dir?.trim()
  if (dir !== undefined && dir !== '') {
    return { path: join(dir, ENDPOINT_FILE_NAME), source: '--dir' }
  }
  return { path: defaultEndpointFile(env), source: 'default' }
}

/**
 * Read and validate one discovery document.
 * @param {string} path - discovery file path.
 * @param {string} source - how the path was chosen, for the failure message.
 * @returns {Promise<{path: string, url: string, token: string, pid?: number, startedAt?: string}>}
 *   the connection facts.
 * @throws {CliError} with exit code 2 when the file is missing, corrupt, or unusable.
 */
async function readEndpoint(path, source) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `cannot read the inbox discovery file ${path} (resolved from ${source}): ${describe(error)}.`
        + ' Start the server with `/inbox on`, or export DSH_INBOX_ENDPOINT.',
      { stage: 'unreachable' },
    )
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CliError(
      EXIT_UNREACHABLE,
      `${path} is not a JSON document; the inbox server may have been interrupted while writing it.`
        + ' Delete it and run `/inbox on` again.',
      { stage: 'unreachable' },
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `${path} must contain a JSON object with "url" and "token", got ${JSON.stringify(parsed)}.`,
      { stage: 'unreachable' },
    )
  }
  const url = typeof parsed.url === 'string' ? parsed.url.trim().replace(/\/+$/u, '') : ''
  const token = typeof parsed.token === 'string' ? parsed.token.trim() : ''
  if (url === '' || token === '' || !LOOPBACK_URL.test(url)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `${path} does not name a usable loopback server: "url" must be http://127.0.0.1:<port>`
        + ` and "token" must be a non-empty string. Run \`/inbox status\` and start the server again.`,
      { stage: 'unreachable' },
    )
  }
  return {
    path,
    url,
    token,
    ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
    ...(typeof parsed.startedAt === 'string' ? { startedAt: parsed.startedAt } : {}),
  }
}

/**
 * Read the failure message out of one HTTP response.
 * @param {{payload?: unknown, text?: string}} response - response to read.
 * @param {string} fallback - message when the body carries none.
 * @returns {string} the message to print.
 */
function failureMessage(response, fallback) {
  const payload = response.payload
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    if (typeof payload.error === 'string' && payload.error !== '') return payload.error
    if (typeof payload.code === 'string' && payload.code !== '') {
      return `${payload.code}${typeof payload.error === 'string' ? `: ${payload.error}` : ''}`
    }
  }
  const text = typeof response.text === 'string' ? response.text.trim() : ''
  if (text !== '') return text
  return fallback
}

/** One authenticated client for one running inbox server. */
class InboxClient {
  /**
   * @param {{path: string, url: string, token: string, pid?: number, startedAt?: string}} endpoint
   *   connection facts read from the discovery file.
   */
  constructor(endpoint) {
    this.endpoint = endpoint
  }

  /** @returns {string} the server base URL. */
  get url() {
    return this.endpoint.url
  }

  /**
   * Send one request and decode its JSON body.
   *
   * A refused connection and a rejected token both mean "this client cannot
   * talk to that worker" and exit 2; only a real HTTP answer is returned.
   * @param {string} method - HTTP method.
   * @param {string} path - path and query, starting with `/v1/`.
   * @param {unknown} [body] - JSON body to send, when the method takes one.
   * @param {{signal?: AbortSignal}} [options] - request cancellation.
   * @returns {Promise<{status: number, ok: boolean, payload?: unknown, text: string}>} the answer.
   * @throws {CliError} with exit code 2 when the server cannot be reached.
   */
  async request(method, path, body, options = {}) {
    const target = new URL(path, this.url)
    const headers = {
      Authorization: `Bearer ${this.endpoint.token}`,
      Accept: 'application/json',
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response
    try {
      response = await fetch(target, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw new CliError(
        EXIT_UNREACHABLE,
        `cannot reach the dsh-task-inbox server at ${this.url}: ${describe(error)}.`
          + ` The discovery file ${this.endpoint.path} may be stale; check \`/inbox status\`.`,
        { stage: 'unreachable' },
      )
    }
    if (response.status === 401 || response.status === 403) {
      throw new CliError(
        EXIT_UNREACHABLE,
        `the inbox server at ${this.url} rejected this client's token (HTTP ${response.status}).`
          + ` Re-read ${this.endpoint.path}, or start the server again.`,
        { stage: 'unreachable' },
      )
    }
    let text = ''
    try {
      text = await response.text()
    } catch (error) {
      throw new CliError(
        EXIT_UNREACHABLE,
        `the inbox server at ${this.url} closed the connection before answering: ${describe(error)}.`,
        { stage: 'unreachable' },
      )
    }
    let payload
    if (text.trim() !== '') {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = undefined
      }
    }
    return { status: response.status, ok: response.ok, payload, text }
  }

  /**
   * Send one GET request.
   * @param {string} path - path and query.
   * @param {{signal?: AbortSignal}} [options] - cancellation.
   * @returns {Promise<{status: number, ok: boolean, payload?: unknown, text: string}>} the answer.
   */
  async get(path, options) {
    return await this.request('GET', path, undefined, options)
  }

  /**
   * Send one JSON POST request.
   * @param {string} path - path.
   * @param {unknown} body - JSON body.
   * @returns {Promise<{status: number, ok: boolean, payload?: unknown, text: string}>} the answer.
   */
  async post(path, body) {
    return await this.request('POST', path, body)
  }
}

/**
 * Resolve the discovery file and build a client.
 * @param {{endpoint?: string, dir?: string}} values - parsed command options.
 * @returns {Promise<InboxClient>} the client.
 * @throws {CliError} with exit code 2 when there is nothing to talk to.
 */
async function connect(values) {
  const resolved = resolveEndpointPath(values)
  const endpoint = await readEndpoint(resolved.path, resolved.source)
  return new InboxClient(endpoint)
}

/**
 * Open one task's Server-Sent Events stream.
 * @param {InboxClient} client - server to talk to.
 * @param {string} taskId - task to watch.
 * @param {AbortSignal} signal - cancellation, including the checkpoint timer.
 * @returns {Promise<Response>} the streaming response.
 */
async function openEventStream(client, taskId, signal) {
  const target = new URL(`/v1/tasks/${encodeURIComponent(taskId)}/events`, client.url)
  let response
  try {
    response = await fetch(target, {
      headers: {
        Authorization: `Bearer ${client.endpoint.token}`,
        Accept: 'text/event-stream',
      },
      signal,
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    throw new CliError(
      EXIT_UNREACHABLE,
      `cannot reach the dsh-task-inbox server at ${client.url}: ${describe(error)}.`
        + ` The discovery file ${client.endpoint.path} may be stale; check \`/inbox status\`.`,
      { stage: 'unreachable' },
    )
  }
  if (response.status === 401 || response.status === 403) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `the inbox server at ${client.url} rejected this client's token (HTTP ${response.status}).`
        + ` Re-read ${client.endpoint.path}, or start the server again.`,
      { stage: 'unreachable' },
    )
  }
  if (!response.ok) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `the worker refused the event stream for task ${taskId}:`
        + ` ${failureMessage({ payload: undefined, text: await response.text() }, `HTTP ${response.status}`)}`,
      { stage: 'unreachable' },
    )
  }
  return response
}

/**
 * Parse one SSE frame.
 *
 * Comments (`: ping`) and frames without `data` are heartbeat artefacts and are
 * ignored. The event name is a fallback only: the server puts `type` inside the
 * JSON body so a frame split across chunks still identifies itself.
 * @param {string} frame - complete frame text.
 * @returns {Record<string, unknown> | undefined} the decoded event, when it carries one.
 */
function parseSseFrame(frame) {
  let eventName = ''
  const data = []
  for (const line of frame.split(/\r\n|\n|\r/u)) {
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value
    else if (field === 'data') data.push(value)
  }
  if (data.length === 0) return undefined
  let parsed
  try {
    parsed = JSON.parse(data.join('\n'))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const type = typeof parsed.type === 'string' && parsed.type !== '' ? parsed.type : eventName
  if (type === '') return undefined
  return { ...parsed, type }
}

/**
 * Find the next complete frame boundary in a chunk buffer.
 * @param {string} buffer - decoded text received so far.
 * @returns {{index: number, length: number} | undefined} the boundary, when one is present.
 */
function findFrameBoundary(buffer) {
  const match = FRAME_BOUNDARY.exec(buffer)
  return match === null ? undefined : { index: match.index, length: match[0].length }
}

/**
 * Decode one SSE stream into event objects.
 *
 * Handles chunked frames (a frame may arrive in pieces), `\r\n`, `\r`, and `\n`
 * line endings, and comment-only heartbeat frames.
 * @param {Response} response - streaming response.
 * @returns {AsyncGenerator<Record<string, unknown>>} the events, in arrival order.
 */
async function* readSseEvents(response) {
  const body = response.body
  if (body === null) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const boundary = findFrameBoundary(buffer)
        if (boundary === undefined) break
        const frame = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary.length)
        const event = parseSseFrame(frame)
        if (event !== undefined) yield event
      }
    }
    buffer += decoder.decode()
    for (;;) {
      const boundary = findFrameBoundary(buffer)
      if (boundary === undefined) break
      const frame = buffer.slice(0, boundary.index)
      buffer = buffer.slice(boundary.index + boundary.length)
      const event = parseSseFrame(frame)
      if (event !== undefined) yield event
    }
    const tail = parseSseFrame(buffer)
    if (tail !== undefined) yield tail
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The stream was already closed by the server or the abort.
    }
  }
}

/**
 * Ask the worker how a task is doing after a checkpoint expired.
 *
 * The question is deliberately read-only and never cancels anything: the
 * orchestrator decides what happens next. A task that finished inside the
 * window is reported as a normal result, because making the caller wait another
 * checkpoint for a result that already exists would be wasteful.
 * @param {InboxClient} client - server to ask.
 * @param {string} taskId - task to read.
 * @param {number} checkpointSec - window that was just watched.
 * @param {object | undefined} lastProgress - newest progress seen on the stream.
 * @returns {Promise<object>} one wait outcome.
 */
async function checkpointOutcome(client, taskId, checkpointSec, lastProgress) {
  const query = `/v1/tasks/${encodeURIComponent(taskId)}?limit=5&window_sec=${String(Math.ceil(checkpointSec))}`
  let view
  try {
    const response = await client.get(query)
    if (!response.ok) {
      if (lastProgress !== undefined) return { kind: 'checkpoint', state: 'running', progress: lastProgress, checkpointSec }
      throw new CliError(
        EXIT_UNREACHABLE,
        `the worker answered HTTP ${response.status} for ${taskId}: ${failureMessage(response, 'no reason given')}`,
        { stage: 'unreachable' },
      )
    }
    view = response.payload
  } catch (error) {
    if (error instanceof CliError) {
      if (lastProgress === undefined) throw error
      return { kind: 'checkpoint', state: 'running', progress: lastProgress, checkpointSec }
    }
    if (lastProgress === undefined) throw error
    return { kind: 'checkpoint', state: 'running', progress: lastProgress, checkpointSec }
  }
  const payload = view !== null && typeof view === 'object' ? view : {}
  const state = typeof payload.state === 'string' ? payload.state : 'unknown'
  if (state === 'finished') return { kind: 'finished', result: payload.result }
  if (state === 'unknown') return { kind: 'unknown', taskId }
  return {
    kind: 'checkpoint',
    state,
    progress: payload.progress ?? lastProgress,
    checkpointSec,
  }
}

/**
 * Follow one task's event stream until it finishes, blocks, or the checkpoint expires.
 *
 * The checkpoint timer aborts the stream locally and then reads the task once;
 * the task keeps running throughout. A stream that closes without any of those
 * outcomes means the worker went away, which is reported as unreachable rather
 * than as a silent hang.
 * @param {InboxClient} client - server to watch.
 * @param {string} taskId - task to watch.
 * @param {number} checkpointSec - seconds to block before reporting progress.
 * @returns {Promise<object>} the wait outcome.
 */
async function waitForTask(client, taskId, checkpointSec) {
  const controller = new AbortController()
  let checkpointFired = false
  let lastProgress
  const timer = setTimeout(() => {
    checkpointFired = true
    controller.abort()
  }, Math.round(checkpointSec * 1000))
  timer.unref?.()
  try {
    const response = await openEventStream(client, taskId, controller.signal)
    for await (const event of readSseEvents(response)) {
      if (event.type === 'progress') {
        if (event.progress !== undefined) lastProgress = event.progress
        continue
      }
      if (event.type === 'snapshot') {
        if (event.progress !== undefined && event.progress !== null) lastProgress = event.progress
        if (event.state === 'unknown') return { kind: 'unknown', taskId }
        if (event.state === 'finished') return { kind: 'finished', result: event.result }
        if (event.pendingApproval !== undefined) return { kind: 'approval', approval: event.pendingApproval }
        if (event.pendingQuestion !== undefined) return { kind: 'question', question: event.pendingQuestion }
        continue
      }
      if (event.type === 'approval_required') return { kind: 'approval', approval: event.approval }
      if (event.type === 'question_required') return { kind: 'question', question: event.question }
      if (event.type === 'finished') return { kind: 'finished', result: event.result }
    }
    if (checkpointFired) return await checkpointOutcome(client, taskId, checkpointSec, lastProgress)
    return { kind: 'disconnected', taskId }
  } catch (error) {
    if (checkpointFired || (error instanceof Error && error.name === 'AbortError')) {
      return await checkpointOutcome(client, taskId, checkpointSec, lastProgress)
    }
    // A stream the worker tore down (or a socket the OS reset) is a lost
    // connection, not a task outcome: report it as one so the caller can wait
    // again instead of reading a bogus result.
    if (error instanceof CliError) throw error
    return { kind: 'disconnected', taskId, error: describe(error) }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/**
 * Flatten one value into a single line and cut it to a budget.
 *
 * The dense output is line-oriented: a `k=v` field or a `label:` line must not
 * grow a second line, so internal whitespace including newlines collapses. The
 * cut is marked, and `--json` still carries the untouched value.
 * @param {unknown} value - text to compact.
 * @param {number} max - characters to keep.
 * @param {string} [hint] - marker appended when the text had to be cut.
 * @returns {string} the compact text, or an empty string when unusable.
 */
function compactLine(value, max, hint = CUT_MARKER) {
  if (typeof value !== 'string') return ''
  const flat = value.replace(/\s+/gu, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max)}${hint}`
}

/**
 * Render the value of one `ctx=` field.
 *
 * `k` is rounded to the nearest thousand from 1000 up, because an orchestrator
 * acts on "roughly how full is the window" rather than the exact count; the
 * percentage, when the host measured one, is the decision signal. A count below
 * one thousand stays an integer so a small number does not round to `0k`.
 * @param {object} source - result, progress snapshot, or session summary.
 * @returns {string | undefined} `38k(4%)`, or undefined when no count is known.
 */
function formatContextValue(source) {
  const tokens = numberValue(source.context_tokens)
  if (tokens === undefined) return undefined
  const size = tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens)
  const ratio = numberValue(source.context_ratio)
  return ratio === undefined ? size : `${size}(${Math.round(ratio * 100)}%)`
}

/**
 * Render the context level as the `ctx=` field the dense lines carry.
 * @param {object} source - result, progress snapshot, or session summary.
 * @returns {string | undefined} the field, or undefined when nothing is known.
 */
function contextField(source) {
  const value = formatContextValue(source)
  return value === undefined ? undefined : `ctx=${value}`
}

/**
 * Read an optional numeric field out of a parsed document.
 * @param {unknown} value - candidate value.
 * @returns {number | undefined} the number, or undefined when absent or unusable.
 */
function numberValue(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Render the value fields of one progress snapshot as `k=v` tokens.
 *
 * Only fields that carry a decision signal appear: a zero token count, an
 * unmeasured context, or a window that was never asked for is a default, and a
 * default costs tokens without changing what the orchestrator should do.
 * @param {object} progress - progress snapshot from the worker.
 * @returns {string[]} the fields, in the order the dense lines print them.
 */
function progressFields(progress) {
  const fields = []
  const chunkSec = numberValue(progress.last_stream_chunk_sec_ago)
  if (chunkSec !== undefined) fields.push(`chunk=${chunkSec}s`)
  const calls = numberValue(progress.tool_calls)
  if (calls !== undefined) fields.push(`calls=${calls}`)
  const ctx = contextField(progress)
  if (ctx !== undefined) fields.push(ctx)
  const reasoningTokens = numberValue(progress.turn_reasoning_tokens)
  if (reasoningTokens !== undefined && reasoningTokens > 0) fields.push(`r_tok=${reasoningTokens}`)
  const outputTokens = numberValue(progress.turn_output_tokens)
  if (outputTokens !== undefined && outputTokens > 0) fields.push(`o_tok=${outputTokens}`)
  const approval = progress.pending_approval
  if (approval !== null && typeof approval === 'object' && typeof approval.approval_id === 'string') {
    fields.push(`pending_approval=${approval.approval_id}`)
  }
  const question = progress.pending_question
  if (question !== null && typeof question === 'object' && typeof question.question_id === 'string') {
    fields.push(`pending_question=${question.question_id}`)
  }
  return fields
}

/**
 * Render the phase of one progress snapshot.
 * @param {object} progress - progress snapshot from the worker.
 * @returns {string | undefined} the phase, or undefined when it is not reported.
 */
function progressPhase(progress) {
  const phase = typeof progress.phase === 'string' ? progress.phase.trim() : ''
  return phase === '' ? undefined : phase
}

/**
 * Render one progress snapshot as the single `prog:` line every command shares.
 *
 * `125s tool_running chunk=0s calls=17 ctx=38k(4%)` answers "is it alive, what
 * is it doing, and how much has it spent" in one line, so the same reader works
 * on a checkpoint, a `task` query, and a blocked request.
 * @param {object} progress - progress snapshot from the worker.
 * @returns {string} the line.
 */
function formatProgressLine(progress) {
  const elapsed = numberValue(progress.elapsed_sec) ?? 0
  const phase = progressPhase(progress) ?? 'unknown'
  return [`prog: ${elapsed}s ${phase}`, ...progressFields(progress)].join(' ')
}

/**
 * Render one tool call as the compact label the trail uses.
 * @param {unknown} tool - one entry of `recent_tools`.
 * @returns {string} `name(hint)` or `name`, and an empty string when unusable.
 */
function formatToolLabel(tool) {
  if (tool === null || typeof tool !== 'object') return ''
  const name = typeof tool.name === 'string' ? tool.name.trim() : ''
  if (name === '') return ''
  const hint = typeof tool.hint === 'string' ? tool.hint.trim() : ''
  return hint === '' ? name : `${name}(${hint})`
}

/**
 * Render a tool-call trail as one chain, collapsing consecutive repeats.
 *
 * `read(a.py) -> edit(a.py) -> pwsh(python -m unittest) x3` is the shape an
 * orchestrator needs: distinct steps read as progress, while the same label
 * repeated reads as a retry loop worth cancelling.
 * @param {readonly unknown[]} tools - `recent_tools` from a progress snapshot.
 * @returns {string} the chain, or an empty string when nothing is renderable.
 */
function formatToolTrail(tools) {
  const runs = []
  for (const tool of tools) {
    const label = formatToolLabel(tool)
    if (label === '') continue
    const previous = runs[runs.length - 1]
    if (previous !== undefined && previous.label === label) previous.count += 1
    else runs.push({ label, count: 1 })
  }
  return runs.map(run => (run.count > 1 ? `${run.label} x${run.count}` : run.label)).join(' -> ')
}

/**
 * Render the optional lines that follow one progress line.
 *
 * Two blocks, each omitted when empty: `tools:` is the collapsed call trail, one
 * line because a repeated label is the retry loop worth cancelling; `recent:` is
 * one line per sampled assistant message, cut to a line budget. The worker never
 * returns more than a handful of either, so this stays a few lines on every
 * surface.
 * @param {object} progress - progress snapshot from the worker.
 * @returns {string[]} the extra lines, possibly none.
 */
function formatProgressTrail(progress) {
  const lines = []
  const tools = Array.isArray(progress.recent_tools) ? progress.recent_tools : []
  const chain = formatToolTrail(tools)
  if (chain !== '') lines.push(`tools: ${chain}`)
  const recent = Array.isArray(progress.recent) ? progress.recent : []
  for (const sample of recent) {
    const at = numberValue(sample.at_sec)
    const text = compactLine(sample.text, RECENT_LINE_CHARS)
    if (text === '') continue
    lines.push(`recent: [${at === undefined ? 0 : at}s] ${text}`)
  }
  return lines
}

/**
 * Render one finished result as the lines `dispatch` and `wait` print.
 *
 * The head is one `k=v` line, so the stage token (`done` / `error`) is the first
 * thing a reader sees even where PowerShell folds a non-zero exit code into 1.
 * The body follows a `---` separator as raw text: escaping it would double every
 * newline and quote for no gain, since nothing here is parsed as JSON.
 * @param {object} result - finished result from the worker.
 * @param {string} fallbackTaskId - task id to print when the result omits it.
 * @returns {string} printable text.
 */
function formatResultText(result, fallbackTaskId) {
  const status = typeof result.status === 'string' ? result.status : 'error'
  const taskId = result.taskId ?? result.task_id ?? fallbackTaskId
  const parts = [status === 'done' ? 'done' : 'error', `task=${String(taskId)}`]
  const sessionId = typeof result.session_id === 'string' ? result.session_id : ''
  if (sessionId !== '') parts.push(`sid=${sessionId}`)
  if (status !== 'done') {
    const error = compactLine(result.error ?? 'unknown error', ERROR_LINE_CHARS)
    parts.push(`err=${error === '' ? 'unknown error' : error}`)
  }
  const duration = numberValue(result.duration_sec)
  if (duration !== undefined) parts.push(`${duration}s`)
  const ctx = contextField(result)
  if (ctx !== undefined) parts.push(ctx)
  if (typeof result.compacted === 'boolean') parts.push(`compacted=${String(result.compacted)}`)
  const body = typeof result.body === 'string' ? result.body : ''
  return `${parts.join(' ')}\n---\n${body}`
}

/**
 * Render the status document a `status` command reads.
 *
 * One fixed line answers "is the worker there, and what has it done", and a
 * second line appears only when there is something to say about running or
 * queued work or the last result. Empty lists and a missing `last` are their own
 * absence: printing `(idle)` and `(none)` spends tokens to say nothing.
 * @param {object} payload - `GET /v1/status` body.
 * @returns {string} printable text.
 */
function formatStatusText(payload) {
  const stats = payload.stats !== null && typeof payload.stats === 'object' ? payload.stats : {}
  const lines = [
    `ok ${payload.url ?? ''} pid=${String(payload.pid ?? 'unknown')}`
      + ` stats=${String(stats.submitted ?? 0)}/${String(stats.finished ?? 0)}/${String(stats.cancelled ?? 0)}`,
  ]
  const fields = []
  const runningIds = Array.isArray(payload.runningIds) ? payload.runningIds : []
  if (runningIds.length > 0) fields.push(`running=${runningIds.join(',')}`)
  else if (typeof payload.running === 'string' && payload.running !== '') fields.push(`running=${payload.running}`)
  const queuedIds = Array.isArray(payload.queuedIds) ? payload.queuedIds : []
  if (queuedIds.length > 0) fields.push(`queued=${String(queuedIds.length)}`)
  const last = payload.last
  if (last !== null && typeof last === 'object' && typeof last.id === 'string') {
    fields.push(`last=${last.id}:${String(last.status ?? 'unknown')}`)
  }
  if (fields.length > 0) lines.push(fields.join(' '))
  return lines.join('\n')
}

/**
 * Render one session view.
 * @param {object} view - `GET /v1/sessions/:id` body.
 * @param {string} fallbackId - id to print when the body omits it.
 * @returns {string} printable text.
 */
function formatSessionText(view, fallbackId) {
  const parts = [`session id=${String(view.session_id ?? fallbackId)}`, `state=${String(view.state ?? 'unknown')}`]
  const ctx = contextField(view)
  if (ctx !== undefined) parts.push(ctx)
  if (typeof view.cwd === 'string' && view.cwd !== '') parts.push(`cwd=${view.cwd}`)
  if (typeof view.remote === 'string' && view.remote !== '') parts.push(`remote=${view.remote}`)
  return parts.join(' ')
}

/**
 * Read one remote summary's kind, defaulting to `ssh` for older services.
 * @param {object} entry - one machine or anchor summary.
 * @returns {'ssh' | 'wsl'} the transport kind.
 */
function remoteKind(entry) {
  return entry.kind === 'wsl' ? 'wsl' : 'ssh'
}

/**
 * Render one machine's remote target.
 *
 * A WSL machine is named by its distribution (`wsl:<distro>`); an SSH port
 * `22` is the default and is left out, while any other port is spelled out so
 * the coordinates stay unambiguous.
 * @param {object} machine - one machine summary.
 * @returns {string} `wsl:<distro>`, `user@host`, or `user@host:port`.
 */
function formatMachineTarget(machine) {
  if (remoteKind(machine) === 'wsl') {
    const distro = typeof machine.distro === 'string' && machine.distro !== ''
      ? machine.distro
      : (typeof machine.name === 'string' && machine.name !== '' ? machine.name : 'default')
    return `wsl:${distro}`
  }
  const username = typeof machine.username === 'string' && machine.username !== '' ? machine.username : '-'
  const host = typeof machine.host === 'string' && machine.host !== '' ? machine.host : '-'
  return machine.port === 22 || machine.port === undefined
    ? `${username}@${host}`
    : `${username}@${host}:${String(machine.port)}`
}

/**
 * Render one anchor's remote target.
 *
 * A WSL anchor is rendered as `wsl:<distro>:<remotePath>`; an SSH anchor as
 * `user@host:/path` or `user@host:port:/path`.
 * @param {object} anchor - one anchor summary.
 * @returns {string} the remote target.
 */
function formatAnchorTarget(anchor) {
  const path = typeof anchor.remotePath === 'string' && anchor.remotePath !== '' ? anchor.remotePath : '-'
  if (remoteKind(anchor) === 'wsl') {
    const distro = typeof anchor.distro === 'string' && anchor.distro !== ''
      ? anchor.distro
      : (typeof anchor.machineName === 'string' && anchor.machineName !== ''
        ? anchor.machineName
        : 'default')
    return `wsl:${distro}:${path}`
  }
  const username = typeof anchor.username === 'string' && anchor.username !== '' ? anchor.username : '-'
  const host = typeof anchor.host === 'string' && anchor.host !== '' ? anchor.host : '-'
  return anchor.port === 22 || anchor.port === undefined
    ? `${username}@${host}:${path}`
    : `${username}@${host}:${String(anchor.port)}:${path}`
}

/**
 * Render the `GET /v1/remotes` document as two small tables.
 *
 * One header row per table names the columns once. An unmounted remote
 * service is one line — `remotes: unavailable` — because there is nothing
 * else true to say; `--json` carries the structured answer either way.
 * @param {object} payload - `GET /v1/remotes` body.
 * @returns {string} printable text.
 */
function formatRemotesText(payload) {
  if (payload.available !== true) return 'remotes: unavailable'
  const machines = Array.isArray(payload.machines) ? payload.machines : []
  const anchors = Array.isArray(payload.anchors) ? payload.anchors : []
  const cell = (value) => (typeof value === 'string' && value !== '' ? value : '-')
  const lines = []
  if (machines.length === 0) {
    lines.push('machines: (none)')
  } else {
    lines.push(`machines: ${machines.length}`, 'id | kind | name | target | workspace')
    for (const entry of machines) {
      const machine = entry !== null && typeof entry === 'object' ? entry : {}
      lines.push([
        cell(machine.id),
        remoteKind(machine),
        cell(machine.name),
        formatMachineTarget(machine),
        cell(machine.workspace),
      ].join(' | '))
    }
  }
  if (anchors.length === 0) {
    lines.push('anchors: (none)')
  } else {
    lines.push(`anchors: ${anchors.length}`, 'kind | target | dir')
    for (const entry of anchors) {
      const anchor = entry !== null && typeof entry === 'object' ? entry : {}
      lines.push([remoteKind(anchor), formatAnchorTarget(anchor), cell(anchor.dir)].join(' | '))
    }
  }
  return lines.join('\n')
}

/**
 * Render an exec duration in the seconds form the dense lines carry.
 * @param {unknown} durationMs - `durationMs` of an exec result.
 * @returns {string} `1.2s`.
 */
function formatExecDuration(durationMs) {
  const ms = numberValue(durationMs) ?? 0
  return `${(ms / 1000).toFixed(1)}s`
}

/** Default cap on the rendered exec text, in characters (`--max-chars`). */
const DEFAULT_EXEC_MAX_CHARS = 16000

/**
 * Cap one rendered exec text to a character budget, head and tail preserved.
 *
 * The verdict head is at the front and a command's last lines are usually
 * where its conclusion is, so an over-budget rendering keeps the head of the
 * text and its tail (roughly two thirds / one third of what fits) joined by
 * a marker that names the way back to the full output. The marker counts
 * inside the budget, so the result never exceeds `maxChars` — and `--json`
 * never comes through here at all, which keeps that mode lossless.
 * @param {string} text - complete rendered text.
 * @param {number} maxChars - character budget for the rendering.
 * @returns {string} the text, capped when it is over budget.
 */
function capExecText(text, maxChars) {
  if (text.length <= maxChars) return text
  const marker = `\n…[truncated, pass --max-chars ${String(maxChars)} or --json for full output]`
  const budget = maxChars - marker.length
  if (budget < 0) return text.slice(0, maxChars)
  const headLength = Math.floor(budget * 2 / 3)
  const tailLength = budget - headLength
  const head = text.slice(0, headLength)
  const tail = tailLength === 0 ? '' : text.slice(text.length - tailLength)
  return `${head}${marker}${tail}`
}

/**
 * Render one `POST /v1/exec` result.
 *
 * The head is one line — verdict, exit code, duration, and the timeout /
 * aborted / remote facts, in that order — and the streams follow a `---`
 * separator as raw text. stdout is never escaped: a command's own output is
 * the payload, and doubling it into JSON escapes would only make it harder
 * to read. stderr is labelled so the two streams cannot be confused. The
 * combined rendering is capped at `maxChars` (see {@link capExecText});
 * `--json` bypasses this function entirely and stays lossless.
 * @param {object} result - `POST /v1/exec` body.
 * @param {number} [maxChars] - rendered-text budget; defaults to 16000.
 * @returns {string} printable text.
 */
function formatExecText(result, maxChars = DEFAULT_EXEC_MAX_CHARS) {
  const ok = result.ok === true
  const exitCode = result.exitCode === null || result.exitCode === undefined
    ? 'null'
    : String(result.exitCode)
  const parts = [ok ? 'ok' : 'error', `exit=${exitCode}`, formatExecDuration(result.durationMs)]
  if (result.timedOut === true) parts.push('timed_out')
  if (result.aborted === true) parts.push('aborted')
  if (typeof result.remote === 'string' && result.remote !== '') parts.push(`[remote=${result.remote}]`)
  const lines = [parts.join(' '), '---']
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  if (stdout !== '') lines.push(stdout)
  if (result.stdoutTruncated === true) lines.push('[stdout truncated]')
  if (stderr !== '') lines.push(`[stderr]\n${stderr}`)
  if (result.stderrTruncated === true) lines.push('[stderr truncated]')
  return capExecText(lines.join('\n'), maxChars)
}

/**
 * Render the live-session listing as one table.
 *
 * A single header row names the columns once; repeating `session_id:` per entry
 * would spend four key names per conversation for no information. A conversation
 * with no readable measurement shows `0` in the context column rather than an
 * invented figure.
 * @param {readonly object[]} sessions - one summary per live conversation.
 * @returns {string} printable text.
 */
function formatSessionsText(sessions) {
  if (sessions.length === 0) return 'sessions: (none)'
  const lines = [`sessions: ${sessions.length}`, 'id | state | ctx | cwd']
  for (const session of sessions) {
    const ctx = formatContextValue(session) ?? '0'
    // A conversation rooted in a remote anchor shows where its work runs —
    // the remote target — in place of the local anchor path it maps from.
    // (`--json` still carries both fields untouched.)
    const place = typeof session.remote === 'string' && session.remote !== ''
      ? session.remote
      : (typeof session.cwd === 'string' && session.cwd !== '' ? session.cwd : '-')
    lines.push([
      String(session.session_id ?? 'unknown'),
      String(session.state ?? 'unknown'),
      ctx,
      place,
    ].join(' | '))
  }
  return lines.join('\n')
}

/**
 * Render the answer of one `task` query.
 *
 * The stage token follows the state: `unknown` for an id the worker forgot,
 * `queued` while it waits, `running` with the same progress fields a checkpoint
 * prints, and `done` / `error` with the body once it finished.
 * @param {string} taskId - task the query named.
 * @param {object} view - `GET /v1/tasks/:id` body.
 * @returns {string} printable text.
 */
function formatTaskQueryText(taskId, view) {
  const state = typeof view.state === 'string' ? view.state : 'unknown'
  if (state === 'finished') {
    const result = view.result
    if (result !== null && typeof result === 'object') return formatResultText(result, taskId)
    return `unknown task=${taskId}`
  }
  const progress = view.progress
  if (state === 'running' && progress !== null && typeof progress === 'object') {
    const elapsed = numberValue(progress.elapsed_sec)
    const parts = [`running task=${taskId}`]
    if (elapsed !== undefined) parts.push(`elapsed=${elapsed}s`)
    const phase = progressPhase(progress)
    if (phase !== undefined) parts.push(`phase=${phase}`)
    parts.push(...progressFields(progress))
    return [parts.join(' '), ...formatProgressTrail(progress)].join('\n')
  }
  if (state === 'running') return `running task=${taskId}`
  if (state === 'queued') return `queued task=${taskId}`
  return `unknown task=${taskId}`
}

/**
 * Render one question as the single line an answer can be built from.
 *
 * `[scope] Choose target scope: (1) Tool only | (2) Full plugin | custom` carries
 * the id the answer must echo, the prompt, and the selectable labels in one
 * line. `multi` marks a question that accepts several labels; `custom` marks one
 * that also takes free text, and is left out of a fixed-action approval card
 * where only the offered labels are answerable.
 * @param {unknown} question - one question from the request body.
 * @returns {string[]} one line, plus the indented `detail:` line when present.
 */
function formatQuestionItem(question) {
  if (question === null || typeof question !== 'object') return []
  const id = typeof question.id === 'string' ? question.id : '(missing id)'
  const prompt = typeof question.question === 'string' ? question.question : '(missing)'
  const options = Array.isArray(question.options) ? question.options : []
  const labels = []
  for (const option of options) {
    if (option === null || typeof option !== 'object') continue
    const label = typeof option.label === 'string' ? option.label : '(unlabeled)'
    labels.push(`(${labels.length + 1}) ${label}`)
  }
  const tail = [...labels]
  if (question.multiSelect === true) tail.push('multi')
  const intent = question.intent
  const fixedActions = intent !== null && typeof intent === 'object' && intent.kind === 'approval'
  if (labels.length > 0 && !fixedActions) tail.push('custom')
  const lines = [tail.length === 0
    ? `[${id}] ${compactLine(prompt, DETAIL_LINE_CHARS)}`
    : `[${id}] ${compactLine(prompt, DETAIL_LINE_CHARS)}: ${tail.join(' | ')}`]
  if (typeof question.detail === 'string' && question.detail.trim() !== '') {
    lines.push(`  detail: ${compactLine(question.detail, DETAIL_LINE_CHARS, `${CUT_MARKER}(use --json for full detail)`)}`)
  }
  return lines
}

/**
 * Print a finished result and return its exit code.
 * @param {object | undefined} result - finished result from the worker.
 * @param {{taskId: string, json: boolean, fallbackCwd?: string}} context - command context.
 * @returns {number} 0 for `done`, 1 for `error`.
 */
function emitResult(result, context) {
  if (result === undefined || result === null) {
    return reportUnreachable(
      `the worker reported task ${context.taskId} as finished but sent no result`,
      context,
    )
  }
  const status = typeof result.status === 'string' ? result.status : 'error'
  if (context.json) {
    console.log(JSON.stringify({
      ok: status === 'done',
      stage: status === 'done' ? 'done' : 'error',
      taskId: result.taskId ?? context.taskId,
      ...result,
    }))
  } else {
    console.log(formatResultText(result, context.taskId))
  }
  return status === 'done' ? EXIT_OK : EXIT_TASK_ERROR
}

/**
 * Copy one object without one nested field.
 *
 * Used by the `--json` documents that would otherwise carry the same block
 * twice: the approval and question payloads embed the running task's progress,
 * which is also a top-level field of the document.
 * @param {unknown} value - object to copy.
 * @param {string} key - field to drop.
 * @returns {unknown} the copy, or the value unchanged when it is not an object.
 */
function stripField(value, key) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const copy = { ...value }
  delete copy[key]
  return copy
}

/**
 * Print a checkpoint report and return its exit code.
 *
 * The task was not touched: this is the progress of the window just watched, so
 * the head line reuses the same fields a `running` task query prints, and the
 * `tools:` / `recent:` block follows only when the worker reported one. Nothing
 * here cancels anything; the orchestrator decides what happens next.
 * @param {object} outcome - the wait outcome carrying the progress.
 * @param {{taskId: string, checkpointSec: number, json: boolean}} context - command context.
 * @returns {number} always 3, the checkpoint exit code.
 */
function reportCheckpoint(outcome, context) {
  const { taskId, checkpointSec, json } = context
  const state = typeof outcome.state === 'string' ? outcome.state : 'unknown'
  const progress = outcome.progress ?? null
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      checkpoint: true,
      stage: 'checkpoint',
      taskId,
      checkpointSec,
      state,
      progress,
    }))
    return EXIT_CHECKPOINT
  }
  const parts = [`checkpoint task=${taskId}`]
  const reported = progress !== null && typeof progress === 'object'
  if (reported) {
    const elapsed = numberValue(progress.elapsed_sec)
    if (elapsed !== undefined) parts.push(`elapsed=${elapsed}s`)
    const phase = progressPhase(progress)
    if (phase !== undefined) parts.push(`phase=${phase}`)
    parts.push(...progressFields(progress))
  } else {
    parts.push(`state=${state}`)
  }
  const lines = [parts.join(' ')]
  if (reported) lines.push(...formatProgressTrail(progress))
  console.log(lines.join('\n'))
  return EXIT_CHECKPOINT
}

/**
 * Render the reason one approval is blocked on.
 *
 * The host's `reason` and its localized `displayReason` say the same thing in
 * two spellings; the compact report prints one of them, so the reader never pays
 * for the echo. `displayReason` is only a fallback for a request that carried no
 * plain reason at all.
 * @param {object} approval - pending approval payload.
 * @returns {string | undefined} the reason line body, or undefined when none.
 */
function approvalReason(approval) {
  const reason = compactLine(approval.reason, REASON_LINE_CHARS)
  if (reason !== '') return reason
  const display = compactLine(approval.displayReason, REASON_LINE_CHARS)
  return display === '' ? undefined : display
}

/**
 * Read the first non-empty string from one object under several spellings.
 * @param {object} source - object to read.
 * @param {readonly string[]} names - field names to try, in order.
 * @returns {string | undefined} the value, or undefined when none is usable.
 */
function firstStringField(source, names) {
  for (const name of names) {
    const value = source[name]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

/**
 * Render the arguments of one approval as the single line worth reading.
 *
 * A shell call's `command` and a file tool's `path` are the whole story; printing
 * the enclosing JSON object for them spends tokens on punctuation and escapes
 * `"` and `\n` a second time. Anything else falls back to compact JSON, and only
 * a cut line points at `--json`, where the untouched arguments still live.
 * @param {unknown} raw - `toolArguments` from the approval payload.
 * @returns {string | undefined} `cmd: ...`, `target: ...`, `args: ...`, or none.
 */
function formatToolArguments(raw) {
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '') return undefined
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return `args: ${compactLine(text, ARGUMENT_LINE_CHARS, `${CUT_MARKER}(use --json for full args)`)}`
    }
    return describeArguments(parsed)
  }
  if (raw === undefined || raw === null) return undefined
  return describeArguments(raw)
}

/**
 * Render one already-decoded arguments value as the compact argument line.
 * @param {unknown} value - decoded JSON value from `toolArguments`.
 * @returns {string} the line.
 */
function describeArguments(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const command = firstStringField(value, ['command', 'cmd'])
    if (command !== undefined) {
      return `cmd: ${compactLine(command, ARGUMENT_LINE_CHARS, `${CUT_MARKER}(use --json for full args)`)}`
    }
    const target = firstStringField(value, ['path', 'file_path'])
    if (target !== undefined) {
      return `target: ${compactLine(target, ARGUMENT_LINE_CHARS, `${CUT_MARKER}(use --json for full args)`)}`
    }
  }
  let text = ''
  try {
    text = JSON.stringify(value) ?? ''
  } catch {
    text = ''
  }
  return `args: ${compactLine(text, ARGUMENT_LINE_CHARS, `${CUT_MARKER}(use --json for full args)`)}`
}

/**
 * Print one pending approval and return its exit code.
 *
 * The request already carries the running task's progress, so this report needs
 * no extra query. The head names the decision target, one `reason:` line says
 * why the host is asking, the arguments line says what it wanted to do, and one
 * `prog:` line says what the turn was doing at that moment.
 * @param {object} approval - pending approval payload.
 * @param {{taskId: string, checkpointSec: number, json: boolean}} context - command context.
 * @returns {number} always 4, the approval exit code.
 */
function reportApproval(approval, context) {
  const { taskId, json } = context
  const approvalId = typeof approval.approvalId === 'string' ? approval.approvalId : ''
  const owningTask = typeof approval.taskId === 'string' && approval.taskId !== '' ? approval.taskId : taskId
  const progress = approval.progress ?? null
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      approvalRequired: true,
      stage: 'approval',
      taskId: owningTask,
      approvalId,
      approval: stripField(approval, 'progress'),
      progress,
    }))
    return EXIT_APPROVAL
  }
  const lines = [
    `approval id=${approvalId} task=${owningTask}`
      + ` tool=${typeof approval.toolName === 'string' && approval.toolName !== '' ? approval.toolName : 'unknown'}`,
  ]
  const reason = approvalReason(approval)
  if (reason !== undefined) lines.push(`reason: ${reason}`)
  const args = formatToolArguments(approval.toolArguments)
  if (args !== undefined) lines.push(args)
  if (progress !== null && typeof progress === 'object') {
    lines.push(formatProgressLine(progress), ...formatProgressTrail(progress))
  }
  console.log(lines.join('\n'))
  return EXIT_APPROVAL
}

/**
 * Print one pending question and return its exit code.
 *
 * The head names the request, the intent when the model declared one, and
 * `timed=true` only when the host's own foreground wait is limited (the absence
 * of `timed` already says it is not). Each question is one line; the running
 * turn's progress follows once, so the reader sees what the task was doing when
 * it stopped to ask.
 * @param {object} question - pending question payload.
 * @param {{taskId: string, checkpointSec: number, json: boolean}} context - command context.
 * @returns {number} always 5, the question exit code.
 */
function reportQuestion(question, context) {
  const { taskId, json } = context
  const questionId = typeof question.questionId === 'string' ? question.questionId : ''
  const owningTask = typeof question.taskId === 'string' && question.taskId !== '' ? question.taskId : taskId
  const progress = question.progress ?? null
  const questions = Array.isArray(question.questions) ? question.questions : []
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      questionRequired: true,
      stage: 'question',
      taskId: owningTask,
      questionId,
      timed: question.timed === true,
      question: stripField(question, 'progress'),
      questions,
      progress,
    }))
    return EXIT_QUESTION
  }
  const parts = [`question id=${questionId} task=${owningTask}`]
  if (typeof question.intent === 'string' && question.intent !== '') parts.push(`intent=${question.intent}`)
  if (question.timed === true) parts.push('timed=true')
  const lines = [parts.join(' ')]
  for (const item of questions) lines.push(...formatQuestionItem(item))
  if (progress !== null && typeof progress === 'object') {
    lines.push(formatProgressLine(progress), ...formatProgressTrail(progress))
  }
  console.log(lines.join('\n'))
  return EXIT_QUESTION
}

/**
 * Report that the worker cannot be talked to, or has no such task.
 * @param {string} message - what happened.
 * @param {{json: boolean, taskId?: string}} [context] - command context.
 * @returns {number} always 2.
 */
function reportUnreachable(message, context = { json: false }) {
  if (context.json) {
    console.log(JSON.stringify({
      ok: false,
      stage: 'unreachable',
      ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
      error: message,
    }))
  } else {
    console.error(message)
  }
  return EXIT_UNREACHABLE
}

/**
 * Print the outcome of one wait.
 * @param {object} outcome - value returned by {@link waitForTask}.
 * @param {{taskId: string, checkpointSec: number, json: boolean}} context - command context.
 * @returns {Promise<number>} the exit code that describes the outcome.
 */
async function reportWaitOutcome(outcome, context) {
  if (outcome.kind === 'finished') return emitResult(outcome.result, context)
  if (outcome.kind === 'approval') return reportApproval(outcome.approval, context)
  if (outcome.kind === 'question') return reportQuestion(outcome.question, context)
  if (outcome.kind === 'checkpoint') return reportCheckpoint(outcome, context)
  if (outcome.kind === 'unknown') {
    return reportUnreachable(
      `the worker has no task or result named ${JSON.stringify(context.taskId)};`
        + ' it may have restarted since the dispatch, or the id is wrong.',
      context,
    )
  }
  const detail = typeof outcome.error === 'string' && outcome.error !== '' ? ` (${outcome.error})` : ''
  return reportUnreachable(
    `the event stream for task ${context.taskId} closed before the task finished,`
      + ' failed, or asked for anything. The worker may have stopped; check `/inbox status`,'
      + ` then run \`dsh-inbox.mjs wait ${context.taskId}\` again.${detail}`,
    { ...context, taskId: context.taskId },
  )
}

/**
 * Read one answer batch out of JSON text.
 *
 * Accepts both shapes a caller is likely to have: the bare array of answer
 * items, and the `{"answers":[...]}` object. Each item is checked before
 * anything reaches the worker, so a typo is a usage error rather than a refusal
 * round trip.
 * @param {string} text - JSON text.
 * @param {string} source - flag name used in the failure message.
 * @returns {object[]} the answer items.
 */
function parseAnswersJson(text, source) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CliError(EXIT_UNREACHABLE, `${source} is not valid JSON`)
  }
  const batch = Array.isArray(parsed)
    ? parsed
    : (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.answers) ? parsed.answers : undefined)
  if (batch === undefined) {
    throw new CliError(EXIT_UNREACHABLE, `${source} must be a JSON array of answers or an object with an "answers" array`)
  }
  for (const [index, item] of batch.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new CliError(EXIT_UNREACHABLE, `${source} answers[${index}] must be an object`)
    }
    if (typeof item.id !== 'string' || item.id === '') {
      throw new CliError(EXIT_UNREACHABLE, `${source} answers[${index}].id must be a non-empty string`)
    }
    if (!Array.isArray(item.selected) || item.selected.some(label => typeof label !== 'string')) {
      throw new CliError(EXIT_UNREACHABLE, `${source} answers[${index}].selected must be an array of strings`)
    }
    if (item.custom !== undefined && typeof item.custom !== 'string') {
      throw new CliError(EXIT_UNREACHABLE, `${source} answers[${index}].custom must be a string when present`)
    }
  }
  return batch
}

/** @returns {string} the command-line grammar, shown by `--help`. */
function printUsage() {
  console.log([
    'Usage: node dsh-inbox.mjs <command> [options]',
    '',
    'Commands:',
    '  status                 Probe the worker and show its running / queued tasks',
    '  sessions               List the live conversations the worker can see',
    '  session <session-id>   Show one conversation\'s live state and context level',
    '  task <task-id>         Query the state (and result) of a dispatched task',
    '  wait <task-id>         Wait for the result; at the checkpoint, report progress instead',
    '  cancel <task-id>       Ask the worker to abandon a queued or running task',
    '  approve <approval-id>  Allow the permission a blocked task is waiting on',
    '  reject <approval-id>   Deny it; the task continues without that operation',
    '  answer <question-id>   Answer a user question or plan review a blocked task is waiting on',
    '  dispatch               Submit a task and wait for its result',
    '  remotes                List the remote machines and anchors the worker can reach',
    '  exec                   Run one command directly, without a model turn',
    '  read <path>            Read a line-paginated file directly via ctx.fs (no shell)',
    '  edit <path>            Apply exact-match JSON edits via ctx.fs and return a diff',
    '  write <path>           Create or overwrite a UTF-8 file directly via ctx.fs',
    '',
    'Discovery options (every command):',
    '  --endpoint <path>      Discovery file written by the worker',
    '                         (default: $DSH_INBOX_ENDPOINT, else <dir>/server.json)',
    '  --dir <path>           Inbox directory holding server.json',
    '                         (default: $DSH_INBOX_DIR, $DSH_HOME/inbox, ~/.dsh/inbox)',
    '  --json                 Emit one machine-readable JSON document on stdout',
    '  --archive              Accepted as a no-op; the HTTP protocol writes no inbox files',
    '  --probe-ms <ms>        Accepted as a no-op; the HTTP server answers immediately',
    '',
    'Task query options:',
    '  --limit <n>            Progress samples to report while the task runs (default: 5, max: 20)',
    '  --window-sec <sec>     Only sample the last <sec> seconds of the turn (0 = no window)',
    '',
    'Wait options:',
    '  --checkpoint <sec>     Seconds to block before reporting progress (default: 300)',
    '                         Expiry never interrupts the task; it reports progress and exits 3.',
    '  --wait-sec <sec>       Alias of --checkpoint',
    '',
    'Dispatch options:',
    '  --cwd <abs-path>       Absolute working directory for the worker (required, unless --remote)',
    '  --remote <spec>        Remote machine and path, e.g. build-box:/srv/app or wsl:Ubuntu:/home/app',
    '  --mode <mode>          read-only (default), edit, or full-access',
    '  --session <id>         Continue an existing DSH conversation; omit for a new one',
    '  --compact              Compact that conversation before the task starts',
    '                         (requires --session; fails when no compaction backend is mounted)',
    '  --task-id <id>         Explicit task id (default: auto-generated)',
    '  --body <text>          Task instructions (or pass --body-file / pipe via stdin)',
    '  --body-file <path>     Read task instructions from a UTF-8 file',
    '  --no-probe             Accepted as a no-op; every request is a liveness probe',
    '  --no-wait              Submit the task and exit immediately without waiting',
    '  --checkpoint <sec>     Seconds to block before reporting progress (default: 300)',
    '  --wait-sec <sec>       Alias of --checkpoint',
    '',
    'Exec options:',
    '  --cwd <abs-path>       Absolute working directory (required, unless --remote)',
    '  --remote <spec>        Remote machine and path, e.g. build-box:/srv/app or wsl:Ubuntu:/home/app',
    '  --mode <mode>          read-only (default), edit, or full-access',
    '  --timeout <sec>        Command timeout in seconds (default: 30)',
    '  --command-file <path>  Read the command/script from a UTF-8 file',
    '  --max-chars <n>        Cap rendered stdout/stderr in text mode (default: 16000)',
    '                         The command comes from stdin or --command-file, never inline',
    '',
    'File options (read / edit / write):',
    '  --cwd <abs-path>       Absolute working directory (required, unless --remote)',
    '  --remote <spec>        Remote machine and path, e.g. build-box:/srv/app or wsl:Ubuntu:/home/app',
    '  --start <n>            read: 1-based start line (default: 1)',
    '  --end <n>              read: 1-based inclusive end line (default: start + 199)',
    '  --max-chars <n>        read: character budget (default: 16000)',
    '  --mode <mode>          edit / write: edit (default, workspace-write) or full-access',
    '  --file <path>          edit / write: read JSON edits or file content from a local file',
    '                         (alternative to piping via stdin)',
    '  --expected-version <v> edit / write: optimistic-concurrency version guard',
    '  --create-only          write: fail with 409 if the target file already exists',
    '',
    'Cancel options:',
    '  --reason <text>        Why the task is abandoned, recorded in its result',
    '',
    'Approve / reject options:',
    '  --reason <text>        Why this decision was made (recorded on the decision)',
    '  --wait                 After the decision is accepted, keep waiting for the task result',
    '  --checkpoint <sec>     Checkpoint for that follow-up wait (default: 300)',
    '  --wait-sec <sec>       Alias of --checkpoint',
    '  --timeout <sec>        Accepted as a no-op; the decision is applied synchronously',
    '',
    'Answer options:',
    '  --answers-json <json>  Complete batch: a JSON array of {id, selected, custom?}',
    '                         or an object {"answers":[...]}',
    '  --answers-file <path>  Read that batch from a file',
    '  --select <label>       Single-question convenience; repeat once per selected label',
    '  --custom <text>        Single-question free-text answer (with or without --select)',
    '  --skip                 Single-question skip: selected [], no custom',
    '  --cancel               Withdraw the question instead of answering it',
    '  --reason <text>        Why the question is withdrawn (with --cancel)',
    '  --wait                 After the answer is accepted, keep waiting for the task result',
    '  --checkpoint <sec>     Checkpoint for that follow-up wait (default: 300)',
    '  --wait-sec <sec>       Alias of --checkpoint',
    '  --timeout <sec>        Accepted as a no-op; the answer is applied synchronously',
  ].join('\n'))
}

/**
 * Probe the worker's observable state.
 * @param {string[]} argv - arguments after the `status` subcommand.
 * @returns {Promise<number>} exit code: 0 reachable, 2 unreachable.
 */
async function cmdStatus(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { ...COMMON_OPTIONS },
    allowPositionals: false,
  })
  const client = await connect(values)
  const response = await client.get('/v1/status')
  if (!response.ok) {
    return reportUnreachable(
      `the worker refused GET /v1/status: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json },
    )
  }
  const payload = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  if (values.json) {
    // `endpointFile` and the client's own `endpoint` name the same path; the
    // document keeps one of them so a parser is not handed two copies.
    console.log(JSON.stringify({
      ok: true,
      endpoint: client.endpoint.path,
      ...stripField(payload, 'endpointFile'),
    }))
  } else {
    console.log(formatStatusText(payload))
  }
  return EXIT_OK
}

/**
 * List the live conversations the worker can see.
 * @param {string[]} argv - arguments after the `sessions` subcommand.
 * @returns {Promise<number>} exit code: 0 listed, 2 unreachable.
 */
async function cmdSessions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { ...COMMON_OPTIONS },
    allowPositionals: false,
  })
  const client = await connect(values)
  const response = await client.get('/v1/sessions')
  if (!response.ok) {
    return reportUnreachable(
      `the worker refused GET /v1/sessions: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json },
    )
  }
  const payload = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  const sessions = Array.isArray(payload.sessions) ? payload.sessions : []
  if (values.json) {
    console.log(JSON.stringify({ ok: true, sessions }))
  } else {
    console.log(formatSessionsText(sessions))
  }
  return EXIT_OK
}

/**
 * Probe one conversation's live state and context level.
 *
 * The question is read-only and answered from the session's own log, so it is
 * safe to ask about a conversation nobody is using: the worker does not wake a
 * cold session to measure it.
 * @param {string[]} argv - arguments after the `session` subcommand.
 * @returns {Promise<number>} exit code: 0 answered, 2 unreachable.
 */
async function cmdSession(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { ...COMMON_OPTIONS },
    allowPositionals: true,
  })
  const target = positionals[0]?.trim() ?? ''
  if (target === '') {
    throw new CliError(EXIT_UNREACHABLE, 'session command requires a <session-id>')
  }
  const client = await connect(values)
  const response = await client.get(`/v1/sessions/${encodeURIComponent(target)}`)
  if (!response.ok) {
    return reportUnreachable(
      `the worker refused GET /v1/sessions/${target}: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json },
    )
  }
  const view = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  if (values.json) {
    console.log(JSON.stringify({ ok: true, ...view }))
  } else {
    console.log(formatSessionText(view, target))
  }
  return EXIT_OK
}

/**
 * List the remote machines and anchors the worker can reach.
 *
 * A composition with no remote-development service is a normal answer
 * (`remotes: unavailable`), not a failure: the command exits 0 either way,
 * because the question it asks — "what remotes are there?" — was answered.
 * @param {string[]} argv - arguments after the `remotes` subcommand.
 * @returns {Promise<number>} exit code: 0 listed, 2 unreachable.
 */
async function cmdRemotes(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { ...COMMON_OPTIONS },
    allowPositionals: false,
  })
  const client = await connect(values)
  const response = await client.get('/v1/remotes')
  if (!response.ok) {
    return reportUnreachable(
      `the worker refused GET /v1/remotes: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json },
    )
  }
  const payload = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  if (values.json) {
    console.log(JSON.stringify({ ok: true, ...payload }))
  } else {
    console.log(formatRemotesText(payload))
  }
  return EXIT_OK
}

/**
 * Query the state (and result) of one task.
 * @param {string[]} argv - arguments after the `task` subcommand.
 * @returns {Promise<number>} exit code: 0 answered, 2 unreachable.
 */
async function cmdTask(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      limit: { type: 'string' },
      'window-sec': { type: 'string' },
    },
    allowPositionals: true,
  })
  const target = positionals[0]?.trim() ?? ''
  if (!isTaskId(target)) {
    throw new CliError(EXIT_UNREACHABLE, `task command requires a valid <task-id>, got ${JSON.stringify(target)}`)
  }
  const params = new URLSearchParams()
  // Omitted rather than defaulted: the worker owns the defaults, and a client
  // that restated them would drift from the one place they are decided.
  if (values.limit !== undefined) params.set('limit', String(parsePositiveInt(values.limit, '--limit')))
  if (values['window-sec'] !== undefined) {
    params.set('window_sec', String(parseNonNegativeInt(values['window-sec'], '--window-sec')))
  }
  const query = params.size > 0 ? `?${params.toString()}` : ''
  const client = await connect(values)
  const response = await client.get(`/v1/tasks/${encodeURIComponent(target)}${query}`)
  if (!response.ok) {
    return reportUnreachable(
      `the worker refused GET /v1/tasks/${target}: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json },
    )
  }
  const view = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  if (values.json) {
    console.log(JSON.stringify({ ok: true, taskId: target, ...view }))
  } else {
    console.log(formatTaskQueryText(target, view))
  }
  return EXIT_OK
}

/**
 * Submit one task and, unless asked not to, wait for its outcome.
 * @param {string[]} argv - arguments after the `dispatch` subcommand.
 * @returns {Promise<number>} the exit code of the submission or of its wait.
 */
async function cmdDispatch(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      cwd: { type: 'string' },
      remote: { type: 'string' },
      mode: { type: 'string', default: 'read-only' },
      session: { type: 'string', default: '' },
      compact: { type: 'boolean', default: false },
      checkpoint: { type: 'string' },
      'wait-sec': { type: 'string' },
      'task-id': { type: 'string' },
      body: { type: 'string' },
      'body-file': { type: 'string' },
      'no-probe': { type: 'boolean', default: false },
      'no-wait': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })

  const cwd = values.cwd?.trim() ?? ''
  const remoteSpec = values.remote?.trim() ?? ''
  if ((cwd !== '') === (remoteSpec !== '')) {
    throw new CliError(
      EXIT_UNREACHABLE,
      'dispatch requires exactly one of --cwd <abs-path> or --remote <machine>:<remote-path>',
    )
  }
  const remote = remoteSpec === '' ? undefined : parseRemoteSpec(remoteSpec)
  if (remote === undefined && !isAbsolute(cwd)) {
    throw new CliError(EXIT_UNREACHABLE, `--cwd must be an absolute path, got ${JSON.stringify(cwd)}`)
  }
  const mode = values.mode.trim()
  if (!TASK_MODES.has(mode)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `--mode must be one of "read-only", "edit", or "full-access", got ${JSON.stringify(mode)}`,
    )
  }
  const sessionId = values.session.trim()
  if (/\s/u.test(sessionId)) {
    throw new CliError(EXIT_UNREACHABLE, '--session must not contain whitespace')
  }
  // A new conversation has no history to compact, so asking for one without
  // naming the conversation is a usage error rather than a task that fails
  // later: nothing is sent, and the fix is on the command line.
  if (values.compact && sessionId === '') {
    throw new CliError(
      EXIT_UNREACHABLE,
      '--compact requires --session <session-id>: a new conversation has no history to compact',
    )
  }
  const checkpointSec = parseCheckpointSec(values)
  const requestedId = values['task-id']?.trim()
  if (requestedId !== undefined && requestedId !== '' && !isTaskId(requestedId)) {
    throw new CliError(EXIT_UNREACHABLE, `--task-id is not a valid task id: ${JSON.stringify(requestedId)}`)
  }

  let body = ''
  if (values.body !== undefined) body = values.body
  else if (values['body-file'] !== undefined) body = stripLeadingBom(await readFile(values['body-file'], 'utf8'))
  else body = await readStdin()
  body = body.trim()
  if (body === '') {
    throw new CliError(
      EXIT_UNREACHABLE,
      'task body is empty; pass --body, --body-file, or pipe instructions via stdin',
    )
  }

  const client = await connect(values)
  const submitted = await client.post('/v1/tasks', {
    ...(requestedId === undefined || requestedId === '' ? {} : { id: requestedId }),
    ...(remote === undefined ? { cwd } : { remote }),
    mode,
    body,
    ...(sessionId === '' ? {} : { session_id: sessionId }),
    ...(values.compact ? { compact: true } : {}),
  })
  if (submitted.status !== 202 && submitted.status !== 200) {
    return reportUnreachable(
      `the worker refused the task: ${failureMessage(submitted, `HTTP ${submitted.status}`)}`,
      { json: values.json },
    )
  }
  const accepted = submitted.payload !== null && typeof submitted.payload === 'object' ? submitted.payload : {}
  const taskId = typeof accepted.taskId === 'string' && accepted.taskId !== ''
    ? accepted.taskId
    : requestedId
  if (taskId === undefined || taskId === '') {
    return reportUnreachable('the worker accepted the task but did not return a taskId', { json: values.json })
  }
  const state = typeof accepted.state === 'string' ? accepted.state : 'queued'

  if (values['no-wait']) {
    if (values.json) {
      console.log(JSON.stringify({
        ok: true,
        dispatched: true,
        taskId,
        state,
        endpoint: client.endpoint.path,
      }))
    } else {
      // `queued` is the caller's point of view: a task acknowledged without a
      // wait is work the worker owns now, whatever lane it landed in.
      console.log(sessionId === '' ? `queued task=${taskId}` : `queued task=${taskId} sid=${sessionId}`)
    }
    return EXIT_OK
  }

  const outcome = await waitForTask(client, taskId, checkpointSec)
  return await reportWaitOutcome(outcome, { taskId, checkpointSec, json: values.json })
}

/**
 * Run one command directly through the worker, with no model turn.
 *
 * The command is never taken from the argument list: an inline command is
 * flattened by every shell that carries it (quotes, pipes, and newlines
 * arrive mangled), so the script arrives whole or not at all — from stdin
 * (a heredoc, a PowerShell here-string) or from `--command-file`. The exit
 * code mirrors the command: `0` when it succeeded, `1` when it ran and
 * failed, `2` when the call itself could not be made — wrong flag
 * combinations, no command supplied, an unreachable worker, or a refused
 * exec (no shell service, an unresolvable remote, an operational failure
 * the worker reports as `502 exec_failed`).
 * @param {string[]} argv - arguments after the `exec` subcommand.
 * @returns {Promise<number>} the exit code described above.
 */
async function cmdExec(argv) {
  // `--command` stays recognisable only to be refused by name: `parseArgs`
  // would otherwise report it as an unknown option, which tells the caller
  // nothing about where the command should have come from instead.
  if (argv.some(argument => argument === '--command' || argument.startsWith('--command='))) {
    throw new CliError(
      EXIT_UNREACHABLE,
      'exec does not take an inline --command; pass the command via stdin or --command-file <path>',
    )
  }
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      cwd: { type: 'string' },
      remote: { type: 'string' },
      mode: { type: 'string', default: 'read-only' },
      timeout: { type: 'string' },
      'command-file': { type: 'string' },
      'max-chars': { type: 'string' },
    },
    allowPositionals: true,
  })
  if (positionals.length > 0) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `exec does not take positional command arguments (${positionals.join(' ')});`
        + ' pass the command via stdin or --command-file <path>',
    )
  }

  const cwd = values.cwd?.trim() ?? ''
  const remoteSpec = values.remote?.trim() ?? ''
  if ((cwd !== '') === (remoteSpec !== '')) {
    throw new CliError(
      EXIT_UNREACHABLE,
      'exec requires exactly one of --cwd <abs-path> or --remote <machine>:<remote-path>',
    )
  }
  const remote = remoteSpec === '' ? undefined : parseRemoteSpec(remoteSpec)
  if (remote === undefined && !isAbsolute(cwd)) {
    throw new CliError(EXIT_UNREACHABLE, `--cwd must be an absolute path, got ${JSON.stringify(cwd)}`)
  }
  const mode = values.mode.trim()
  if (!TASK_MODES.has(mode)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `--mode must be one of "read-only", "edit", or "full-access", got ${JSON.stringify(mode)}`,
    )
  }
  const timeoutMs = values.timeout === undefined
    ? undefined
    : Math.round(parsePositiveNumber(values.timeout, '--timeout') * 1000)
  const maxChars = values['max-chars'] === undefined
    ? DEFAULT_EXEC_MAX_CHARS
    : parsePositiveInt(values['max-chars'], '--max-chars')

  let command
  if (values['command-file'] !== undefined) {
    try {
      command = stripLeadingBom(await readFile(values['command-file'], 'utf8'))
    } catch (error) {
      throw new CliError(
        EXIT_UNREACHABLE,
        `cannot read --command-file ${JSON.stringify(values['command-file'])}: ${describe(error)}`,
      )
    }
  } else if (!process.stdin.isTTY) {
    command = await readStdin()
  } else {
    command = ''
  }
  if (command.trim() === '') {
    throw new CliError(
      EXIT_UNREACHABLE,
      'exec requires a command; pass it via stdin (for example a heredoc)'
        + ' or --command-file <path>',
    )
  }

  const client = await connect(values)
  const response = await client.post('/v1/exec', {
    command,
    mode,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(remote === undefined ? { cwd } : { remote }),
  })
  if (response.status !== 200 || response.payload === null || typeof response.payload !== 'object') {
    return reportUnreachable(
      `the worker refused the exec: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json },
    )
  }
  const result = response.payload
  if (values.json) {
    console.log(JSON.stringify(result))
  } else {
    console.log(formatExecText(result, maxChars))
  }
  return result.ok === true ? EXIT_OK : EXIT_TASK_ERROR
}

/**
 * Parse the shared `--cwd` / `--remote` target flags for file commands.
 * @param {string} commandName - subcommand name for error text.
 * @param {{cwd?: string, remote?: string}} values - parsed CLI options.
 * @returns {{cwd?: string, remote?: {machine: string, path: string}}}
 */
function parseFsTargetFlags(commandName, values) {
  const cwd = values.cwd?.trim() ?? ''
  const remoteSpec = values.remote?.trim() ?? ''
  if ((cwd !== '') === (remoteSpec !== '')) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `${commandName} requires exactly one of --cwd <abs-path> or --remote <machine>:<remote-path>`,
    )
  }
  const remote = remoteSpec === '' ? undefined : parseRemoteSpec(remoteSpec)
  if (remote === undefined && !isAbsolute(cwd)) {
    throw new CliError(EXIT_UNREACHABLE, `--cwd must be an absolute path, got ${JSON.stringify(cwd)}`)
  }
  return remote === undefined ? { cwd } : { remote }
}

/**
 * Format one `POST /v1/fs/read` result as compact line-numbered text.
 * @param {Record<string, unknown>} result - parsed server payload.
 * @returns {string} compact text output.
 */
function formatFsReadText(result) {
  const displayPath = typeof result.path === 'string' ? result.path : '<unknown>'
  const totalLines = typeof result.totalLines === 'number' ? result.totalLines : 0
  const startLine = typeof result.startLine === 'number' ? result.startLine : 0
  const endLine = typeof result.endLine === 'number' ? result.endLine : 0
  const truncated = result.truncated === true
  const version = typeof result.version === 'string' && result.version !== '' ? result.version : undefined
  const remote = typeof result.remote === 'string' && result.remote !== '' ? result.remote : undefined
  const header = [
    'ok',
    displayPath,
    totalLines === 0 ? 'empty' : `L${startLine}-${endLine}/${totalLines}`,
    ...(truncated ? ['truncated'] : []),
    ...(version === undefined ? [] : [`v=${version}`]),
    ...(remote === undefined ? [] : [`[remote=${remote}]`]),
  ].join(' ')
  const content = typeof result.content === 'string' ? result.content : ''
  if (totalLines === 0 || content === '') return header
  const lines = content.split('\n')
  const width = String(endLine).length
  const numbered = lines.map((line, index) => `${String(startLine + index).padStart(width, ' ')}| ${line}`)
  return `${header}\n${numbered.join('\n')}`
}

/**
 * Format one `POST /v1/fs/edit` result as compact header + unified diff.
 * @param {Record<string, unknown>} result - parsed server payload.
 * @returns {string} compact text output.
 */
function formatFsEditText(result) {
  const displayPath = typeof result.path === 'string' ? result.path : '<unknown>'
  const editsApplied = typeof result.editsApplied === 'number' ? result.editsApplied : 1
  const version = typeof result.version === 'string' && result.version !== '' ? result.version : undefined
  const remote = typeof result.remote === 'string' && result.remote !== '' ? result.remote : undefined
  const header = [
    'ok',
    displayPath,
    `edits=${editsApplied}`,
    ...(version === undefined ? [] : [`v=${version}`]),
    ...(remote === undefined ? [] : [`[remote=${remote}]`]),
  ].join(' ')
  const diff = typeof result.diff === 'string' ? result.diff : ''
  return diff === '' ? header : `${header}\n${diff}`
}

/**
 * Format one `POST /v1/fs/write` result as a single compact summary line.
 * @param {Record<string, unknown>} result - parsed server payload.
 * @returns {string} compact text output.
 */
function formatFsWriteText(result) {
  const op = typeof result.operation === 'string' ? result.operation : 'write'
  const displayPath = typeof result.path === 'string' ? result.path : '<unknown>'
  const bytes = typeof result.bytes === 'number' ? result.bytes : 0
  const lines = typeof result.lines === 'number' ? result.lines : 0
  const version = typeof result.version === 'string' && result.version !== '' ? result.version : undefined
  const remote = typeof result.remote === 'string' && result.remote !== '' ? result.remote : undefined
  return [
    'ok',
    op,
    displayPath,
    `${bytes}B`,
    `${lines}L`,
    ...(version === undefined ? [] : [`v=${version}`]),
    ...(remote === undefined ? [] : [`[remote=${remote}]`]),
  ].join(' ')
}

/**
 * Report one refused `/v1/fs/*` response.
 * @param {string} action - `read`, `edit`, or `write`.
 * @param {{status: number, payload: unknown}} response - HTTP response.
 * @param {{json: boolean}} options - output mode.
 * @returns {number} exit code (`1` for domain/file refusals, `2` for transport/service unavailable).
 */
function reportFsFailure(action, response, options) {
  const payload = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  const code = typeof payload.code === 'string' ? payload.code : undefined
  const message = failureMessage(response, `HTTP ${response.status}`)
  const exitCode = response.status === 503 || response.status === 502 ? EXIT_UNREACHABLE : EXIT_TASK_ERROR
  if (options.json) {
    console.log(JSON.stringify({
      ok: false,
      stage: exitCode === EXIT_UNREACHABLE ? 'unreachable' : 'error',
      action,
      ...(code === undefined ? {} : { code }),
      error: message,
    }))
  } else {
    console.error(`error: ${code === undefined ? '' : `[${code}] `}${message}`)
  }
  return exitCode
}

/**
 * Read a line-paginated slice of a local or remote file directly via `ctx.fs`.
 * @param {string[]} argv - arguments after `read`.
 * @returns {Promise<number>} exit code: 0 read, 1 file refusal, 2 unreachable.
 */
async function cmdRead(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      cwd: { type: 'string' },
      remote: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      'max-chars': { type: 'string' },
    },
    allowPositionals: true,
  })
  const filePath = positionals[0]?.trim() ?? ''
  if (filePath === '' || positionals.length > 1) {
    throw new CliError(EXIT_UNREACHABLE, 'read requires exactly one <path> positional argument')
  }
  const target = parseFsTargetFlags('read', values)
  const startLine = values.start === undefined ? undefined : parsePositiveInt(values.start, '--start')
  const endLine = values.end === undefined ? undefined : parsePositiveInt(values.end, '--end')
  const maxChars = values['max-chars'] === undefined ? undefined : parsePositiveInt(values['max-chars'], '--max-chars')

  const client = await connect(values)
  const response = await client.post('/v1/fs/read', {
    ...target,
    path: filePath,
    ...(startLine === undefined ? {} : { startLine }),
    ...(endLine === undefined ? {} : { endLine }),
    ...(maxChars === undefined ? {} : { maxChars }),
  })
  if (response.status !== 200 || response.payload === null || typeof response.payload !== 'object') {
    return reportFsFailure('read', response, { json: values.json })
  }
  if (values.json) {
    console.log(JSON.stringify(response.payload))
  } else {
    console.log(formatFsReadText(response.payload))
  }
  return EXIT_OK
}

/**
 * Apply one or more exact-match JSON edits directly via `ctx.fs`.
 * @param {string[]} argv - arguments after `edit`.
 * @returns {Promise<number>} exit code: 0 edited, 1 edit/file refusal, 2 unreachable.
 */
async function cmdEdit(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      cwd: { type: 'string' },
      remote: { type: 'string' },
      mode: { type: 'string', default: 'edit' },
      file: { type: 'string' },
      'expected-version': { type: 'string' },
    },
    allowPositionals: true,
  })
  const filePath = positionals[0]?.trim() ?? ''
  if (filePath === '' || positionals.length > 1) {
    throw new CliError(EXIT_UNREACHABLE, 'edit requires exactly one <path> positional argument')
  }
  const target = parseFsTargetFlags('edit', values)
  const mode = values.mode.trim()
  if (!TASK_MODES.has(mode)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `--mode must be one of "read-only", "edit", or "full-access", got ${JSON.stringify(mode)}`,
    )
  }
  let rawJson
  if (values.file !== undefined) {
    try {
      rawJson = stripLeadingBom(await readFile(values.file, 'utf8'))
    } catch (error) {
      throw new CliError(
        EXIT_UNREACHABLE,
        `cannot read --file ${JSON.stringify(values.file)}: ${describe(error)}`,
      )
    }
  } else if (!process.stdin.isTTY) {
    rawJson = await readStdin()
  } else {
    rawJson = ''
  }
  if (rawJson.trim() === '') {
    throw new CliError(
      EXIT_UNREACHABLE,
      'edit requires a JSON payload via stdin or --file <path>:'
        + ' {"edits":[{"target":"...","replacement":"..."}]} or {"target":"...","replacement":"..."}',
    )
  }
  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch (error) {
    throw new CliError(EXIT_UNREACHABLE, `edit payload is not valid JSON: ${describe(error)}`)
  }
  let edits
  if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.edits)) {
    edits = parsed.edits
  } else if (parsed !== null && typeof parsed === 'object' && typeof parsed.target === 'string') {
    edits = [parsed]
  } else {
    throw new CliError(
      EXIT_UNREACHABLE,
      'edit JSON must be {"edits":[{"target":"...","replacement":"..."}]} or {"target":"...","replacement":"..."}',
    )
  }

  const expectedVersion = values['expected-version']?.trim()
  const client = await connect(values)
  const response = await client.post('/v1/fs/edit', {
    ...target,
    path: filePath,
    mode,
    edits,
    ...(expectedVersion === undefined || expectedVersion === '' ? {} : { expectedVersion }),
  })
  if (response.status !== 200 || response.payload === null || typeof response.payload !== 'object') {
    return reportFsFailure('edit', response, { json: values.json })
  }
  if (values.json) {
    console.log(JSON.stringify(response.payload))
  } else {
    console.log(formatFsEditText(response.payload))
  }
  return EXIT_OK
}

/**
 * Create or overwrite a UTF-8 text file directly via `ctx.fs`.
 * @param {string[]} argv - arguments after `write`.
 * @returns {Promise<number>} exit code: 0 written, 1 file refusal, 2 unreachable.
 */
async function cmdWrite(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      cwd: { type: 'string' },
      remote: { type: 'string' },
      mode: { type: 'string', default: 'edit' },
      file: { type: 'string' },
      'create-only': { type: 'boolean', default: false },
      'expected-version': { type: 'string' },
    },
    allowPositionals: true,
  })
  const filePath = positionals[0]?.trim() ?? ''
  if (filePath === '' || positionals.length > 1) {
    throw new CliError(EXIT_UNREACHABLE, 'write requires exactly one <path> positional argument')
  }
  const target = parseFsTargetFlags('write', values)
  const mode = values.mode.trim()
  if (!TASK_MODES.has(mode)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      `--mode must be one of "read-only", "edit", or "full-access", got ${JSON.stringify(mode)}`,
    )
  }
  let content
  if (values.file !== undefined) {
    try {
      content = await readFile(values.file, 'utf8')
    } catch (error) {
      throw new CliError(
        EXIT_UNREACHABLE,
        `cannot read --file ${JSON.stringify(values.file)}: ${describe(error)}`,
      )
    }
  } else if (!process.stdin.isTTY) {
    content = await readStdin()
  } else {
    throw new CliError(
      EXIT_UNREACHABLE,
      'write requires file content via stdin or --file <path>',
    )
  }

  const expectedVersion = values['expected-version']?.trim()
  const client = await connect(values)
  const response = await client.post('/v1/fs/write', {
    ...target,
    path: filePath,
    mode,
    content,
    ...(values['create-only'] ? { createOnly: true } : {}),
    ...(expectedVersion === undefined || expectedVersion === '' ? {} : { expectedVersion }),
  })
  if (response.status !== 200 || response.payload === null || typeof response.payload !== 'object') {
    return reportFsFailure('write', response, { json: values.json })
  }
  if (values.json) {
    console.log(JSON.stringify(response.payload))
  } else {
    console.log(formatFsWriteText(response.payload))
  }
  return EXIT_OK
}

/**
 * Wait for an already-submitted task without submitting anything again.
 *
 * The counterpart to `dispatch --no-wait`: the task exists in the worker, and
 * this only blocks for its outcome. A checkpoint expiry reports the last
 * window's progress and leaves the task running.
 * @param {string[]} argv - arguments after the `wait` subcommand.
 * @returns {Promise<number>} the exit code that describes the outcome.
 */
async function cmdWait(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      checkpoint: { type: 'string' },
      'wait-sec': { type: 'string' },
    },
    allowPositionals: true,
  })
  const target = positionals[0]?.trim() ?? ''
  if (!isTaskId(target)) {
    throw new CliError(EXIT_UNREACHABLE, `wait command requires a valid <task-id>, got ${JSON.stringify(target)}`)
  }
  const checkpointSec = parseCheckpointSec(values)
  const client = await connect(values)
  const outcome = await waitForTask(client, target, checkpointSec)
  return await reportWaitOutcome(outcome, { taskId: target, checkpointSec, json: values.json })
}

/**
 * Ask the worker to abandon one task.
 *
 * The worker decides whether the target was still queued, already running,
 * finished, or never seen; this prints that branch and exits 0 only when the
 * request was acted on.
 * @param {string[]} argv - arguments after the `cancel` subcommand.
 * @returns {Promise<number>} exit code: 0 acknowledged, 1 refused, 2 unreachable.
 */
async function cmdCancel(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      reason: { type: 'string' },
      timeout: { type: 'string', default: undefined },
    },
    allowPositionals: true,
  })
  const target = positionals[0]?.trim() ?? ''
  if (!isTaskId(target)) {
    throw new CliError(EXIT_UNREACHABLE, `cancel command requires a valid <task-id>, got ${JSON.stringify(target)}`)
  }
  const client = await connect(values)
  const response = await client.post(
    `/v1/tasks/${encodeURIComponent(target)}/cancel`,
    values.reason === undefined ? {} : { reason: values.reason },
  )
  if (response.status !== 200) {
    return reportUnreachable(
      `the worker refused the cancel: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json, taskId: target },
    )
  }
  const payload = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  const ok = payload.ok === true
  const rawOutcome = typeof payload.outcome === 'string' ? payload.outcome : ''
  const outcome = CANCEL_OUTCOMES.has(rawOutcome) ? rawOutcome : 'unknown'
  const error = typeof payload.error === 'string' && payload.error !== '' ? payload.error : undefined
  if (values.json) {
    console.log(JSON.stringify({
      ok,
      taskId: target,
      outcome,
      ...(error === undefined ? {} : { error }),
    }))
  } else {
    console.log(`cancel task=${target} outcome=${outcome}`)
    if (!ok) console.error(`error: ${error ?? 'cancel request failed'}`)
  }
  return ok ? EXIT_OK : EXIT_TASK_ERROR
}

/**
 * Answer one pending approval and optionally keep waiting for the task.
 *
 * `--wait` is what makes the whole channel useful: `approve <id> --wait` grants
 * the permission and goes straight back to waiting for the task's result, so the
 * orchestrator never has to issue a second `wait` and never misses a second
 * approval that arrives in between (it exits 4 again).
 * @param {string[]} argv - arguments after the `approve` or `reject` subcommand.
 * @param {'allow' | 'reject'} decision - what the command decided.
 * @returns {Promise<number>} the exit code of the decision or of its follow-up wait.
 */
async function cmdApproval(argv, decision) {
  const command = decision === 'allow' ? 'approve' : 'reject'
  const wireDecision = decision === 'allow' ? 'allowed-once' : 'rejected'
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      reason: { type: 'string' },
      timeout: { type: 'string', default: undefined },
      wait: { type: 'boolean', default: false },
      checkpoint: { type: 'string' },
      'wait-sec': { type: 'string' },
    },
    allowPositionals: true,
  })
  const approvalId = positionals[0]?.trim() ?? ''
  if (approvalId === '') {
    throw new CliError(EXIT_UNREACHABLE, `${command} command requires an <approval-id>`)
  }
  const checkpointSec = parseCheckpointSec(values)
  const client = await connect(values)
  const response = await client.post(`/v1/approvals/${encodeURIComponent(approvalId)}`, {
    decision: wireDecision,
    ...(values.reason === undefined ? {} : { reason: values.reason }),
  })
  const payload = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  if (response.status !== 200) {
    const message = `${command} refused: ${failureMessage(response, `HTTP ${response.status}`)}`
    if (values.json) {
      console.log(JSON.stringify({
        ok: false,
        stage: 'error',
        approvalId,
        decision: wireDecision,
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
        error: message,
      }))
    } else {
      console.error(message)
    }
    return EXIT_TASK_ERROR
  }
  const outcome = typeof payload.outcome === 'string' ? payload.outcome : 'unknown'
  const taskId = typeof payload.taskId === 'string' ? payload.taskId : ''
  const receipt = {
    ok: true,
    approvalId,
    taskId,
    decision: wireDecision,
    outcome,
  }
  // JSON mode with `--wait` prints only the final document, so a parser sees
  // exactly one; text mode always prints the receipt, which is the only place
  // the decision itself is acknowledged before the task resolves.
  if (!values.wait || taskId === '' || !values.json) {
    if (values.json) {
      console.log(JSON.stringify(receipt))
    } else {
      console.log([
        `approval id=${approvalId}`,
        `task=${taskId === '' ? 'unknown' : taskId}`,
        `decision=${decision}`,
        `outcome=${outcome}`,
      ].join(' '))
    }
  }
  if (!values.wait || taskId === '') return EXIT_OK
  const waitOutcome = await waitForTask(client, taskId, checkpointSec)
  return await reportWaitOutcome(waitOutcome, { taskId, checkpointSec, json: values.json })
}

/**
 * Answer one pending question and optionally keep waiting for the task.
 *
 * Three ways to build the batch: the complete JSON (a file or inline), the
 * single-question convenience flags (`--select` / `--custom` / `--skip`), or a
 * withdrawal (`--cancel`). The convenience flags read the pending request to
 * learn the question id the answer item must echo, and refuse rather than guess
 * when the batch holds anything other than exactly one question.
 * @param {string[]} argv - arguments after the `answer` subcommand.
 * @returns {Promise<number>} the exit code of the answer or of its follow-up wait.
 */
async function cmdAnswer(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...COMMON_OPTIONS,
      'answers-json': { type: 'string' },
      'answers-file': { type: 'string' },
      select: { type: 'string', multiple: true, default: [] },
      custom: { type: 'string' },
      skip: { type: 'boolean', default: false },
      cancel: { type: 'boolean', default: false },
      reason: { type: 'string' },
      timeout: { type: 'string', default: undefined },
      wait: { type: 'boolean', default: false },
      checkpoint: { type: 'string' },
      'wait-sec': { type: 'string' },
    },
    allowPositionals: true,
  })

  const questionId = positionals[0]?.trim() ?? ''
  if (questionId === '') {
    throw new CliError(EXIT_UNREACHABLE, 'answer command requires a <question-id>')
  }
  const structured = values['answers-json'] !== undefined || values['answers-file'] !== undefined
  const convenience = values.skip || values.select.length > 0 || values.custom !== undefined
  if (values['answers-json'] !== undefined && values['answers-file'] !== undefined) {
    throw new CliError(EXIT_UNREACHABLE, '--answers-json and --answers-file are two ways to pass the same batch; choose one')
  }
  if (values.cancel && (structured || convenience)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      '--cancel withdraws the question; it cannot be combined with answers, --select, --custom, or --skip',
    )
  }
  if (!values.cancel && structured && convenience) {
    throw new CliError(
      EXIT_UNREACHABLE,
      'pass a complete batch (--answers-json/--answers-file) or single-question flags, not both',
    )
  }
  if (values.skip && (values.select.length > 0 || values.custom !== undefined)) {
    throw new CliError(
      EXIT_UNREACHABLE,
      '--skip means selected [] with no custom answer; it cannot be combined with --select or --custom',
    )
  }
  if (!values.cancel && !structured && !convenience) {
    throw new CliError(
      EXIT_UNREACHABLE,
      'answer needs --answers-json, --answers-file, --select/--custom/--skip, or --cancel',
    )
  }
  const checkpointSec = parseCheckpointSec(values)
  const client = await connect(values)

  let answers
  if (values.cancel) {
    answers = undefined
  } else if (values['answers-json'] !== undefined) {
    answers = parseAnswersJson(values['answers-json'], '--answers-json')
  } else if (values['answers-file'] !== undefined) {
    answers = parseAnswersJson(await readFile(values['answers-file'], 'utf8'), '--answers-file')
  } else {
    const pending = await client.get(`/v1/questions/${encodeURIComponent(questionId)}`)
    if (!pending.ok) {
      const message = pending.status === 404
        ? `no question with id ${JSON.stringify(questionId)} is pending; it was answered,`
          + ' withdrawn, or the task ended. Pass the complete batch with --answers-json/--answers-file'
          + ' only when you know the question is live.'
        : `the worker refused GET /v1/questions/${questionId}: ${failureMessage(pending, `HTTP ${pending.status}`)}`
      if (values.json) {
        console.log(JSON.stringify({
          ok: false,
          stage: 'error',
          questionId,
          ...(pending.status === 404 ? { code: 'not_found' } : {}),
          error: message,
        }))
      } else {
        console.error(message)
      }
      return pending.status === 404 ? EXIT_TASK_ERROR : EXIT_UNREACHABLE
    }
    const payload = pending.payload !== null && typeof pending.payload === 'object' ? pending.payload : {}
    const questions = Array.isArray(payload.questions) ? payload.questions : []
    if (questions.length !== 1) {
      throw new CliError(
        EXIT_UNREACHABLE,
        `the single-question flags need a request with exactly one question,`
          + ` but ${questionId} has ${questions.length}; use --answers-json or --answers-file`,
      )
    }
    const item = questions[0]
    const itemId = item !== null && typeof item === 'object' && typeof item.id === 'string' ? item.id : ''
    if (itemId === '') {
      throw new CliError(
        EXIT_UNREACHABLE,
        `the pending question ${questionId} carries no readable question id; use --answers-json`,
      )
    }
    answers = [{
      id: itemId,
      selected: values.skip ? [] : [...values.select],
      ...(values.skip || values.custom === undefined ? {} : { custom: values.custom }),
    }]
  }

  const action = values.cancel ? 'cancel' : 'answer'
  const response = await client.post(`/v1/questions/${encodeURIComponent(questionId)}`, {
    action,
    ...(answers === undefined ? {} : { answers }),
    ...(values.cancel && values.reason !== undefined ? { reason: values.reason } : {}),
  })
  const payload = response.payload !== null && typeof response.payload === 'object' ? response.payload : {}
  if (response.status === 400) {
    // A refused batch leaves the question pending on purpose, so the caller can
    // fix it and answer the same id again.
    const message = failureMessage(response, 'the worker refused the answer batch')
    if (values.json) {
      console.log(JSON.stringify({
        ok: false,
        stage: 'error',
        questionId,
        action,
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
        error: message,
        pending: true,
      }))
    } else {
      console.error(`error: ${message}`)
      if (action === 'answer') console.error('the question is still pending; correct the answers and answer it again')
    }
    return EXIT_TASK_ERROR
  }
  if (response.status === 404) {
    const message = failureMessage(response, `no question with id ${JSON.stringify(questionId)} is pending`)
    if (values.json) {
      console.log(JSON.stringify({ ok: false, stage: 'error', questionId, action, code: 'not_found', error: message }))
    } else {
      console.error(message)
    }
    return EXIT_TASK_ERROR
  }
  if (response.status !== 200) {
    return reportUnreachable(
      `the worker refused the answer: ${failureMessage(response, `HTTP ${response.status}`)}`,
      { json: values.json },
    )
  }
  const outcome = typeof payload.outcome === 'string' ? payload.outcome : 'unknown'
  const taskId = typeof payload.taskId === 'string' ? payload.taskId : ''
  // Same rule as an approval decision: text always shows the receipt, JSON with
  // `--wait` stays a single document describing the task outcome.
  if (!values.wait || taskId === '' || !values.json) {
    if (values.json) {
      console.log(JSON.stringify({
        ok: true,
        questionId,
        taskId,
        action,
        outcome,
      }))
    } else {
      console.log([
        `question id=${questionId}`,
        `task=${taskId === '' ? 'unknown' : taskId}`,
        `action=${action}`,
        `outcome=${outcome}`,
      ].join(' '))
    }
  }
  if (!values.wait || taskId === '') return EXIT_OK
  const waitOutcome = await waitForTask(client, taskId, checkpointSec)
  return await reportWaitOutcome(waitOutcome, { taskId, checkpointSec, json: values.json })
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command || command === '-h' || command === '--help') {
    printUsage()
    process.exitCode = EXIT_OK
    return
  }

  const json = wantsJson(rest)
  try {
    if (command === 'status') {
      process.exitCode = await cmdStatus(rest)
    } else if (command === 'sessions') {
      process.exitCode = await cmdSessions(rest)
    } else if (command === 'session') {
      process.exitCode = await cmdSession(rest)
    } else if (command === 'task') {
      process.exitCode = await cmdTask(rest)
    } else if (command === 'cancel') {
      process.exitCode = await cmdCancel(rest)
    } else if (command === 'approve') {
      process.exitCode = await cmdApproval(rest, 'allow')
    } else if (command === 'reject') {
      process.exitCode = await cmdApproval(rest, 'reject')
    } else if (command === 'answer') {
      process.exitCode = await cmdAnswer(rest)
    } else if (command === 'wait') {
      process.exitCode = await cmdWait(rest)
    } else if (command === 'dispatch') {
      process.exitCode = await cmdDispatch(rest)
    } else if (command === 'remotes') {
      process.exitCode = await cmdRemotes(rest)
    } else if (command === 'exec') {
      process.exitCode = await cmdExec(rest)
    } else if (command === 'read') {
      process.exitCode = await cmdRead(rest)
    } else if (command === 'edit') {
      process.exitCode = await cmdEdit(rest)
    } else if (command === 'write') {
      process.exitCode = await cmdWrite(rest)
    } else {
      console.error(`Unknown command: ${command}`)
      printUsage()
      process.exitCode = EXIT_UNREACHABLE
    }
  } catch (error) {
    if (error instanceof CliError) {
      if (json) {
        console.log(JSON.stringify({ ok: false, stage: error.stage, error: error.message }))
      } else {
        console.error(error.message)
      }
      process.exitCode = error.exitCode
      return
    }
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = EXIT_UNREACHABLE
  }
}

await main()
