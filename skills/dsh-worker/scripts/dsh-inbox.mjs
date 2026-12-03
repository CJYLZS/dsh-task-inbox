#!/usr/bin/env node
/**
 * Zero-dependency CLI client for the dsh-task-inbox file protocol.
 *
 * Lets an upstream orchestration agent (Antigravity, Claude Code, Codex, etc.)
 * probe the worker, dispatch tasks atomically, wait for results with zero
 * model-turn polling, query task status, and ask the worker to abandon a task
 * whose result nobody wants any more.
 *
 * Requires Node.js >= 22.
 */

import { randomBytes } from 'node:crypto'
import { watch } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

const FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const TASK_MODES = new Set(['read-only', 'edit', 'full-access'])
const DEFAULT_PROBE_MS = 2000
const DEFAULT_WAIT_GRACE_SEC = 60
const DEFAULT_FALLBACK_TIMEOUT_SEC = 300
const POLL_INTERVAL_MS = 250
const RENAME_RETRY_DELAYS_MS = [20, 60, 120]
const CANCEL_OUTCOMES = new Set([
  'cancelled_queued',
  'cancelling_running',
  'already_finished',
  'unknown',
])

function defaultInboxDir(env = process.env) {
  const explicit = env.DSH_INBOX_DIR?.trim()
  if (explicit) return explicit
  const dshHome = env.DSH_HOME?.trim()
  const home = dshHome || join(homedir(), '.dsh')
  return join(home, 'inbox')
}

function isFileId(id) {
  return typeof id === 'string'
    && FILE_ID_PATTERN.test(id)
    && !id.endsWith('.tmp')
    && !id.endsWith('.running')
}

function makeId(prefix = '') {
  const now = new Date()
  const pad = (n, len = 2) => String(n).padStart(len, '0')
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('')
  const rand = randomBytes(3).toString('hex')
  return prefix ? `${prefix}-${stamp}-${rand}` : `${stamp}-${rand}`
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isTransientRenameError(error) {
  const code = error && typeof error === 'object' ? error.code : undefined
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
}

function isNotFoundError(error) {
  return Boolean(error && typeof error === 'object' && error.code === 'ENOENT')
}

/**
 * Rename one path, retrying the transient Windows failures.
 *
 * Antivirus scanners and the search indexer hold a target open for a few
 * milliseconds after it appears, which turns a publish into EPERM/EBUSY. Every
 * publish in this CLI goes through here so a move has the same tolerance.
 * @param {string} from - existing path.
 * @param {string} to - destination path.
 * @returns {Promise<void>} resolves once the rename succeeded.
 */
async function renameWithRetry(from, to) {
  let lastError
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!isTransientRenameError(error) || attempt === RENAME_RETRY_DELAYS_MS.length) {
        throw lastError
      }
      await sleep(RENAME_RETRY_DELAYS_MS[attempt])
    }
  }
  throw lastError
}

async function atomicWrite(dir, finalName, content) {
  await mkdir(dir, { recursive: true })
  const tmpName = finalName.endsWith('.md')
    ? `${finalName.slice(0, -3)}.tmp.md`
    : `${finalName}.tmp`
  const tmpPath = join(dir, tmpName)
  const finalPath = join(dir, finalName)
  await writeFile(tmpPath, content, 'utf8')
  try {
    await renameWithRetry(tmpPath, finalPath)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
  return finalPath
}

/**
 * Move a file this CLI has finished reading into `<dir>/archive/`.
 *
 * Only the consumer knows the file was read to the end, so the consumer cleans
 * up; the plugin additionally archives by age for consumers that forget. A
 * missing source is not an error: the worker, or another consumer, already moved
 * it.
 * @param {string} dir - inbox directory.
 * @param {string} fileName - file to move, without any directory part.
 * @returns {Promise<void>} resolves once the file moved or proved absent.
 */
async function archiveFile(dir, fileName) {
  const archiveDir = join(dir, 'archive')
  try {
    await mkdir(archiveDir, { recursive: true })
    await renameWithRetry(join(dir, fileName), join(archiveDir, fileName))
  } catch (error) {
    if (isNotFoundError(error)) return
    throw error
  }
}

/**
 * Decide whether files read by this run are archived.
 *
 * The flag exists because the same inbox may be shared with a consumer that
 * wants to re-read a result; `DSH_INBOX_ARCHIVE=1` exists so an operator can set
 * the behaviour once instead of on every call.
 * @param {{archive?: boolean}} values - parsed command options.
 * @param {NodeJS.ProcessEnv} env - environment to read `DSH_INBOX_ARCHIVE` from.
 * @returns {boolean} true when `--archive` is set or `DSH_INBOX_ARCHIVE` is `1`.
 */
function shouldArchive(values, env = process.env) {
  return values.archive === true || env.DSH_INBOX_ARCHIVE?.trim() === '1'
}

function parseScalar(raw) {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  return trimmed
}

function parseFrontmatter(source) {
  const normalized = source.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
  if (!normalized.startsWith('---\n')) {
    return { fields: new Map(), body: normalized.trim() }
  }
  const end = normalized.indexOf('\n---', 4)
  if (end === -1) {
    return { fields: new Map(), body: normalized.trim() }
  }
  const header = normalized.slice(4, end)
  const afterFence = normalized.slice(end + 4)
  const body = afterFence.startsWith('\n') ? afterFence.slice(1).trim() : afterFence.trim()
  const fields = new Map()
  for (const line of header.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sep = trimmed.indexOf(':')
    if (sep === -1) continue
    const key = trimmed.slice(0, sep).trim()
    const value = parseScalar(trimmed.slice(sep + 1))
    fields.set(key, value)
  }
  return { fields, body }
}

async function tryReadFile(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined
    if (isTransientRenameError(error)) return undefined
    throw error
  }
}

async function waitForFile(dir, fileName, timeoutMs) {
  const targetPath = join(dir, fileName)
  const immediate = await tryReadFile(targetPath)
  if (immediate !== undefined) return immediate

  return await new Promise((resolve, reject) => {
    let settled = false
    let watcher
    let pollTimer
    let deadlineTimer

    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (watcher) watcher.close()
      if (pollTimer) clearInterval(pollTimer)
      if (deadlineTimer) clearTimeout(deadlineTimer)
      fn(value)
    }

    const check = async () => {
      try {
        const content = await tryReadFile(targetPath)
        if (content !== undefined) finish(resolve, content)
      } catch (error) {
        finish(reject, error)
      }
    }

    try {
      watcher = watch(dir, (_event, changed) => {
        if (!changed || changed === fileName) void check()
      })
      watcher.on('error', () => {
        // Fallback polling continues even if fs.watch errors.
      })
    } catch {
      // Directory may not support fs.watch; fallback polling handles it.
    }

    pollTimer = setInterval(() => { void check() }, POLL_INTERVAL_MS)
    deadlineTimer = setTimeout(() => { finish(resolve, undefined) }, timeoutMs)
    void check()
  })
}

async function runQuery(dir, kind, target, waitMs, options = {}) {
  const queryId = makeId('q')
  const lines = [
    '---',
    `query_id: ${JSON.stringify(queryId)}`,
    `kind: ${JSON.stringify(kind)}`,
    ...(target ? [`target: ${JSON.stringify(target)}`] : []),
    ...(options.progressLimit === undefined ? [] : [`progress_limit: ${options.progressLimit}`]),
    ...(options.progressWindowSec === undefined ? [] : [`progress_window_sec: ${options.progressWindowSec}`]),
    '---',
    '',
  ]
  await atomicWrite(dir, `query-${queryId}.md`, lines.join('\n'))
  const raw = await waitForFile(dir, `answer-${queryId}.md`, waitMs)
  if (raw === undefined) {
    return {
      ok: false,
      timedOut: true,
      queryId,
      error: `No answer from dsh-task-inbox within ${waitMs} ms in ${dir}. Is DeepSeek Harness running with /inbox on ${dir}?`,
    }
  }
  const { fields, body } = parseFrontmatter(raw)
  let payload = null
  try {
    payload = body ? JSON.parse(body) : null
  } catch {
    payload = { raw: body }
  }
  const ok = fields.get('ok') === 'true'
  const worstCaseMs = Number(fields.get('worst_case_ms') ?? '0')
  const error = fields.get('error') || (payload && typeof payload === 'object' ? payload.error : undefined)
  // The answer is fully read at this point, and a consumer that saw the whole
  // file is the only one that knows it may be cleaned up. A failed archive must
  // not discard an answer that was read successfully, so only a missing file is
  // ignored; a real failure is still reported by the command.
  if (options.archive) await archiveFile(dir, `answer-${queryId}.md`)
  return {
    ok,
    timedOut: false,
    queryId,
    kind: fields.get('kind') ?? kind,
    target: fields.get('target') ?? target ?? '',
    worstCaseMs: Number.isFinite(worstCaseMs) ? worstCaseMs : 0,
    payload,
    ...(error ? { error } : {}),
  }
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  }
  return chunks.join('')
}

function parsePositiveNumber(raw, flagName) {
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${flagName} must be a positive number, got ${JSON.stringify(raw)}`)
  }
  return num
}

function parsePositiveInt(raw, flagName) {
  const num = Number(raw)
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${flagName} must be a positive integer, got ${JSON.stringify(raw)}`)
  }
  return num
}

function parseNonNegativeInt(raw, flagName) {
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`${flagName} must be a whole number of 0 or more, got ${JSON.stringify(raw)}`)
  }
  return num
}

function formatStatusText(res) {
  const p = res.payload ?? {}
  const running = Array.isArray(p.running_ids) && p.running_ids.length > 0
    ? p.running_ids.join(', ')
    : (p.running ?? '(idle)')
  const lines = [
    `watching: true`,
    `dir: ${p.dir ?? ''}`,
    `running: ${running}`,
    `queued: ${Array.isArray(p.queued) && p.queued.length > 0 ? p.queued.join(', ') : '(none)'}`,
    `last: ${p.last ? `${p.last.id} (${p.last.status})` : '(none)'}`,
    `worst_case_ms: ${res.worstCaseMs}`,
  ]
  return lines.join('\n')
}

function formatTaskQueryText(res) {
  const p = res.payload ?? {}
  const lines = [
    `task_id: ${res.target}`,
    `state: ${p.state ?? 'unknown'}`,
  ]
  if (p.result) {
    lines.push(`status: ${p.result.status}`)
    lines.push(`session_id: ${p.result.session_id}`)
    lines.push(`cwd: ${p.result.cwd}`)
    lines.push(`duration_sec: ${p.result.duration_sec}`)
    if (p.result.error) lines.push(`error: ${p.result.error}`)
  }
  if (p.body) {
    lines.push('', p.body)
  }
  if (p.progress) {
    const progress = p.progress
    lines.push(
      '',
      `progress: ${progress.elapsed_sec}s elapsed, last sign of life ${progress.last_activity_sec_ago}s ago`,
      `session_id: ${progress.session_id ?? '(not created yet)'}`,
      `tool_calls: ${progress.tool_calls}${progress.last_tool ? ` (last: ${progress.last_tool})` : ''}`,
      `window_sec: ${progress.window_sec}${progress.window_sec === 0 ? ' (unlimited)' : ''}`,
      `omitted_entries: ${progress.omitted_entries}`,
    )
    const recent = Array.isArray(progress.recent) ? progress.recent : []
    if (recent.length === 0) {
      lines.push('recent: (nothing said yet)')
    } else {
      lines.push('recent:')
      for (const sample of recent) lines.push(`  [+${sample.at_sec}s] ${sample.text}`)
    }
  }
  return lines.join('\n')
}

function formatResultText(parsed) {
  const lines = [
    `task_id: ${parsed.taskId}`,
    `status: ${parsed.status}`,
    `session_id: ${parsed.sessionId}`,
    `cwd: ${parsed.cwd}`,
    `duration_sec: ${parsed.durationSec}`,
    ...(parsed.error ? [`error: ${parsed.error}`] : []),
    '',
    parsed.body,
  ]
  return lines.join('\n')
}

/**
 * Read the outcome out of an acknowledgement body.
 *
 * The ack is a hand-editable file: the body may be absent, unparsable, or name
 * an outcome this CLI does not know. Every one of those reports `unknown`
 * instead of throwing, because the request was written and the worker's verdict
 * on the task is simply not readable.
 * @param {unknown} payload - parsed JSON body, or null when there was none.
 * @returns {string} one of {@link CANCEL_OUTCOMES}.
 */
function readCancelOutcome(payload) {
  const raw = payload && typeof payload === 'object' ? payload.outcome : undefined
  return typeof raw === 'string' && CANCEL_OUTCOMES.has(raw) ? raw : 'unknown'
}

/**
 * Explain one cancel outcome in the words the orchestrator needs.
 * @param {string} outcome - outcome reported by the worker.
 * @param {string} target - task id the request named.
 * @returns {string} one sentence, naming the result file the outcome affects.
 */
function cancelOutcomeText(outcome, target) {
  switch (outcome) {
    case 'cancelled_queued':
      return `dequeued before it started; result-${target}.md now says error/cancelled`
    case 'cancelling_running':
      return `asked the running turn to stop; result-${target}.md arrives shortly`
    case 'already_finished':
      return `already finished; result-${target}.md was left untouched`
    default:
      return 'the worker never saw that task id'
  }
}

function formatCancelText(ack) {
  return [
    `cancel_id: ${ack.cancelId}`,
    `target: ${ack.target}`,
    `outcome: ${ack.outcome}`,
    cancelOutcomeText(ack.outcome, ack.target),
  ].join('\n')
}

function printUsage() {
  console.log([
    'Usage: node dsh-inbox.mjs <command> [options]',
    '',
    'Commands:',
    '  status                 Probe the worker and show watched dir / running / queue',
    '  task <task-id>         Query the state (and result) of a dispatched task',
    '  cancel <task-id>       Ask the worker to abandon a queued or running task',
    '  dispatch               Write a task file atomically and wait for its result',
    '',
    'Common options:',
    '  --dir <path>           Inbox directory (default: $DSH_INBOX_DIR or $DSH_HOME/inbox or ~/.dsh/inbox)',
    '  --probe-ms <ms>        Query answer wait budget in ms (default: 2000)',
    '  --archive              Move each answer/result/ack into <dir>/archive/ once read',
    '                         (also enabled by DSH_INBOX_ARCHIVE=1)',
    '  --json                 Emit machine-readable JSON on stdout',
    '',
    'Task query options:',
    '  --limit <n>            Progress samples to report while the task runs (default: 5, max: 20)',
    '  --window-sec <sec>     Only sample the last <sec> seconds of the turn (0 = no window)',
    '',
    'Dispatch options:',
    '  --cwd <abs-path>       Absolute working directory for the worker (required)',
    '  --mode <mode>          read-only (default), edit, or full-access',
    '  --session <id>         Continue an existing DSH conversation; omit for a new one',
    '  --timeout <sec>        Task timeout in seconds (0/omitted uses plugin default)',
    '  --task-id <id>         Explicit task id (default: auto-generated)',
    '  --body <text>          Task instructions (or pass --body-file / pipe via stdin)',
    '  --body-file <path>     Read task instructions from a UTF-8 file',
    '  --no-probe             Skip the initial status liveness check',
    '  --no-wait              Publish the task and exit immediately without waiting',
    '  --wait-sec <sec>       Client wait cap in seconds (default: timeout + 60)',
    '',
    'Cancel options:',
    '  --reason <text>        Why the task is abandoned, recorded in the request',
    '  --timeout <sec>        Ack wait cap in seconds (default: worst_case_ms + 60)',
  ].join('\n'))
}

async function cmdStatus(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      'probe-ms': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  const dir = values.dir?.trim() || defaultInboxDir()
  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const res = await runQuery(dir, 'status', '', probeMs, { archive: shouldArchive(values) })
  if (values.json) {
    console.log(JSON.stringify(res, null, 2))
  } else if (res.ok) {
    console.log(formatStatusText(res))
  } else {
    console.error(res.error ?? 'status query failed')
  }
  return res.ok ? 0 : 2
}

async function cmdTask(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      'probe-ms': { type: 'string' },
      limit: { type: 'string' },
      'window-sec': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  })
  const target = positionals[0]?.trim() ?? ''
  if (!isFileId(target)) {
    throw new Error(`task command requires a valid <task-id>, got ${JSON.stringify(target)}`)
  }
  const dir = values.dir?.trim() || defaultInboxDir()
  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const res = await runQuery(dir, 'task', target, probeMs, {
    archive: shouldArchive(values),
    // Omitted rather than defaulted here: the plugin owns the defaults, and a
    // client that restated them would drift from the one place they are decided.
    progressLimit: values.limit ? parsePositiveInt(values.limit, '--limit') : undefined,
    progressWindowSec: values['window-sec'] ? parseNonNegativeInt(values['window-sec'], '--window-sec') : undefined,
  })
  if (values.json) {
    console.log(JSON.stringify(res, null, 2))
  } else if (res.ok) {
    console.log(formatTaskQueryText(res))
  } else {
    console.error(res.error ?? 'task query failed')
  }
  return res.ok ? 0 : 2
}

/**
 * Probe worker liveness with one status query.
 *
 * `dispatch` and `cancel` both refuse to write a request into an inbox nobody
 * watches, because a written request nobody reads costs a full ack wait to
 * learn what one query answers immediately.
 * @param {string} dir - inbox directory.
 * @param {number} probeMs - answer wait budget in ms.
 * @param {boolean} archive - move the probe answer into `<dir>/archive/` once read.
 * @returns {Promise<{ok: boolean, worstCaseMs: number, error?: string}>} probe
 *   outcome; `worstCaseMs` is the plugin-reported upper bound for one answer.
 */
async function probeWorker(dir, probeMs, archive) {
  const res = await runQuery(dir, 'status', '', probeMs, { archive })
  if (res.ok) return { ok: true, worstCaseMs: res.worstCaseMs }
  return { ok: false, worstCaseMs: res.worstCaseMs, error: res.error }
}

async function cmdDispatch(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      cwd: { type: 'string' },
      mode: { type: 'string', default: 'read-only' },
      session: { type: 'string', default: '' },
      timeout: { type: 'string' },
      'task-id': { type: 'string' },
      body: { type: 'string' },
      'body-file': { type: 'string' },
      'probe-ms': { type: 'string' },
      'no-probe': { type: 'boolean', default: false },
      'no-wait': { type: 'boolean', default: false },
      'wait-sec': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })

  const dir = values.dir?.trim() || defaultInboxDir()
  const cwd = values.cwd?.trim() ?? ''
  if (!cwd || !isAbsolute(cwd)) {
    throw new Error(`--cwd must be an absolute path, got ${JSON.stringify(cwd)}`)
  }

  const mode = values.mode.trim()
  if (!TASK_MODES.has(mode)) {
    throw new Error(`--mode must be one of "read-only", "edit", or "full-access", got ${JSON.stringify(mode)}`)
  }

  const sessionId = values.session.trim()
  if (/\s/u.test(sessionId)) {
    throw new Error('--session must not contain whitespace')
  }

  const timeoutSec = values.timeout !== undefined ? parsePositiveInt(values.timeout, '--timeout') : 0
  const taskId = values['task-id']?.trim() || makeId()
  if (!isFileId(taskId)) {
    throw new Error(`--task-id is not a valid file id: ${JSON.stringify(taskId)}`)
  }

  let body = ''
  if (values.body !== undefined) {
    body = values.body
  } else if (values['body-file'] !== undefined) {
    body = await readFile(values['body-file'], 'utf8')
  } else {
    body = await readStdin()
  }
  body = body.trim()
  if (!body) {
    throw new Error('task body is empty; pass --body, --body-file, or pipe instructions via stdin')
  }

  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const archive = shouldArchive(values)
  if (!values['no-probe']) {
    const probe = await probeWorker(dir, probeMs, archive)
    if (!probe.ok) {
      if (values.json) {
        console.log(JSON.stringify({ ok: false, stage: 'probe', error: probe.error, dir }, null, 2))
      } else {
        console.error(probe.error)
      }
      return 2
    }
  }

  const frontmatter = [
    '---',
    `task_id: ${JSON.stringify(taskId)}`,
    `cwd: ${JSON.stringify(cwd)}`,
    `session_id: ${JSON.stringify(sessionId)}`,
    `mode: ${JSON.stringify(mode)}`,
    ...(timeoutSec > 0 ? [`timeout_sec: ${timeoutSec}`] : []),
    '---',
    '',
    body,
    '',
  ].join('\n')

  const taskPath = await atomicWrite(dir, `task-${taskId}.md`, frontmatter)

  if (values['no-wait']) {
    const out = { ok: true, dispatched: true, taskId, taskPath, dir }
    if (values.json) {
      console.log(JSON.stringify(out, null, 2))
    } else {
      console.log(`dispatched: ${taskId}\npath: ${taskPath}`)
    }
    return 0
  }

  const waitSec = values['wait-sec']
    ? parsePositiveNumber(values['wait-sec'], '--wait-sec')
    : (timeoutSec > 0 ? timeoutSec : DEFAULT_FALLBACK_TIMEOUT_SEC) + DEFAULT_WAIT_GRACE_SEC

  const rawResult = await waitForFile(dir, `result-${taskId}.md`, Math.round(waitSec * 1000))
  if (rawResult === undefined) {
    const check = await runQuery(dir, 'task', taskId, probeMs, { archive })
    const state = check.ok && check.payload ? check.payload.state : 'unreachable'
    const message = `Timed out waiting ${waitSec}s for result-${taskId}.md (worker task state: ${state}).`
    if (values.json) {
      console.log(JSON.stringify({ ok: false, stage: 'wait', taskId, state, error: message }, null, 2))
    } else {
      console.error(message)
    }
    return 2
  }

  const { fields, body: resultBody } = parseFrontmatter(rawResult)
  const parsed = {
    taskId: fields.get('task_id') ?? taskId,
    status: fields.get('status') ?? 'error',
    sessionId: fields.get('session_id') ?? '',
    cwd: fields.get('cwd') ?? cwd,
    durationSec: Number(fields.get('duration_sec') ?? '0'),
    ...(fields.get('error') ? { error: fields.get('error') } : {}),
    body: resultBody,
  }

  if (values.json) {
    console.log(JSON.stringify(parsed, null, 2))
  } else {
    console.log(formatResultText(parsed))
  }

  // The result was read in full, so this consumer is the side that knows it may
  // be cleaned up. Archiving a failed result is deliberate: the status and the
  // error are in the printed output, and the file has served its purpose.
  if (archive) await archiveFile(dir, `result-${taskId}.md`)

  return parsed.status === 'done' ? 0 : 1
}

/**
 * Ask the worker to abandon one task.
 *
 * The request is one file and the answer one ack file: the worker decides
 * whether the target was still queued, already running, finished, or never
 * seen. The ack wait is bounded by the `worst_case_ms` the liveness probe
 * reported plus the same grace the dispatch path allows, because a running turn
 * still has to notice the stop before its own result file appears.
 * @param {string[]} argv - arguments after the `cancel` subcommand.
 * @returns {Promise<number>} exit code: 0 acknowledged, 1 refused, 2 not
 *   watching, 3 no ack before the deadline.
 */
async function cmdCancel(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      reason: { type: 'string' },
      timeout: { type: 'string' },
      'probe-ms': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  })

  // The target becomes part of a file name, so it is validated before the probe
  // writes anything into the inbox.
  const target = positionals[0]?.trim() ?? ''
  if (!isFileId(target)) {
    throw new Error(`cancel command requires a valid <task-id>, got ${JSON.stringify(target)}`)
  }

  const dir = values.dir?.trim() || defaultInboxDir()
  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const archive = shouldArchive(values)
  const probe = await probeWorker(dir, probeMs, archive)
  if (!probe.ok) {
    if (values.json) {
      console.log(JSON.stringify({ ok: false, stage: 'probe', error: probe.error, dir }, null, 2))
    } else {
      console.error(probe.error)
    }
    return 2
  }

  // The cancel id names its own files. It must differ from the target id so the
  // request and ack can never be mistaken for that task's own files.
  let cancelId = makeId('c')
  while (cancelId === target) cancelId = makeId('c')

  const request = [
    '---',
    `cancel_id: ${JSON.stringify(cancelId)}`,
    `target: ${JSON.stringify(target)}`,
    ...(values.reason === undefined ? [] : [`reason: ${JSON.stringify(values.reason)}`]),
    '---',
    '',
  ].join('\n')
  await atomicWrite(dir, `cancel-${cancelId}.md`, request)

  const waitSec = values.timeout !== undefined
    ? parsePositiveNumber(values.timeout, '--timeout')
    : (probe.worstCaseMs / 1000) + DEFAULT_WAIT_GRACE_SEC
  const ackName = `cancel-ack-${cancelId}.md`
  const rawAck = await waitForFile(dir, ackName, Math.round(waitSec * 1000))
  if (rawAck === undefined) {
    const message = `Timed out waiting ${waitSec}s for ${ackName} (task ${target} may still be running).`
    if (values.json) {
      console.log(JSON.stringify({ ok: false, stage: 'wait', cancelId, target, error: message }, null, 2))
    } else {
      console.error(message)
    }
    return 3
  }

  const { fields, body } = parseFrontmatter(rawAck)
  let payload = null
  try {
    payload = body ? JSON.parse(body) : null
  } catch {
    // A hand-written ack may carry prose below the fence; the request was still
    // acknowledged, so report the outcome as unknown instead of failing.
    payload = null
  }

  const ok = fields.get('ok') === 'true'
  const worstCaseMs = Number(fields.get('worst_case_ms') ?? '0')
  const ackError = fields.get('error')
    || (payload && typeof payload === 'object' && typeof payload.error === 'string' ? payload.error : undefined)
  const ack = {
    ok,
    // A refusal cannot name what it could not read, so fall back to the request
    // this CLI wrote rather than reporting an empty id.
    cancelId: fields.get('cancel_id') || cancelId,
    target: fields.get('target') || target,
    outcome: readCancelOutcome(payload),
    worstCaseMs: Number.isFinite(worstCaseMs) ? worstCaseMs : 0,
    ...(ackError ? { error: ackError } : {}),
    fields: Object.fromEntries(fields),
    body,
  }

  if (archive) await archiveFile(dir, ackName)

  if (values.json) {
    console.log(JSON.stringify(ack, null, 2))
  } else {
    console.log(formatCancelText(ack))
    if (!ok) console.error(`error: ${ack.error ?? 'cancel request failed'}`)
  }

  return ok ? 0 : 1
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command || command === '-h' || command === '--help') {
    printUsage()
    process.exitCode = 0
    return
  }

  try {
    if (command === 'status') {
      process.exitCode = await cmdStatus(rest)
    } else if (command === 'task') {
      process.exitCode = await cmdTask(rest)
    } else if (command === 'cancel') {
      process.exitCode = await cmdCancel(rest)
    } else if (command === 'dispatch') {
      process.exitCode = await cmdDispatch(rest)
    } else {
      console.error(`Unknown command: ${command}`)
      printUsage()
      process.exitCode = 2
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}

await main()
