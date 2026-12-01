/**
 * The worker: one directory, one queue, one task at a time.
 *
 * Everything that decides *whether* a task runs lives here, and everything that
 * decides *where* it runs lives in `dispatch.ts`. Keeping them apart is what
 * makes the routing rule testable: this module can be driven with a fake
 * directory and a fake port.
 *
 * @module dsh-task-inbox/inbox-service
 */

import type { InboxDirectory } from './inbox-directory.ts'
import { InboxDirectory as Directory } from './inbox-directory.ts'
import { TaskQueue } from './queue.ts'
import { dispatchTask, type DispatchOutcome, type SessionPort } from './dispatch.ts'
import {
  formatResult,
  parseTask,
  truncateResult,
  type InboxResult,
  type InboxTask,
  type ResultStatus,
} from './protocol.ts'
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
  /** Tasks waiting behind the running one. */
  readonly queued: number
  /** Task currently being executed. */
  readonly running: string | undefined
  /** Most recently published result. */
  readonly last: LastResult | undefined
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
  private last: LastResult | undefined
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
      queued: this.queue.size,
      running: this.running,
      last: this.last,
    }
  }

  /**
   * Bind a directory and start working through what is already in it.
   *
   * Recovery runs before the watcher: a claim file left by a previous process
   * is reported as interrupted, so the upstream learns its task did not finish
   * instead of waiting for a result that will never be written.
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
  }

  /**
   * Accept every claimable task currently in the directory.
   *
   * A scan failure is logged rather than thrown: the interval will try again,
   * and a transient directory error must not take the watcher down with it.
   */
  async scan(): Promise<void> {
    const directory = this.directory
    if (directory === undefined) return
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
    this.running = undefined
    const result: InboxResult = {
      taskId: task.id,
      status: outcome.status,
      sessionId: outcome.sessionId,
      cwd: task.cwd,
      durationSec: Math.max(0, Math.round((Date.now() - started) / 1000)),
      ...outcome.error === undefined ? {} : { error: outcome.error },
      body: truncateResult(outcome.body, this.options.config().maxResultChars),
    }
    await this.publish(directory, result)
    await directory.dropClaim(task.id)
    this.last = { id: task.id, status: outcome.status }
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
