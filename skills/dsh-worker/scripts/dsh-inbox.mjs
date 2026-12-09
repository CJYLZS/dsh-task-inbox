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
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

const FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const TASK_MODES = new Set(['read-only', 'edit', 'full-access'])
const DEFAULT_PROBE_MS = 2000
/**
 * Seconds one blocking wait covers before it reports a checkpoint.
 *
 * This is a client-side checkpoint, not a task deadline: when it expires the
 * CLI asks the worker for the progress of the last window and returns it, so
 * the orchestrator decides whether to keep waiting or to cancel. The task
 * itself is never interrupted by this number.
 */
const DEFAULT_CHECKPOINT_SEC = 300
/** Grace added to the worker's own answer bound when waiting for a cancel ack. */
const DEFAULT_CANCEL_ACK_GRACE_SEC = 60
/** Grace added to the worker's own answer bound when waiting for an approval ack. */
const DEFAULT_APPROVAL_ACK_GRACE_SEC = 60
/** Grace added to the worker's own answer bound when waiting for a question ack. */
const DEFAULT_QUESTION_ACK_GRACE_SEC = 60
const POLL_INTERVAL_MS = 250
/** Approval ids may not begin with these: the names belong to other files. */
const RESERVED_APPROVAL_ID_PREFIXES = ['decision-', 'ack-']
/** Question ids may not begin with these: the names belong to other files. */
const RESERVED_QUESTION_ID_PREFIXES = ['answer-', 'ack-']
const APPROVAL_OUTCOMES = new Set(['allowed', 'rejected', 'expired', 'unknown'])
const QUESTION_OUTCOMES = new Set(['answered', 'cancelled', 'expired', 'unknown'])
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

/**
 * Test whether one string can name an approval and its two companion files.
 * @param {string} id - candidate approval id.
 * @returns {boolean} true when the id is usable.
 */
function isApprovalId(id) {
  return isFileId(id) && !RESERVED_APPROVAL_ID_PREFIXES.some(prefix => id.startsWith(prefix))
}

/**
 * Read the approval id out of a pending-approval file name.
 *
 * `approval-decision-*` and `approval-ack-*` share the pending prefix, so they
 * are excluded before the id is taken. That is what keeps a decision from being
 * mistaken for a request for an approval named `decision-…`.
 * @param {string} name - directory entry name.
 * @returns {string | undefined} the approval id, or undefined when the name is
 *   not a pending approval.
 */
function approvalIdFromName(name) {
  if (!name.startsWith('approval-') || !name.endsWith('.md')) return undefined
  if (name.startsWith('approval-decision-') || name.startsWith('approval-ack-')) return undefined
  if (name.includes('.tmp') || name.endsWith('.running')) return undefined
  const id = name.slice('approval-'.length, -'.md'.length)
  return isApprovalId(id) ? id : undefined
}

/**
 * Test whether one string can name a question and its two companion files.
 * @param {string} id - candidate question id.
 * @returns {boolean} true when the id is usable.
 */
function isQuestionId(id) {
  return isFileId(id) && !RESERVED_QUESTION_ID_PREFIXES.some(prefix => id.startsWith(prefix))
}

/**
 * Read the question id out of a pending-question file name.
 *
 * `question-answer-*` and `question-ack-*` share the pending prefix, so they are
 * excluded before the id is taken. That is what keeps an answer from being
 * mistaken for a question named `answer-…`.
 * @param {string} name - directory entry name.
 * @returns {string | undefined} the question id, or undefined when the name is
 *   not a pending question.
 */
function questionIdFromName(name) {
  if (!name.startsWith('question-') || !name.endsWith('.md')) return undefined
  if (name.startsWith('question-answer-') || name.startsWith('question-ack-')) return undefined
  if (name.includes('.tmp') || name.endsWith('.running')) return undefined
  const id = name.slice('question-'.length, -'.md'.length)
  return isQuestionId(id) ? id : undefined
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

/**
 * Read one pending-approval file into the shape the commands print.
 *
 * The body is this plugin's JSON payload; the frontmatter repeats the identity
 * for a shell reader. A hand-edited file may omit either, so both are treated
 * as optional and the file name supplies the id.
 * @param {string} raw - complete approval file contents.
 * @param {string} fallbackId - id taken from the file name.
 * @returns {object} the approval, with the embedded progress when present.
 */
function parseApprovalFile(raw, fallbackId) {
  const { fields, body } = parseFrontmatter(raw)
  let payload = {}
  try {
    const parsed = body ? JSON.parse(body) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed
  } catch {
    // A prose body is not fatal: the frontmatter still names the approval.
  }
  const text = value => (typeof value === 'string' && value !== '' ? value : undefined)
  const approvalId = text(fields.get('approval_id')) ?? text(payload.approval_id) ?? fallbackId
  const callId = text(fields.get('call_id')) ?? text(payload.call_id)
  const reason = text(fields.get('reason')) ?? text(payload.reason)
  const displayReason = text(payload.display_reason)
  const toolArguments = typeof payload.tool_arguments === 'string' ? payload.tool_arguments : undefined
  const progress = payload.progress && typeof payload.progress === 'object' && !Array.isArray(payload.progress)
    ? payload.progress
    : undefined
  return {
    approvalId,
    taskId: text(fields.get('task_id')) ?? text(payload.task_id) ?? '',
    sessionId: text(fields.get('session_id')) ?? text(payload.session_id) ?? '',
    toolName: text(fields.get('tool_name')) ?? text(payload.tool_name) ?? '',
    ...(callId === undefined ? {} : { callId }),
    ...(reason === undefined ? {} : { reason }),
    ...(displayReason === undefined ? {} : { displayReason }),
    ...(toolArguments === undefined ? {} : { toolArguments }),
    ...(progress === undefined ? {} : { progress }),
  }
}

/**
 * Find the pending approval one task is blocked on, if there is one.
 *
 * The generated id is `${taskId}-${shortRandomHex}`, so matching the task-id
 * prefix is exact and can never pick up another task's request. A bare
 * `approval-<taskId>.md` is accepted too, for a hand-written request.
 * @param {string} dir - inbox directory.
 * @param {string} taskId - task to look for.
 * @returns {Promise<{approvalId: string, raw: string, approval: object} | undefined>}
 *   the pending approval, or undefined.
 */
async function readPendingApproval(dir, taskId) {
  let names
  try {
    names = await readdir(dir)
  } catch {
    return undefined
  }
  // A decision or receipt means this approval is already answered. The plugin
  // withdraws the request when it applies a decision, but a client that wakes in
  // that window must not report the same question twice and loop.
  const decided = new Set()
  for (const name of names) {
    if (name.includes('.tmp') || name.endsWith('.running') || !name.endsWith('.md')) continue
    if (name.startsWith('approval-decision-')) decided.add(name.slice('approval-decision-'.length, -3))
    else if (name.startsWith('approval-ack-')) decided.add(name.slice('approval-ack-'.length, -3))
  }
  const candidates = names
    .filter((name) => {
      const id = approvalIdFromName(name)
      if (id === undefined || decided.has(id)) return false
      return id === taskId || id.startsWith(`${taskId}-`)
    })
    .sort()
  const name = candidates[0]
  if (name === undefined) return undefined
  const approvalId = approvalIdFromName(name)
  if (approvalId === undefined) return undefined
  const raw = await tryReadFile(join(dir, name))
  if (raw === undefined) return undefined
  return { approvalId, raw, approval: parseApprovalFile(raw, approvalId) }
}

/**
 * Read one pending-question file into the shape the commands print.
 *
 * The body is this plugin's JSON payload and carries the questions themselves;
 * the frontmatter repeats the identity for a shell reader. A hand-edited file may
 * omit either, so both are treated as optional and the file name supplies the id.
 * @param {string} raw - complete question file contents.
 * @param {string} fallbackId - id taken from the file name.
 * @returns {object} the question, with the embedded progress when present.
 */
function parseQuestionFile(raw, fallbackId) {
  const { fields, body } = parseFrontmatter(raw)
  let payload = {}
  try {
    const parsed = body ? JSON.parse(body) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed
  } catch {
    // A prose body is not fatal: the frontmatter still names the question.
  }
  const text = value => (typeof value === 'string' && value !== '' ? value : undefined)
  const questionId = text(fields.get('question_id')) ?? text(payload.question_id) ?? fallbackId
  const callId = text(fields.get('call_id')) ?? text(payload.call_id)
  const intent = text(fields.get('intent'))
  const questions = Array.isArray(payload.questions)
    ? payload.questions.filter(question => question && typeof question === 'object' && !Array.isArray(question))
    : []
  const progress = payload.progress && typeof payload.progress === 'object' && !Array.isArray(payload.progress)
    ? payload.progress
    : undefined
  return {
    questionId,
    taskId: text(fields.get('task_id')) ?? text(payload.task_id) ?? '',
    sessionId: text(fields.get('session_id')) ?? text(payload.session_id) ?? '',
    timed: payload.timed === true || fields.get('timed') === 'true',
    questions,
    ...(callId === undefined ? {} : { callId }),
    ...(intent === undefined ? {} : { intent }),
    ...(progress === undefined ? {} : { progress }),
  }
}

/**
 * Find the pending question one task is blocked on, if there is one.
 *
 * The generated id is `${taskId}-${shortRandomHex}`, so matching the task-id
 * prefix is exact and can never pick up another task's request. A question whose
 * answer file is already in flight, or whose receipt accepted an answer, is
 * skipped: reporting it again would make a waiting client loop on a question it
 * has already answered. A refused receipt keeps the question pending on purpose,
 * so it is still reported and can be answered again.
 * @param {string} dir - inbox directory.
 * @param {string} taskId - task to look for.
 * @returns {Promise<{questionId: string, raw: string, question: object} | undefined>}
 *   the pending question, or undefined.
 */
async function readPendingQuestion(dir, taskId) {
  let names
  try {
    names = await readdir(dir)
  } catch {
    return undefined
  }
  const answering = new Set()
  const settled = new Set()
  for (const name of names) {
    if (name.includes('.tmp')) continue
    if (name.startsWith('question-answer-')) {
      // Both the published file and its in-flight claim mean an answer is on
      // its way, so reporting the question again would loop a waiting client.
      const rest = name.slice('question-answer-'.length)
      if (rest.endsWith('.md.running')) answering.add(rest.slice(0, -'.md.running'.length))
      else if (rest.endsWith('.md')) answering.add(rest.slice(0, -3))
    } else if (name.startsWith('question-ack-') && name.endsWith('.md')) {
      const raw = await tryReadFile(join(dir, name))
      if (raw === undefined) continue
      const { fields } = parseFrontmatter(raw)
      if (fields.get('ok') === 'true') settled.add(name.slice('question-ack-'.length, -3))
    }
  }
  const candidates = names
    .filter((name) => {
      const id = questionIdFromName(name)
      if (id === undefined || answering.has(id) || settled.has(id)) return false
      return id === taskId || id.startsWith(`${taskId}-`)
    })
    .sort()
  const name = candidates[0]
  if (name === undefined) return undefined
  const questionId = questionIdFromName(name)
  if (questionId === undefined) return undefined
  const raw = await tryReadFile(join(dir, name))
  if (raw === undefined) return undefined
  return { questionId, raw, question: parseQuestionFile(raw, questionId) }
}

/**
 * Wait for the result, a pending approval, or a pending question of one task.
 *
 * All three files end the wait, but they mean different things: a result is the
 * end of the task, while an approval or a question is a control request that
 * blocks it. Watching the directory rather than polling alone is what makes the
 * wake-up immediate; the interval remains the fallback for a platform that drops
 * events.
 * @param {string} dir - inbox directory.
 * @param {string} taskId - task being waited on.
 * @param {number} timeoutMs - how long to block before reporting a checkpoint.
 * @returns {Promise<object | undefined>} `{kind: 'result'|'approval'|'question', ...}`,
 *   or undefined when the deadline expires first.
 */
async function waitForTaskEvent(dir, taskId, timeoutMs) {
  const resultName = `result-${taskId}.md`
  const immediate = await tryReadFile(join(dir, resultName))
  if (immediate !== undefined) return { kind: 'result', raw: immediate }
  const pending = await readPendingApproval(dir, taskId)
  if (pending !== undefined) return { kind: 'approval', ...pending }
  const question = await readPendingQuestion(dir, taskId)
  if (question !== undefined) return { kind: 'question', ...question }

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
        const raw = await tryReadFile(join(dir, resultName))
        if (raw !== undefined) {
          finish(resolve, { kind: 'result', raw })
          return
        }
        const approval = await readPendingApproval(dir, taskId)
        if (approval !== undefined) {
          finish(resolve, { kind: 'approval', ...approval })
          return
        }
        const question = await readPendingQuestion(dir, taskId)
        if (question !== undefined) finish(resolve, { kind: 'question', ...question })
      } catch (error) {
        finish(reject, error)
      }
    }

    try {
      watcher = watch(dir, (_event, changed) => {
        if (!changed || changed === resultName) {
          void check()
          return
        }
        if (changed.startsWith('approval-') || changed.startsWith('question-')) void check()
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

/**
 * Render one session query answer.
 *
 * The context block is printed only when the worker could read it, so the shape
 * says "no number" instead of inventing a zero for a conversation whose
 * occupancy no mounted service can answer.
 * @param {object} res - answer returned by {@link runQuery}.
 * @returns {string} printable text.
 */
function formatSessionText(res) {
  const p = res.payload ?? {}
  const lines = [
    `session_id: ${p.session_id ?? res.target}`,
    `status: ${p.status ?? 'unknown'}`,
  ]
  if (p.context_tokens !== undefined) lines.push(`context_tokens: ${p.context_tokens}`)
  if (p.context_window !== undefined) lines.push(`context_window: ${p.context_window}`)
  if (p.context_ratio !== undefined) lines.push(`context_ratio: ${p.context_ratio}`)
  lines.push(`worst_case_ms: ${res.worstCaseMs}`)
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
    lines.push(...formatContextLines(p.result))
    if (p.result.compacted !== undefined) lines.push(`compacted: ${p.result.compacted}`)
  }
  if (p.body) {
    lines.push('', p.body)
  }
  if (p.progress) {
    lines.push('', ...formatProgressLines(p.progress))
  }
  return lines.join('\n')
}

/**
 * Render the context block of a result or a progress snapshot.
 *
 * One spelling for every surface — the result file, the `task` answer, the
 * checkpoint report, and the approval request all print the same three lines —
 * so an orchestrator that reads one already knows how to read the rest. The
 * plugin's protocol fields are snake_case and this CLI's flattened result is
 * camelCase, so the printer accepts either spelling rather than making a caller
 * translate.
 * @param {object} source - result or progress object.
 * @returns {string[]} the lines that have a value.
 */
function formatContextLines(source) {
  const tokens = source.context_tokens ?? source.contextTokens
  const window = source.context_window ?? source.contextWindow
  const ratio = source.context_ratio ?? source.contextRatio
  const lines = []
  if (tokens !== undefined) lines.push(`context_tokens: ${tokens}`)
  if (window !== undefined) lines.push(`context_window: ${window}`)
  if (ratio !== undefined) lines.push(`context_ratio: ${ratio}`)
  return lines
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
 * Read an optional numeric frontmatter field.
 *
 * An absent field and an empty one mean the same thing here — no measurement —
 * so neither is read as `0`, which would claim a conversation is empty.
 * @param {Map<string, string>} fields - parsed frontmatter.
 * @param {string} key - field name.
 * @returns {number | undefined} the number, or undefined.
 */
function readNumberField(fields, key) {
  const raw = fields.get(key)
  if (raw === undefined || raw.trim() === '') return undefined
  return numberValue(Number(raw))
}

/**
 * Compute how full a context window is, when both figures are known.
 * @param {number | undefined} tokens - next-request estimate.
 * @param {number | undefined} window - context-window capacity.
 * @returns {number | undefined} a three-decimal fraction, or undefined.
 */
function contextRatio(tokens, window) {
  if (tokens === undefined || window === undefined || window <= 0) return undefined
  return Math.round((tokens / window) * 1000) / 1000
}

/**
 * Render the stream telemetry of a running turn.
 *
 * One line answers "is it still generating, and how much": the phase names what
 * the model call is doing, `last_chunk` says whether tokens are still arriving,
 * and the token counts show whether reasoning is running away. An older plugin
 * reports no `phase` at all and simply gets no line; a snapshot that carries
 * `phase` but no chunk timestamp prints `none`, which is the honest reading of
 * "no streamed chunk has been observed".
 * @param {object} progress - progress snapshot from the plugin.
 * @returns {string[]} one line when a phase is reported, otherwise none.
 */
function formatStreamLines(progress) {
  const phase = typeof progress.phase === 'string' ? progress.phase.trim() : ''
  if (phase === '') return []
  const chunkSec = numberValue(progress.last_stream_chunk_sec_ago)
  const parts = [
    `phase: ${phase}`,
    `last_chunk: ${chunkSec === undefined ? 'none' : `${chunkSec}s ago`}`,
  ]
  const reasoningTokens = numberValue(progress.turn_reasoning_tokens)
  if (reasoningTokens !== undefined) parts.push(`reasoning_tokens: ${reasoningTokens}`)
  const outputTokens = numberValue(progress.turn_output_tokens)
  if (outputTokens !== undefined) parts.push(`output_tokens: ${outputTokens}`)
  return [parts.join(', ')]
}

/**
 * Render the recent-tool trail of a running turn.
 *
 * Present only when the plugin reported calls: an older plugin omits the field
 * and gets no line rather than an empty one.
 * @param {object} progress - progress snapshot from the plugin.
 * @returns {string[]} one line when there is a chain to print, otherwise none.
 */
function formatRecentToolsLines(progress) {
  if (!Array.isArray(progress.recent_tools) || progress.recent_tools.length === 0) return []
  const chain = formatToolTrail(progress.recent_tools)
  return chain === '' ? [] : [`recent_tools: ${chain}`]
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
 * repeated reads as a retry loop worth cancelling. A malformed entry is dropped
 * so one bad field cannot hide the rest of the trail.
 * @param {readonly unknown[]} tools - `recent_tools` from a progress snapshot.
 * @returns {string} the chain, or an empty string when nothing is renderable.
 */
function formatToolTrail(tools) {
  const runs = []
  for (const tool of tools) {
    const label = formatToolLabel(tool)
    if (label === '') continue
    const previous = runs[runs.length - 1]
    if (previous !== undefined && previous.label === label) {
      previous.count += 1
    } else {
      runs.push({ label, count: 1 })
    }
  }
  return runs.map(run => (run.count > 1 ? `${run.label} x${run.count}` : run.label)).join(' -> ')
}

/**
 * Render one progress block as the lines every command prints.
 *
 * Shared by `task`, checkpoint reports, and approval requests so the same facts
 * read the same way wherever an orchestrator meets them.
 * @param {object} progress - progress snapshot from the plugin.
 * @returns {string[]} printable lines, starting with the `progress:` summary.
 */
function formatProgressLines(progress) {
  const lines = [
    `progress: ${progress.elapsed_sec}s elapsed, last sign of life ${progress.last_activity_sec_ago}s ago`,
    `session_id: ${progress.session_id ?? '(not created yet)'}`,
    `tool_calls: ${progress.tool_calls}${progress.last_tool ? ` (last: ${progress.last_tool})` : ''}`,
    ...formatStreamLines(progress),
    ...formatRecentToolsLines(progress),
    `window_sec: ${progress.window_sec}${progress.window_sec === 0 ? ' (unlimited)' : ''}`,
    `omitted_entries: ${progress.omitted_entries}`,
    ...formatContextLines(progress),
  ]
  if (progress.pending_approval) {
    const pending = progress.pending_approval
    lines.push(`pending_approval: ${pending.approval_id} (${pending.tool_name}${pending.reason ? `: ${pending.reason}` : ''})`)
  }
  const recent = Array.isArray(progress.recent) ? progress.recent : []
  if (recent.length === 0) {
    lines.push('recent: (nothing said yet)')
  } else {
    lines.push('recent:')
    for (const sample of recent) lines.push(`  [+${sample.at_sec}s] ${sample.text}`)
  }
  return lines
}

function formatResultText(parsed) {
  const lines = [
    `task_id: ${parsed.taskId}`,
    `status: ${parsed.status}`,
    `session_id: ${parsed.sessionId}`,
    `cwd: ${parsed.cwd}`,
    `duration_sec: ${parsed.durationSec}`,
    ...(parsed.error ? [`error: ${parsed.error}`] : []),
    ...formatContextLines(parsed),
    ...(parsed.compacted === undefined ? [] : [`compacted: ${parsed.compacted}`]),
    '',
    parsed.body,
  ]
  return lines.join('\n')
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
    throw new Error('--checkpoint and --wait-sec are the same option; pass only one of them')
  }
  if (primary !== undefined) return parsePositiveNumber(primary, '--checkpoint')
  if (alias !== undefined) return parsePositiveNumber(alias, '--wait-sec')
  return DEFAULT_CHECKPOINT_SEC
}

/**
 * Read a result file into the shape the commands print.
 * @param {string} raw - complete result file contents.
 * @param {{taskId: string, cwd: string}} fallback - values for a field the file omits.
 * @returns {object} the printed result.
 */
function parseResultFile(raw, fallback) {
  const { fields, body } = parseFrontmatter(raw)
  const contextTokens = readNumberField(fields, 'context_tokens')
  const contextWindow = readNumberField(fields, 'context_window')
  const storedRatio = readNumberField(fields, 'context_ratio')
  const ratio = storedRatio ?? contextRatio(contextTokens, contextWindow)
  const compacted = fields.get('compacted')
  return {
    taskId: fields.get('task_id') ?? fallback.taskId,
    status: fields.get('status') ?? 'error',
    sessionId: fields.get('session_id') ?? '',
    cwd: fields.get('cwd') ?? fallback.cwd,
    durationSec: Number(fields.get('duration_sec') ?? '0'),
    ...(fields.get('error') ? { error: fields.get('error') } : {}),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(ratio === undefined ? {} : { contextRatio: ratio }),
    ...(compacted === 'true' ? { compacted: true } : compacted === 'false' ? { compacted: false } : {}),
    body,
  }
}

/**
 * Read a finished task out of a `task` query answer.
 *
 * Used when the result file cannot be read back — it was archived, or the
 * worker published it between this CLI's deadline and its query — because the
 * answer already carries the same fields and body.
 * @param {object} check - answer returned by {@link runQuery}.
 * @param {string} taskId - task the answer reports on.
 * @param {string} fallbackCwd - directory when the answer carries none.
 * @returns {object} the printed result.
 */
function resultFromQuery(check, taskId, fallbackCwd) {
  const payload = check.payload ?? {}
  const result = payload.result ?? {}
  const contextTokens = numberValue(result.context_tokens)
  const contextWindow = numberValue(result.context_window)
  const ratio = numberValue(result.context_ratio) ?? contextRatio(contextTokens, contextWindow)
  return {
    taskId,
    status: result.status ?? 'error',
    sessionId: result.session_id ?? '',
    cwd: result.cwd ?? fallbackCwd,
    durationSec: Number(result.duration_sec ?? 0),
    ...(result.error ? { error: result.error } : {}),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(ratio === undefined ? {} : { contextRatio: ratio }),
    ...(typeof result.compacted === 'boolean' ? { compacted: result.compacted } : {}),
    body: payload.body ?? '',
  }
}

/**
 * Print one task result and archive it when asked.
 * @param {string} dir - inbox directory.
 * @param {string} taskId - task the result answers.
 * @param {object} parsed - result to print.
 * @param {boolean} archive - move the result file into `<dir>/archive/` once read.
 * @param {boolean} json - emit JSON instead of text.
 * @returns {Promise<number>} exit code: 0 for `done`, 1 for `error`.
 */
async function emitResult(dir, taskId, parsed, archive, json) {
  if (json) {
    console.log(JSON.stringify(parsed, null, 2))
  } else {
    console.log(formatResultText(parsed))
  }
  // The result has been printed in full, so this consumer is the side that
  // knows it may be cleaned up. A result that only came from the query answer
  // has no file any more; archiving an absent file is a no-op.
  if (archive) await archiveFile(dir, `result-${taskId}.md`)
  return parsed.status === 'done' ? 0 : 1
}

/**
 * Wait one checkpoint for a result, then ask the worker how the task is doing.
 *
 * The wait is deliberately not a deadline for the task: when it expires the
 * task keeps running and this function returns the newest progress instead of
 * cancelling anything. The caller decides what to do with it.
 * @param {string} dir - inbox directory.
 * @param {string} taskId - task to wait for.
 * @param {number} checkpointSec - how long to block before asking for progress.
 * @param {number} probeMs - answer wait budget for the query.
 * @param {boolean} archive - move the answer into `<dir>/archive/` once read.
 * @returns {Promise<object>} one of `result`, `finished`, `checkpoint`,
 *   `approval`, `question`, `error`.
 */
async function awaitTaskOutcome(dir, taskId, checkpointSec, probeMs, archive) {
  const wait = await waitForTaskEvent(dir, taskId, Math.round(checkpointSec * 1000))
  if (wait !== undefined && wait.kind === 'result') return { kind: 'result', raw: wait.raw }
  // A pending permission ends the wait immediately: the task cannot finish
  // until it is answered, and making the orchestrator sit out a checkpoint to
  // learn that would waste the whole point of the channel.
  if (wait !== undefined && wait.kind === 'approval') {
    return { kind: 'approval', approval: wait.approval, approvalId: wait.approvalId, raw: wait.raw }
  }
  // A pending question is the same kind of block: `ask_user_question`, a plan
  // review, or an approval intent is waiting for a decision only the
  // orchestrator can make.
  if (wait !== undefined && wait.kind === 'question') {
    return { kind: 'question', question: wait.question, questionId: wait.questionId, raw: wait.raw }
  }

  // The checkpoint expired: the task is still going. One `task` query answers
  // what happened in the window we just waited through, and costs no model turn.
  const check = await runQuery(dir, 'task', taskId, probeMs, {
    archive,
    progressLimit: 10,
    progressWindowSec: Math.ceil(checkpointSec),
  })
  const state = check.ok && check.payload ? check.payload.state : 'unreachable'

  if (check.ok && state === 'finished') {
    // Finished inside the race between the wait deadline and this query: the
    // result file may not be written yet (or was already archived), so fall back
    // to the fields and body the answer itself carries.
    const late = await tryReadFile(join(dir, `result-${taskId}.md`))
    return { kind: 'finished', check, raw: late }
  }
  if (check.ok && (state === 'running' || state === 'queued')) {
    return { kind: 'checkpoint', check }
  }
  return {
    kind: 'error',
    check,
    state,
    error: check.ok
      ? `dsh-task-inbox reports state ${JSON.stringify(state)} for task ${taskId} in ${dir};`
        + ' its result was never published, so the dispatch may have been lost.'
      : check.error ?? `No answer from dsh-task-inbox for task ${taskId} in ${dir}.`,
  }
}

/**
 * Print a checkpoint report and return its exit code.
 *
 * The task was not touched. Everything here exists so the orchestrator can
 * judge the progress itself: elapsed time, time since the last sign of life,
 * how many tools ran, and the recent assistant text.
 * @param {object} check - answer returned by {@link runQuery}.
 * @param {{dir: string, taskId: string, checkpointSec: number, json: boolean}} context - command context.
 * @returns {number} always 3, the checkpoint exit code.
 */
function reportCheckpoint(check, context) {
  const { dir, taskId, checkpointSec, json } = context
  const payload = check.payload ?? {}
  const state = payload.state ?? 'unknown'
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      checkpoint: true,
      stage: 'checkpoint',
      taskId,
      dir,
      checkpointSec,
      state,
      progress: payload.progress ?? null,
      queryId: check.queryId,
      target: check.target,
      worstCaseMs: check.worstCaseMs,
    }, null, 2))
    return 3
  }
  console.log([
    `checkpoint: waited ${checkpointSec}s for result-${taskId}.md; the task is still ${state}.`,
    'It was NOT interrupted. This report is the progress of the window just watched.',
    '',
    formatTaskQueryText(check),
    '',
    'next:',
    `  dsh-inbox.mjs wait ${taskId} --checkpoint ${checkpointSec}    # keep waiting, task untouched`,
    `  dsh-inbox.mjs cancel ${taskId} --reason "..."                 # stop it if this progress is wrong`,
  ].join('\n'))
  return 3
}

/**
 * Print one pending approval and return its exit code.
 *
 * The request already carries the running task's progress, so this report needs
 * no extra query: the orchestrator sees what the turn was doing, which tool is
 * asking, and the arguments that triggered the question. The next commands are
 * printed verbatim so a human or a model can act without looking up the CLI.
 * @param {object} outcome - the approval wait outcome.
 * @param {object} context - command context.
 * @returns {number} always 4, the approval exit code.
 */
function reportApproval(outcome, context) {
  const { taskId, checkpointSec, json } = context
  const approval = outcome.approval
  const approvalId = approval.approvalId || outcome.approvalId
  const progress = approval.progress ?? null
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      approvalRequired: true,
      stage: 'approval',
      taskId: approval.taskId || taskId,
      approvalId,
      approval,
      progress,
    }, null, 2))
    return 4
  }
  const lines = [
    `approval required: ${approvalId}`,
    `task_id: ${approval.taskId || taskId}`,
    `session_id: ${approval.sessionId || '(unknown)'}`,
    `tool_name: ${approval.toolName || '(unknown)'}`,
  ]
  if (approval.callId) lines.push(`call_id: ${approval.callId}`)
  if (approval.reason) lines.push(`reason: ${approval.reason}`)
  if (approval.displayReason && approval.displayReason !== approval.reason) {
    lines.push(`display_reason: ${approval.displayReason}`)
  }
  if (approval.toolArguments !== undefined) {
    lines.push('tool_arguments:', approval.toolArguments)
  }
  if (progress) {
    lines.push('', ...formatProgressLines(progress))
  } else {
    lines.push('', 'progress: (not reported)')
  }
  lines.push(
    '',
    'next:',
    `  dsh-inbox.mjs approve ${approvalId} --wait --checkpoint ${checkpointSec}`,
    `  dsh-inbox.mjs reject ${approvalId} --wait --checkpoint ${checkpointSec} --reason "..."`,
    `  dsh-inbox.mjs cancel ${approval.taskId || taskId} --reason "..."`,
  )
  console.log(lines.join('\n'))
  return 4
}

/**
 * Render one question's presentation so the orchestrator can answer it.
 *
 * Every field the model asked for is printed: the id the answer must echo, the
 * question, its detail and options, whether several options may be selected,
 * and any intent (a plan review or an approval card) that changes how the
 * answer should be read. Nothing here is invented from order.
 * @param {object} question - one question from the request body.
 * @returns {string[]} printable lines.
 */
function formatQuestionItem(question) {
  const id = typeof question.id === 'string' ? question.id : '(missing id)'
  const lines = [`  [${id}]`]
  if (typeof question.header === 'string' && question.header !== '') lines.push(`    header: ${question.header}`)
  lines.push(`    question: ${typeof question.question === 'string' ? question.question : '(missing)'}`)
  if (typeof question.detail === 'string' && question.detail !== '') {
    lines.push('    detail:')
    for (const line of question.detail.split('\n')) lines.push(`      ${line}`)
  }
  if (typeof question.multiSelect === 'boolean') lines.push(`    multi_select: ${question.multiSelect}`)
  const options = Array.isArray(question.options) ? question.options : []
  if (options.length > 0) {
    lines.push('    options:')
    for (const option of options) {
      if (!option || typeof option !== 'object') continue
      const label = typeof option.label === 'string' ? option.label : '(unlabeled)'
      const description = typeof option.description === 'string' && option.description !== ''
        ? ` — ${option.description}`
        : ''
      lines.push(`      - ${label}${description}`)
    }
  }
  const intent = question.intent
  if (intent && typeof intent === 'object' && typeof intent.kind === 'string') {
    const actions = []
    if (typeof intent.approve === 'string') actions.push(`approve: ${intent.approve}`)
    if (typeof intent.reject === 'string') actions.push(`reject: ${intent.reject}`)
    if (typeof intent.always === 'string') actions.push(`always: ${intent.always}`)
    lines.push(`    intent: ${intent.kind}${actions.length === 0 ? '' : ` (${actions.join(', ')})`}`)
  }
  return lines
}

/**
 * Print one pending question and return its exit code.
 *
 * The request already carries the running task's progress, so this report needs
 * no extra query: the orchestrator sees what the turn was doing and the whole
 * batch it must answer. The next commands are printed verbatim so a human or a
 * model can act without looking up the CLI.
 * @param {object} outcome - the question wait outcome.
 * @param {object} context - command context.
 * @returns {number} always 5, the question exit code.
 */
function reportQuestion(outcome, context) {
  const { taskId, checkpointSec, json } = context
  const question = outcome.question
  const questionId = question.questionId || outcome.questionId
  const progress = question.progress ?? null
  const questions = Array.isArray(question.questions) ? question.questions : []
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      questionRequired: true,
      stage: 'question',
      taskId: question.taskId || taskId,
      questionId,
      timed: question.timed === true,
      question,
      questions,
      progress,
    }, null, 2))
    return 5
  }
  const lines = [
    `question required: ${questionId}`,
    `task_id: ${question.taskId || taskId}`,
    `session_id: ${question.sessionId || '(unknown)'}`,
    `timed: ${question.timed === true}`,
    `question_count: ${questions.length}`,
  ]
  if (question.callId) lines.push(`call_id: ${question.callId}`)
  if (question.intent) lines.push(`intent: ${question.intent}`)
  lines.push('questions:')
  if (questions.length === 0) {
    lines.push('  (the request carried no readable questions)')
  } else {
    for (const item of questions) lines.push(...formatQuestionItem(item))
  }
  if (progress) {
    lines.push('', ...formatProgressLines(progress))
  } else {
    lines.push('', 'progress: (not reported)')
  }
  lines.push(
    '',
    'next:',
    `  dsh-inbox.mjs answer ${questionId} --select "<label>" --wait --checkpoint ${checkpointSec}`,
    `  dsh-inbox.mjs answer ${questionId} --answers-file answers.json --wait --checkpoint ${checkpointSec}`,
    `  dsh-inbox.mjs answer ${questionId} --skip --wait --checkpoint ${checkpointSec}`,
    `  dsh-inbox.mjs answer ${questionId} --cancel --reason "..." --wait --checkpoint ${checkpointSec}`,
    `  dsh-inbox.mjs cancel ${question.taskId || taskId} --reason "..."`,
  )
  console.log(lines.join('\n'))
  return 5
}

/**
 * Print the outcome of one checkpoint wait.
 * @param {object} outcome - value returned by {@link awaitTaskOutcome}.
 * @param {object} context - command context.
 * @param {string} context.dir - inbox directory.
 * @param {string} context.taskId - task the wait named.
 * @param {number} context.checkpointSec - checkpoint length in seconds.
 * @param {string} context.fallbackCwd - directory to print when a result omits it.
 * @param {boolean} context.archive - move read files into `<dir>/archive/`.
 * @param {boolean} context.json - emit JSON instead of text.
 * @returns {Promise<number>} exit code: 0 done, 1 error, 2 query failed,
 *   3 checkpoint, 4 approval, 5 question.
 */
async function reportAwaitOutcome(outcome, context) {
  const { dir, taskId, fallbackCwd, archive, json } = context
  if (outcome.kind === 'result') {
    return emitResult(dir, taskId, parseResultFile(outcome.raw, { taskId, cwd: fallbackCwd }), archive, json)
  }
  if (outcome.kind === 'finished') {
    const parsed = outcome.raw === undefined
      ? resultFromQuery(outcome.check, taskId, fallbackCwd)
      : parseResultFile(outcome.raw, { taskId, cwd: fallbackCwd })
    return emitResult(dir, taskId, parsed, archive, json)
  }
  if (outcome.kind === 'approval') {
    return reportApproval(outcome, { taskId, checkpointSec: context.checkpointSec, json })
  }
  if (outcome.kind === 'question') {
    return reportQuestion(outcome, { taskId, checkpointSec: context.checkpointSec, json })
  }
  if (outcome.kind === 'checkpoint') {
    return reportCheckpoint(outcome.check, {
      dir,
      taskId,
      checkpointSec: context.checkpointSec,
      json,
    })
  }
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      checkpoint: true,
      stage: 'checkpoint',
      taskId,
      dir,
      checkpointSec: context.checkpointSec,
      state: outcome.state,
      error: outcome.error,
    }, null, 2))
  } else {
    console.error(outcome.error)
  }
  return 2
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
    '  session <session-id>   Show one conversation\'s live state and context level',
    '  task <task-id>         Query the state (and result) of a dispatched task',
    '  wait <task-id>         Wait for the result; at the checkpoint, report progress instead',
    '  cancel <task-id>       Ask the worker to abandon a queued or running task',
    '  approve <approval-id>  Allow the permission a blocked task is waiting on',
    '  reject <approval-id>   Deny it; the task continues without that operation',
    '  answer <question-id>   Answer a user question or plan review a blocked task is waiting on',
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
    'Wait options:',
    '  --checkpoint <sec>     Seconds to block before reporting progress (default: 300)',
    '                         Expiry never interrupts the task; it reports progress and exits 3.',
    '  --wait-sec <sec>       Alias of --checkpoint',
    '',
    'Dispatch options:',
    '  --cwd <abs-path>       Absolute working directory for the worker (required)',
    '  --mode <mode>          read-only (default), edit, or full-access',
    '  --session <id>         Continue an existing DSH conversation; omit for a new one',
    '  --compact              Compact that conversation before the task starts',
    '                         (requires --session; fails when no compaction backend is mounted)',
    '  --task-id <id>         Explicit task id (default: auto-generated)',
    '  --body <text>          Task instructions (or pass --body-file / pipe via stdin)',
    '  --body-file <path>     Read task instructions from a UTF-8 file',
    '  --no-probe             Skip the initial status liveness check',
    '  --no-wait              Publish the task and exit immediately without waiting',
    '  --checkpoint <sec>     Seconds to block before reporting progress (default: 300)',
    '  --wait-sec <sec>       Alias of --checkpoint',
    '',
    'Cancel options:',
    '  --reason <text>        Why the task is abandoned, recorded in the request',
    '  --timeout <sec>        Ack wait cap in seconds (default: worst_case_ms + 60)',
    '',
    'Approve / reject options:',
    '  --reason <text>        Why this decision was made (recorded on the decision)',
    '  --timeout <sec>        Ack wait cap in seconds (default: worst_case_ms + 60)',
    '  --wait                 After the decision is accepted, keep waiting for the task result',
    '  --checkpoint <sec>     Checkpoint for that follow-up wait (default: 300)',
    '  --wait-sec <sec>       Alias of --checkpoint',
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
    '  --timeout <sec>        Ack wait cap in seconds (default: worst_case_ms + 60)',
    '  --wait                 After the answer is accepted, keep waiting for the task result',
    '  --checkpoint <sec>     Checkpoint for that follow-up wait (default: 300)',
    '  --wait-sec <sec>       Alias of --checkpoint',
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
 * Probe one conversation's live state and context level.
 *
 * The question is read-only and answered from the session's own log, so it is
 * safe to ask about a conversation nobody is using: the worker does not wake a
 * cold session to measure it. The id is passed through verbatim because it never
 * becomes part of a file name — only the query file's own generated id does.
 * @param {string[]} argv - arguments after the `session` subcommand.
 * @returns {Promise<number>} exit code: 0 answered, 2 query failed.
 */
async function cmdSession(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      'probe-ms': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  })
  const target = positionals[0]?.trim() ?? ''
  if (target === '') {
    throw new Error('session command requires a <session-id>')
  }
  const dir = values.dir?.trim() || defaultInboxDir()
  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const res = await runQuery(dir, 'session', target, probeMs, { archive: shouldArchive(values) })
  if (values.json) {
    console.log(JSON.stringify(res, null, 2))
  } else if (res.ok) {
    console.log(formatSessionText(res))
  } else {
    console.error(res.error ?? 'session query failed')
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
      compact: { type: 'boolean', default: false },
      checkpoint: { type: 'string' },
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

  // A new conversation has no history to compact, so asking for one without
  // naming the conversation is a usage error rather than a task that fails
  // later: nothing is written, and the fix is on the command line.
  if (values.compact && sessionId === '') {
    throw new Error('--compact requires --session <session-id>: a new conversation has no history to compact')
  }

  // Validated before anything is written, so a bad flag leaves no task file.
  const checkpointSec = parseCheckpointSec(values)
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
    // Written only when asked for, so a dispatch that predates this flag
    // produces exactly the file it always did.
    ...(values.compact ? ['compact: true'] : []),
    '---',
    '',
    body,
    '',
  ].join('\n')

  const taskPath = await atomicWrite(dir, `task-${taskId}.md`, frontmatter)

  if (values['no-wait']) {
    const out = { ok: true, dispatched: true, taskId, taskPath, dir, ...(values.compact ? { compact: true } : {}) }
    if (values.json) {
      console.log(JSON.stringify(out, null, 2))
    } else {
      console.log(`dispatched: ${taskId}${values.compact ? ' (compact: true)' : ''}\npath: ${taskPath}`)
    }
    return 0
  }

  const outcome = await awaitTaskOutcome(dir, taskId, checkpointSec, probeMs, archive)
  return reportAwaitOutcome(outcome, {
    dir,
    taskId,
    checkpointSec,
    fallbackCwd: cwd,
    archive,
    json: values.json,
  })
}

/**
 * Wait for an already-dispatched task without dispatching anything again.
 *
 * The counterpart to `dispatch --no-wait`: the task file is already in the
 * inbox, and this only blocks for its result. A checkpoint expiry reports the
 * last window's progress and leaves the task running.
 * @param {string[]} argv - arguments after the `wait` subcommand.
 * @returns {Promise<number>} exit code: 0 done, 1 error, 2 query failed,
 *   3 checkpoint, 4 approval, 5 question.
 */
async function cmdWait(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      checkpoint: { type: 'string' },
      'wait-sec': { type: 'string' },
      'probe-ms': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  })

  // The target becomes part of a file name, so it is validated before anything
  // is read or written for it.
  const target = positionals[0]?.trim() ?? ''
  if (!isFileId(target)) {
    throw new Error(`wait command requires a valid <task-id>, got ${JSON.stringify(target)}`)
  }

  const dir = values.dir?.trim() || defaultInboxDir()
  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const checkpointSec = parseCheckpointSec(values)
  const archive = shouldArchive(values)

  const outcome = await awaitTaskOutcome(dir, target, checkpointSec, probeMs, archive)
  return reportAwaitOutcome(outcome, {
    dir,
    taskId: target,
    checkpointSec,
    fallbackCwd: '',
    archive,
    json: values.json,
  })
}

/**
 * Ask the worker to abandon one task.
 *
 * The request is one file and the answer one ack file: the worker decides
 * whether the target was still queued, already running, finished, or never
 * seen. The ack wait is bounded by the `worst_case_ms` the liveness probe
 * reported plus a grace for the round trip, because a running turn still has to
 * notice the stop before its own result file appears.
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
    : (probe.worstCaseMs / 1000) + DEFAULT_CANCEL_ACK_GRACE_SEC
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

/**
 * Print one approval acknowledgement.
 * @param {object} ack - acknowledgement read from disk.
 * @returns {string} printable text.
 */
function formatApprovalText(ack) {
  return [
    `approval_id: ${ack.approvalId}`,
    `task_id: ${ack.taskId || '(unknown)'}`,
    `decision: ${ack.decision}`,
    `outcome: ${ack.outcome}`,
  ].join('\n')
}

/**
 * Answer one pending approval and optionally keep waiting for the task.
 *
 * The decision is one file and the receipt one file. `--wait` is what makes the
 * whole channel useful: `approve <id> --wait` grants the permission and goes
 * straight back to waiting for the task's result, so the orchestrator never has
 * to issue a second `wait` and never misses a second approval that arrives in
 * between (it exits 4 again).
 * @param {string[]} argv - arguments after the `approve` or `reject` subcommand.
 * @param {'allow' | 'reject'} decision - what the command decided.
 * @returns {Promise<number>} exit code: 0 receipt accepted, 1 refused/failed,
 *   2 worker unreachable, 3 no receipt before the deadline, 4 another approval,
 *   5 another question, or 3 a checkpoint from the follow-up wait.
 */
async function cmdApproval(argv, decision) {
  const command = decision === 'allow' ? 'approve' : 'reject'
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      reason: { type: 'string' },
      timeout: { type: 'string' },
      'probe-ms': { type: 'string' },
      wait: { type: 'boolean', default: false },
      checkpoint: { type: 'string' },
      'wait-sec': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  })

  // The id names three files, so it is validated before the probe writes
  // anything into the inbox.
  const approvalId = positionals[0]?.trim() ?? ''
  if (!isApprovalId(approvalId)) {
    throw new Error(`${command} command requires a valid <approval-id>`
      + ` (not starting with decision- or ack-), got ${JSON.stringify(approvalId)}`)
  }

  const dir = values.dir?.trim() || defaultInboxDir()
  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const checkpointSec = parseCheckpointSec(values)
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

  // The pending request names the task; echoing it in the decision lets the
  // worker acknowledge a decision whose approval has already expired.
  const pendingRaw = await tryReadFile(join(dir, `approval-${approvalId}.md`))
  const pending = pendingRaw === undefined ? undefined : parseApprovalFile(pendingRaw, approvalId)

  const request = [
    '---',
    `approval_id: ${JSON.stringify(approvalId)}`,
    `decision: ${JSON.stringify(decision)}`,
    ...(pending && pending.taskId ? [`task_id: ${JSON.stringify(pending.taskId)}`] : []),
    ...(values.reason === undefined ? [] : [`reason: ${JSON.stringify(values.reason)}`]),
    '---',
    '',
  ].join('\n')
  await atomicWrite(dir, `approval-decision-${approvalId}.md`, request)

  const waitSec = values.timeout !== undefined
    ? parsePositiveNumber(values.timeout, '--timeout')
    : (probe.worstCaseMs / 1000) + DEFAULT_APPROVAL_ACK_GRACE_SEC
  const ackName = `approval-ack-${approvalId}.md`
  const rawAck = await waitForFile(dir, ackName, Math.round(waitSec * 1000))
  if (rawAck === undefined) {
    const message = `Timed out waiting ${waitSec}s for ${ackName} (the worker may still apply the decision).`
    if (values.json) {
      console.log(JSON.stringify({ ok: false, stage: 'wait', approvalId, decision, error: message }, null, 2))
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
    // A hand-written ack may carry prose below the fence; the decision was still
    // acknowledged, so report its outcome instead of failing on the body.
    payload = null
  }
  const ok = fields.get('ok') === 'true'
  const outcomeRaw = fields.get('outcome')
    || (payload && typeof payload === 'object' && typeof payload.outcome === 'string' ? payload.outcome : '')
  const outcome = APPROVAL_OUTCOMES.has(outcomeRaw) ? outcomeRaw : 'unknown'
  const worstCaseMs = Number(fields.get('worst_case_ms') ?? '0')
  const ackError = fields.get('error')
    || (payload && typeof payload === 'object' && typeof payload.error === 'string' ? payload.error : undefined)
  const taskId = fields.get('task_id') || (pending && pending.taskId) || ''
  const ack = {
    ok,
    approvalId: fields.get('approval_id') || approvalId,
    taskId,
    decision,
    outcome,
    worstCaseMs: Number.isFinite(worstCaseMs) ? worstCaseMs : 0,
    ...(ackError ? { error: ackError } : {}),
    fields: Object.fromEntries(fields),
    body,
  }

  if (archive) await archiveFile(dir, ackName)

  const continues = ok && (outcome === 'allowed' || outcome === 'rejected') && taskId !== ''
  if (!values.wait || !continues) {
    if (values.json) {
      console.log(JSON.stringify(ack, null, 2))
    } else {
      console.log(formatApprovalText(ack))
      if (!ok) console.error(`error: ${ack.error ?? `${command} request failed`}`)
    }
    return ok ? 0 : 1
  }

  // Text mode gets one line of context before the task output; JSON mode prints
  // only the final payload, so a parser sees exactly one document.
  if (!values.json) console.log(`approval ${outcome} for task ${taskId}; continuing to wait for its result...`)
  const outcomeWait = await awaitTaskOutcome(dir, taskId, checkpointSec, probeMs, archive)
  return reportAwaitOutcome(outcomeWait, {
    dir,
    taskId,
    checkpointSec,
    fallbackCwd: '',
    archive,
    json: values.json,
  })
}

/**
 * Read one answer batch out of JSON text.
 *
 * Accepts both shapes a caller is likely to have: the bare array of answer
 * items, and the `{"answers":[...]}` object this plugin writes into an answer
 * file. Each item is checked before anything reaches the inbox, so a typo is a
 * usage error rather than a refusal round trip.
 * @param {string} text - JSON text.
 * @param {string} source - flag name used in the failure message.
 * @returns {object[]} the answer items.
 */
function parseAnswersJson(text, source) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${source} is not valid JSON`)
  }
  const batch = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray(parsed.answers) ? parsed.answers : undefined)
  if (batch === undefined) {
    throw new Error(`${source} must be a JSON array of answers or an object with an "answers" array`)
  }
  for (const [index, item] of batch.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${source} answers[${index}] must be an object`)
    }
    if (typeof item.id !== 'string' || item.id === '') {
      throw new Error(`${source} answers[${index}].id must be a non-empty string`)
    }
    if (!Array.isArray(item.selected) || item.selected.some(label => typeof label !== 'string')) {
      throw new Error(`${source} answers[${index}].selected must be an array of strings`)
    }
    if (item.custom !== undefined && typeof item.custom !== 'string') {
      throw new Error(`${source} answers[${index}].custom must be a string when present`)
    }
  }
  return batch
}

/**
 * Print one question acknowledgement.
 * @param {object} ack - acknowledgement read from disk.
 * @returns {string} printable text.
 */
function formatQuestionAnswerText(ack) {
  return [
    `question_id: ${ack.questionId}`,
    `task_id: ${ack.taskId || '(unknown)'}`,
    `action: ${ack.action}`,
    `outcome: ${ack.outcome}`,
  ].join('\n')
}

/**
 * Answer one pending question and optionally keep waiting for the task.
 *
 * The answer is one file and the receipt one file. `--wait` is what makes the
 * whole channel useful: `answer <id> --wait` submits the batch and goes straight
 * back to waiting for the task's result, so the orchestrator never has to issue
 * a second `wait` and never misses a second question that arrives in between (it
 * exits 5 again).
 *
 * Three ways to build the batch: the complete JSON (a file or inline), the
 * single-question convenience flags (`--select` / `--custom` / `--skip`), or a
 * withdrawal (`--cancel`). The convenience flags read `question-<id>.md` to
 * learn the one question's id, and refuse rather than guess when the request
 * holds anything other than exactly one question.
 * @param {string[]} argv - arguments after the `answer` subcommand.
 * @returns {Promise<number>} exit code: 0 receipt accepted, 1 refused/failed,
 *   2 worker unreachable, 3 no receipt before the deadline, 4 another approval,
 *   5 another question, or 3 a checkpoint from the follow-up wait. An invalid
 *   batch is refused with 1 while the pending question stays answerable.
 */
async function cmdAnswer(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      'answers-json': { type: 'string' },
      'answers-file': { type: 'string' },
      select: { type: 'string', multiple: true, default: [] },
      custom: { type: 'string' },
      skip: { type: 'boolean', default: false },
      cancel: { type: 'boolean', default: false },
      reason: { type: 'string' },
      timeout: { type: 'string' },
      'probe-ms': { type: 'string' },
      wait: { type: 'boolean', default: false },
      checkpoint: { type: 'string' },
      'wait-sec': { type: 'string' },
      archive: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  })

  // The id names three files, so it is validated before the probe writes
  // anything into the inbox.
  const questionId = positionals[0]?.trim() ?? ''
  if (!isQuestionId(questionId)) {
    throw new Error(`answer command requires a valid <question-id>`
      + ` (not starting with answer- or ack-), got ${JSON.stringify(questionId)}`)
  }

  const structured = values['answers-json'] !== undefined || values['answers-file'] !== undefined
  const convenience = values.skip || values.select.length > 0 || values.custom !== undefined
  if (values['answers-json'] !== undefined && values['answers-file'] !== undefined) {
    throw new Error('--answers-json and --answers-file are two ways to pass the same batch; choose one')
  }
  if (values.cancel && (structured || convenience)) {
    throw new Error('--cancel withdraws the question; it cannot be combined with answers, --select, --custom, or --skip')
  }
  if (!values.cancel && structured && convenience) {
    throw new Error('pass a complete batch (--answers-json/--answers-file) or single-question flags, not both')
  }
  if (values.skip && (values.select.length > 0 || values.custom !== undefined)) {
    throw new Error('--skip means selected [] with no custom answer; it cannot be combined with --select or --custom')
  }
  if (!values.cancel && !structured && !convenience) {
    throw new Error('answer needs --answers-json, --answers-file, --select/--custom/--skip, or --cancel')
  }

  const dir = values.dir?.trim() || defaultInboxDir()
  const probeMs = values['probe-ms'] ? parsePositiveNumber(values['probe-ms'], '--probe-ms') : DEFAULT_PROBE_MS
  const checkpointSec = parseCheckpointSec(values)
  const archive = shouldArchive(values)

  // The pending file names the task and, for convenience flags, supplies the
  // one question id the answer item must echo.
  const pendingRaw = await tryReadFile(join(dir, `question-${questionId}.md`))
  const pending = pendingRaw === undefined ? undefined : parseQuestionFile(pendingRaw, questionId)

  let answers
  if (values.cancel) {
    answers = undefined
  } else if (values['answers-json'] !== undefined) {
    answers = parseAnswersJson(values['answers-json'], '--answers-json')
  } else if (values['answers-file'] !== undefined) {
    answers = parseAnswersJson(await readFile(values['answers-file'], 'utf8'), '--answers-file')
  } else {
    if (pending === undefined) {
      throw new Error(`no pending question-${questionId}.md in ${dir}; either answer a live question`
        + ' or pass the complete batch with --answers-json/--answers-file')
    }
    if (pending.questions.length !== 1) {
      throw new Error(`the single-question flags need a request with exactly one question,`
        + ` but ${questionId} has ${pending.questions.length}; use --answers-json or --answers-file`)
    }
    const item = pending.questions[0]
    const itemId = item && typeof item.id === 'string' ? item.id : ''
    if (itemId === '') {
      throw new Error(`the pending question-${questionId}.md carries no readable question id; use --answers-json`)
    }
    answers = [{
      id: itemId,
      selected: values.skip ? [] : [...values.select],
      ...(values.skip || values.custom === undefined ? {} : { custom: values.custom }),
    }]
  }

  const probe = await probeWorker(dir, probeMs, archive)
  if (!probe.ok) {
    if (values.json) {
      console.log(JSON.stringify({ ok: false, stage: 'probe', error: probe.error, dir }, null, 2))
    } else {
      console.error(probe.error)
    }
    return 2
  }

  const action = values.cancel ? 'cancel' : 'answer'
  const requestLines = [
    '---',
    `question_id: ${JSON.stringify(questionId)}`,
    `action: ${JSON.stringify(action)}`,
    ...(pending && pending.taskId ? [`task_id: ${JSON.stringify(pending.taskId)}`] : []),
    ...(values.cancel && values.reason !== undefined ? [`reason: ${JSON.stringify(values.reason)}`] : []),
    '---',
    '',
  ]
  if (answers !== undefined) requestLines.push(JSON.stringify({ answers }, null, 2), '')
  await atomicWrite(dir, `question-answer-${questionId}.md`, requestLines.join('\n'))

  const waitSec = values.timeout !== undefined
    ? parsePositiveNumber(values.timeout, '--timeout')
    : (probe.worstCaseMs / 1000) + DEFAULT_QUESTION_ACK_GRACE_SEC
  const ackName = `question-ack-${questionId}.md`
  const rawAck = await waitForFile(dir, ackName, Math.round(waitSec * 1000))
  if (rawAck === undefined) {
    const message = `Timed out waiting ${waitSec}s for ${ackName} (the worker may still apply the answer).`
    if (values.json) {
      console.log(JSON.stringify({ ok: false, stage: 'wait', questionId, action, error: message }, null, 2))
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
    // A hand-written ack may carry prose below the fence; the answer was still
    // acknowledged, so report its outcome instead of failing on the body.
    payload = null
  }
  const ok = fields.get('ok') === 'true'
  const outcomeRaw = fields.get('outcome')
    || (payload && typeof payload === 'object' && typeof payload.outcome === 'string' ? payload.outcome : '')
  const outcome = QUESTION_OUTCOMES.has(outcomeRaw) ? outcomeRaw : 'unknown'
  const worstCaseMs = Number(fields.get('worst_case_ms') ?? '0')
  const ackError = fields.get('error')
    || (payload && typeof payload === 'object' && typeof payload.error === 'string' ? payload.error : undefined)
  const taskId = fields.get('task_id') || (pending && pending.taskId) || ''
  const ack = {
    ok,
    questionId: fields.get('question_id') || questionId,
    taskId,
    action,
    outcome,
    worstCaseMs: Number.isFinite(worstCaseMs) ? worstCaseMs : 0,
    ...(ackError ? { error: ackError } : {}),
    fields: Object.fromEntries(fields),
    body,
  }

  if (archive) await archiveFile(dir, ackName)

  const continues = ok && taskId !== ''
  if (!values.wait || !continues) {
    if (values.json) {
      console.log(JSON.stringify(ack, null, 2))
    } else {
      console.log(formatQuestionAnswerText(ack))
      if (!ok) {
        console.error(`error: ${ack.error ?? 'answer request failed'}`)
        if (action === 'answer') {
          console.error('the question is still pending; correct the answers and answer it again')
        }
      }
    }
    return ok ? 0 : 1
  }

  // Text mode gets one line of context before the task output; JSON mode prints
  // only the final payload, so a parser sees exactly one document.
  if (!values.json) console.log(`question ${outcome} for task ${taskId}; continuing to wait for its result...`)
  const outcomeWait = await awaitTaskOutcome(dir, taskId, checkpointSec, probeMs, archive)
  return reportAwaitOutcome(outcomeWait, {
    dir,
    taskId,
    checkpointSec,
    fallbackCwd: '',
    archive,
    json: values.json,
  })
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
