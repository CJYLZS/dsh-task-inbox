/**
 * The worker: one directory, one queue, one task at a time.
 *
 * Everything that decides *whether* a task runs lives here, and everything that
 * decides *where* it runs lives in `dispatch.ts`. Keeping them apart is what
 * makes the routing rule testable: this module can be driven with a fake
 * directory and a fake port.
 *
 * The same scan also answers queries. A query never joins the task queue: it is
 * a read of this worker's own state, so it must not wait behind a task that may
 * run for minutes, and it must survive a restart it never asked for.
 *
 * @module dsh-task-inbox/inbox-service
 */

import type { InboxDirectory } from './inbox-directory.ts'
import { InboxDirectory as Directory, PUBLISH_RENAME_BUDGET_MS, WATCH_DEBOUNCE_MS } from './inbox-directory.ts'
import { TaskQueue } from './queue.ts'
import { dispatchTask, type DispatchOutcome, type SessionPort } from './dispatch.ts'
import {
  formatResult,
  parseResult,
  parseTask,
  truncateResult,
  type InboxResult,
  type InboxTask,
  type ResultStatus,
} from './protocol.ts'
import {
  formatAnswer,
  parseQuery,
  type InboxAnswer,
  type StatusPayload,
  type TaskPayload,
  type TaskResult,
} from './query.ts'
import type { InboxConfig } from './config.ts'

/** What the last finished task reported. */
export interface LastResult {
  /** Task identity. */
  readonly id: string
  /** State it reported. */
  readonly status: ResultStatus
}

/** Observable state of the worker. */
export interface InboxStatus {
  /** Whether a directory is being watched. */
  readonly watching: boolean
  /** Watched directory, when one is bound. */
  readonly dir: string | undefined
  /** Task ids waiting behind the running one, in arrival order. */
  readonly queuedIds: readonly string[]
  /** Task currently being executed. */
  readonly running: string | undefined
  /** Most recently published result. */
  readonly last: LastResult | undefined
  /** Queries answered since this watcher started. */
  readonly answered: number
  /** Longest a query can wait for its answer, in milliseconds. */
  readonly answerBoundMs: number
}

/**
 * Bound one query answer can take, in milliseconds.
 *
 * A scan is triggered either by `fs.watch` after the debounce or by the fallback
 * interval, so a query waits at most one interval plus the debounce. The answer
 * is then written under a `.tmp` name and renamed, which may spend the rename
 * retry budget. The sum is the deadline an upstream should apply before calling
 * a query failed: past it, the plugin is not watching the directory at all.
 * @param sweepIntervalMs - configured fallback scan interval.
 * @returns the worst case, in milliseconds.
 */
export function answerBoundMs(sweepIntervalMs: number): number {
  return sweepIntervalMs + WATCH_DEBOUNCE_MS + PUBLISH_RENAME_BUDGET_MS
}

/** Narrow logging surface, so tests need no cordis logger. */
export interface InboxLogger {
  /**
   * Record one non-fatal problem.
   * @param message - what failed.
   */
  warn(message: string): void
}

/** Collaborators one worker needs. */
export interface InboxServiceOptions {
  /** Host capabilities for running a task. */
  readonly port: SessionPort
  /** Current configuration; read per use so a settings edit takes effect. */
  readonly config: () => InboxConfig
  /** Non-fatal problem reporting. */
  readonly logger: InboxLogger
}

/** Message written for a task a restart interrupted. */
const INTERRUPTED_MESSAGE = 'interrupted by a harness restart before this task wrote its result;'
  + ' re-dispatch it to retry. The task file was not restored, because re-running an edit'
  + ' on a half-applied tree is worse than asking for a fresh attempt.'

/** One inbox worker. */
export class InboxService {
  private readonly options: InboxServiceOptions
  private directory: InboxDirectory | undefined
  private stopWatching: (() => void) | undefined
  private readonly queue = new TaskQueue()
  private readonly handled = new Set<string>()
  private running: string | undefined
  private draining = false
  private scanning = false
  private last: LastResult | undefined
  private answeredQueries = 0
  private lifetime = new AbortController()

  /**
   * Bind this worker to its collaborators.
   * @param options - port, configuration source, and logger.
   */
  constructor(options: InboxServiceOptions) {
    this.options = options
  }

  /** @returns the watched directory, when one is bound. */
  get dir(): string | undefined {
    return this.directory?.dir
  }

  /**
   * Read the worker's observable state.
   * @returns the status a command reports.
   */
  status(): InboxStatus {
    return {
      watching: this.stopWatching !== undefined,
      dir: this.dir,
      queuedIds: this.queue.waitingIds(),
      running: this.running,
      last: this.last,
      answered: this.answeredQueries,
      answerBoundMs: answerBoundMs(this.options.config().sweepIntervalMs),
    }
  }

  /**
   * Bind a directory and start working through what is already in it.
   *
   * Recovery runs before the watcher: a claim file left by a previous process
   * is reported as interrupted, so the upstream learns its task did not finish
   * instead of waiting for a result that will never be written. Queries left by
   * a previous process are answered by the first scan instead, because their
   * answer is a read that did not go stale.
   * @param dir - absolute inbox directory.
   */
  async start(dir: string): Promise<void> {
    await this.stop()
    const directory = new Directory(dir)
    await directory.ensure()
    this.directory = directory
    this.lifetime = new AbortController()
    await this.recoverInterrupted(directory)
    this.stopWatching = directory.watch(() => { void this.scan() }, this.options.config().sweepIntervalMs)
    await this.scan()
  }

  /** Stop watching, drop what is queued, and cancel a running turn. */
  async stop(): Promise<void> {
    this.stopWatching?.()
    this.stopWatching = undefined
    this.lifetime.abort()
    this.queue.clear()
    this.handled.clear()
    this.directory = undefined
    this.running = undefined
    this.answeredQueries = 0
  }

  /**
   * Accept every claimable task currently in the directory, after answering
   * every query it holds.
   *
   * Queries go first so an answer never waits for a task that arrived in the
   * same scan. A scan failure is logged rather than thrown: the interval will
   * try again, and a transient directory error must not take the watcher down
   * with it.
   */
  async scan(): Promise<void> {
    // Overlapping scans would answer the same query twice and race for the same
    // claim. The next interval re-runs whatever this pass skipped.
    if (this.scanning) return
    this.scanning = true
    try {
      const directory = this.directory
      if (directory === undefined) return
      await this.answerQueries(directory)
      await this.acceptTasks(directory)
    } finally {
      this.scanning = false
    }
  }

  /**
   * Accept every published task file.
   * @param directory - bound directory.
   */
  private async acceptTasks(directory: InboxDirectory): Promise<void> {
    let ids: string[]
    try {
      ids = await directory.listTasks()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list ${directory.dir}: ${describe(error)}`)
      return
    }
    for (const id of ids) await this.accept(directory, id)
  }

  /**
   * Answer every query the directory holds.
   *
   * Claimed queries are answered first: a claim file is this worker's own
   * leftover from a write that did not finish, and unlike a task, re-reading the
   * state it asked about is exactly what the upstream still wants.
   * @param directory - bound directory.
   */
  private async answerQueries(directory: InboxDirectory): Promise<void> {
    let claimed: string[] = []
    try {
      claimed = await directory.listClaimedQueries()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list claimed queries in ${directory.dir}: ${describe(error)}`)
    }
    for (const id of claimed) await this.answerClaimed(directory, id)
    let published: string[] = []
    try {
      published = await directory.listQueries()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list queries in ${directory.dir}: ${describe(error)}`)
      return
    }
    for (const id of published) {
      try {
        // A query whose answer already exists is the upstream's own re-dispatch
        // of an id it reused; answering it again would overwrite the record.
        if (await directory.hasAnswer(id)) continue
        // The claim is the whole ownership decision, exactly as for tasks: of
        // two workers that both saw this query, one wins and one skips.
        if (!await directory.claimQuery(id)) continue
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot take query ${id}: ${describe(error)}`)
        continue
      }
      await this.answerClaimed(directory, id)
    }
  }

  /**
   * Answer one claimed query and release its claim.
   *
   * A failed write keeps the claim on purpose: the next scan finds the query
   * again and retries, which is what makes an answer eventual rather than
   * best-effort. The claim is only released once the answer is on disk.
   * @param directory - bound directory.
   * @param id - query id.
   */
  private async answerClaimed(directory: InboxDirectory, id: string): Promise<void> {
    let source: string
    try {
      source = await directory.readClaimedQuery(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot read query ${id}: ${describe(error)}`)
      return
    }
    try {
      if (await directory.hasAnswer(id)) {
        await directory.dropQueryClaim(id)
        return
      }
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot inspect the answer for ${id}: ${describe(error)}`)
      return
    }
    const answer = await this.answerFor(directory, id, source)
    try {
      await directory.publishAnswer(id, formatAnswer(answer))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish the answer for ${id}: ${describe(error)}`)
      return
    }
    this.answeredQueries += 1
    try {
      await directory.dropQueryClaim(id)
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`)
    }
  }

  /**
   * Build one answer, turning an internal failure into a refusal the upstream
   * can read instead of an answer that never arrives.
   * @param directory - bound directory.
   * @param id - query id.
   * @param source - complete query file contents.
   * @returns the answer to write.
   */
  private async answerFor(directory: InboxDirectory, id: string, source: string): Promise<InboxAnswer> {
    const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs)
    const parsed = parseQuery(id, source)
    if (!parsed.ok) return { queryId: id, kind: '', target: '', worstCaseMs, error: parsed.error }
    const query = parsed.query
    try {
      switch (query.kind) {
        case 'status':
          return { queryId: id, kind: query.kind, target: '', worstCaseMs, payload: this.statusPayload() }
        case 'task':
          return {
            queryId: id,
            kind: query.kind,
            target: query.target,
            worstCaseMs,
            payload: await this.taskPayload(directory, query.target),
          }
        default:
          // QUERY_KINDS is closed and parseQuery refuses anything outside it, so
          // this is unreachable until a kind is added in one place but not here.
          throw new Error(`query kind ${JSON.stringify(String(query.kind))} has no answer`)
      }
    } catch (error: unknown) {
      return {
        queryId: id,
        kind: query.kind,
        target: query.target,
        worstCaseMs,
        error: `cannot answer this query: ${describe(error)}`,
      }
    }
  }

  /** @returns the state a `status` query reports. */
  private statusPayload(): StatusPayload {
    const status = this.status()
    return {
      dir: status.dir ?? null,
      running: status.running ?? null,
      queued: status.queuedIds,
      last: status.last === undefined ? null : { id: status.last.id, status: status.last.status },
    }
  }

  /**
   * Read where one task stands.
   *
   * The answer order is the lifecycle order: a task this worker is holding is
   * `running` even while its result is being written, then a published result
   * makes it `finished`, and everything this worker never saw is `unknown` —
   * which is the signal that a dispatch was lost and should be sent again.
   * @param directory - bound directory.
   * @param target - task id asked about.
   * @returns the reported state.
   * @throws when the result file exists but cannot be read.
   */
  private async taskPayload(directory: InboxDirectory, target: string): Promise<TaskPayload> {
    if (this.running === target) return { state: 'running', result: null, body: '' }
    if (this.queue.has(target)) return { state: 'queued', result: null, body: '' }
    const text = await directory.readResult(target)
    if (text === undefined) return { state: 'unknown', result: null, body: '' }
    const published = parseResult(text)
    if (published === undefined) {
      // A result file this plugin did not write. Reporting `finished` with no
      // fields is still more useful than pretending the task never ran.
      return {
        state: 'finished',
        result: null,
        body: truncateResult(text.trim(), this.options.config().maxResultChars),
      }
    }
    const result: TaskResult = {
      status: published.status,
      session_id: published.sessionId,
      cwd: published.cwd,
      duration_sec: published.durationSec,
      error: published.error ?? null,
    }
    return {
      state: 'finished',
      result,
      body: truncateResult(published.body, this.options.config().maxResultChars),
    }
  }

  /**
   * Read, claim, and admit one task.
   * @param directory - bound directory.
   * @param id - task id found by a scan.
   */
  private async accept(directory: InboxDirectory, id: string): Promise<void> {
    if (this.handled.has(id)) return
    this.handled.add(id)
    try {
      if (await directory.hasResult(id)) return
      const source = await directory.readTask(id)
      // The claim is the ownership decision: whoever wins the rename runs it,
      // and a lost race looks exactly like a file that was never there.
      if (!await directory.claim(id)) return
      const parsed = parseTask(id, source, { timeoutSec: this.options.config().defaultTimeoutSec })
      if (!parsed.ok) {
        await this.publish(directory, {
          taskId: id,
          status: 'error',
          sessionId: '',
          cwd: '',
          durationSec: 0,
          error: parsed.error,
          body: parsed.error,
        })
        await directory.dropClaim(id)
        return
      }
      this.queue.enqueue(parsed.task)
      void this.drain()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot accept task ${id}: ${describe(error)}`)
    }
  }

  /** Execute queued tasks one at a time until the queue drains. */
  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      for (;;) {
        const task = this.queue.dequeue()
        if (task === undefined) return
        await this.execute(task)
      }
    } finally {
      this.draining = false
    }
  }

  /**
   * Run one task and publish its result.
   *
   * A host failure — no session controller, a refused prompt, a directory that
   * vanished — is reported as an `error` result rather than thrown: the
   * upstream agent is blocked on a file, and a silent failure would leave it
   * waiting forever.
   * @param task - parsed task.
   */
  private async execute(task: InboxTask): Promise<void> {
    const directory = this.directory
    if (directory === undefined) return
    const started = Date.now()
    this.running = task.id
    let outcome: DispatchOutcome
    try {
      outcome = await dispatchTask(this.options.port, task, { signal: this.lifetime.signal })
    } catch (error: unknown) {
      const message = describe(error)
      outcome = { sessionId: task.sessionId, status: 'error', body: message, error: message }
    }
    const result: InboxResult = {
      taskId: task.id,
      status: outcome.status,
      sessionId: outcome.sessionId,
      cwd: task.cwd,
      durationSec: Math.max(0, Math.round((Date.now() - started) / 1000)),
      ...outcome.error === undefined ? {} : { error: outcome.error },
      body: truncateResult(outcome.body, this.options.config().maxResultChars),
    }
    try {
      await this.publish(directory, result)
      await directory.dropClaim(task.id)
      this.last = { id: task.id, status: outcome.status }
    } finally {
      // Released only once the result is on disk: a `task` query that arrives in
      // this window must see `running`, never `unknown`.
      this.running = undefined
    }
  }

  /**
   * Write one result file, reporting a failure instead of throwing it.
   * @param directory - bound directory.
   * @param result - result to publish.
   */
  private async publish(directory: InboxDirectory, result: InboxResult): Promise<void> {
    try {
      await directory.publishResult(result.taskId, formatResult(result))
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot publish result for ${result.taskId}: ${describe(error)}`)
    }
  }

  /**
   * Report tasks a previous process claimed but never finished.
   * @param directory - bound directory.
   */
  private async recoverInterrupted(directory: InboxDirectory): Promise<void> {
    let ids: string[]
    try {
      ids = await directory.listInterrupted()
    } catch (error: unknown) {
      this.options.logger.warn(`dsh-task-inbox: cannot list interrupted tasks: ${describe(error)}`)
      return
    }
    for (const id of ids) {
      this.handled.add(id)
      try {
        if (!await directory.hasResult(id)) {
          await this.publish(directory, {
            taskId: id,
            status: 'error',
            sessionId: '',
            cwd: '',
            durationSec: 0,
            error: INTERRUPTED_MESSAGE,
            body: INTERRUPTED_MESSAGE,
          })
        }
        await directory.dropClaim(id)
      } catch (error: unknown) {
        this.options.logger.warn(`dsh-task-inbox: cannot recover interrupted task ${id}: ${describe(error)}`)
      }
    }
  }
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param error - thrown value.
 * @returns a message safe to log and to write into a result file.
 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable thrown value>'
  }
}
