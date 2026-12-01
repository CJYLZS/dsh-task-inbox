/**
 * The inbox directory as a filesystem, without any policy.
 *
 * Everything here is one filesystem operation the protocol depends on: a
 * directory scan that ignores half-written files, an atomic claim, and an
 * atomic publish. Who should be asked to run a task, and what happens when a
 * turn fails, belong to `inbox-service.ts`.
 *
 * @module dsh-task-inbox/inbox-directory
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { watch } from 'node:fs'
import {
  CLAIM_SUFFIX,
  QUERY_PREFIX,
  TASK_PREFIX,
  answerFileName,
  isFileId,
  queryFileName,
  resultFileName,
  taskFileName,
  temporaryFileName,
} from './protocol.ts'

/** How many times a rename is retried before the failure is reported. */
const RENAME_ATTEMPTS = 3

/** Delay between rename attempts, in milliseconds. */
const RENAME_RETRY_MS = 25

/** Debounce between a filesystem event and the scan it triggers, in milliseconds. */
export const WATCH_DEBOUNCE_MS = 100

/** Longest a publish can spend sleeping between rename attempts, in milliseconds. */
export const PUBLISH_RENAME_BUDGET_MS = (RENAME_ATTEMPTS - 1) * RENAME_RETRY_MS

/** One inbox directory. */
export class InboxDirectory {
  /** Absolute path this instance is bound to. */
  readonly dir: string

  /**
   * Bind this instance to one directory path.
   * @param dir - absolute inbox directory.
   */
  constructor(dir: string) {
    this.dir = dir
  }

  /** Create the directory when it is missing. */
  async ensure(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
  }

  /**
   * List the task ids a worker may still claim.
   *
   * A name containing `.tmp.` is a write in progress and a name ending in
   * `.running` is already claimed, so neither is a task a worker may take.
   * @returns task ids in directory order.
   */
  async listTasks(): Promise<string[]> {
    return this.publishedIds(TASK_PREFIX)
  }

  /**
   * List the query ids waiting to be answered.
   * @returns query ids in directory order.
   */
  async listQueries(): Promise<string[]> {
    return this.publishedIds(QUERY_PREFIX)
  }

  /**
   * List the task ids a previous process claimed but never finished.
   * @returns task ids whose claim file survives.
   */
  async listInterrupted(): Promise<string[]> {
    return this.claimedIds(TASK_PREFIX)
  }

  /**
   * List the query ids a previous process claimed but never answered.
   * @returns query ids whose claim file survives.
   */
  async listClaimedQueries(): Promise<string[]> {
    return this.claimedIds(QUERY_PREFIX)
  }

  /**
   * Read one task file.
   * @param id - task id.
   * @returns the file contents.
   */
  async readTask(id: string): Promise<string> {
    return this.readNamed(taskFileName(id))
  }

  /**
   * Read one claimed query file.
   *
   * Recovery reads the claim rather than the published name, because the claim
   * rename is what moved the query here and the upstream may have stopped
   * watching for its own file once it saw it disappear.
   * @param id - query id.
   * @returns the file contents.
   */
  async readClaimedQuery(id: string): Promise<string> {
    return this.readNamed(claimedName(queryFileName(id)))
  }

  /**
   * Test whether a result was already published for one task.
   * @param id - task id.
   * @returns whether `result-<id>.md` exists.
   */
  async hasResult(id: string): Promise<boolean> {
    return this.hasNamed(resultFileName(id))
  }

  /**
   * Test whether an answer was already published for one query.
   * @param id - query id.
   * @returns whether `answer-<id>.md` exists.
   */
  async hasAnswer(id: string): Promise<boolean> {
    return this.hasNamed(answerFileName(id))
  }

  /**
   * Claim one task by renaming it out of the task namespace.
   *
   * The rename is the whole claim: two workers that both saw the file cannot
   * both win it, and the loser sees `false` rather than a half-owned task.
   * @param id - task id.
   * @returns whether this worker now owns the task.
   */
  async claim(id: string): Promise<boolean> {
    return this.claimNamed(taskFileName(id))
  }

  /**
   * Claim one query by renaming it out of the query namespace.
   * @param id - query id.
   * @returns whether this worker now owns the query.
   */
  async claimQuery(id: string): Promise<boolean> {
    return this.claimNamed(queryFileName(id))
  }

  /**
   * Publish one result file atomically.
   *
   * Written under a `.tmp` name first and renamed into place, so a reader never
   * sees a half-written result. The rename is retried because an antivirus scan
   * or an indexer can hold the target for a few milliseconds on Windows.
   * @param id - task id.
   * @param contents - complete result file text.
   */
  async publishResult(id: string, contents: string): Promise<void> {
    await this.publishNamed(resultFileName(id), contents)
  }

  /**
   * Publish one answer file atomically.
   * @param id - query id.
   * @param contents - complete answer file text.
   */
  async publishAnswer(id: string, contents: string): Promise<void> {
    await this.publishNamed(answerFileName(id), contents)
  }

  /**
   * Read a published result, when there is one.
   * @param id - task id.
   * @returns the contents, or `undefined` when no result exists.
   */
  async readResult(id: string): Promise<string | undefined> {
    try {
      return await this.readNamed(resultFileName(id))
    } catch (error: unknown) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  /**
   * Remove the claim file left by an interrupted attempt.
   *
   * The task file itself is not restored: re-running an interrupted edit task
   * would apply its changes on top of a half-applied tree. The upstream sees an
   * `error` result and decides whether to dispatch it again.
   * @param id - task id.
   */
  async dropClaim(id: string): Promise<void> {
    await this.dropClaimNamed(taskFileName(id))
  }

  /**
   * Remove the claim file left by an interrupted answer.
   * @param id - query id.
   */
  async dropQueryClaim(id: string): Promise<void> {
    await this.dropClaimNamed(queryFileName(id))
  }

  /**
   * Watch for directory changes, with a scan interval as the fallback path.
   *
   * `fs.watch` is the fast path, not the contract: some platform backends drop
   * events under load, and a missed event would strand a task until the next
   * restart. The interval re-scans regardless of whether any event arrived.
   * @param onChange - called after a change settles, and on every scan interval.
   * @param intervalMs - fallback scan interval.
   * @returns disposer that stops both paths.
   */
  watch(onChange: () => void, intervalMs: number): () => void {
    let pending: NodeJS.Timeout | undefined
    const schedule = (): void => {
      if (pending !== undefined) return
      pending = setTimeout(() => {
        pending = undefined
        onChange()
      }, 100)
      pending.unref()
    }
    const sweep = setInterval(schedule, intervalMs)
    sweep.unref()
    let watcher: ReturnType<typeof watch> | undefined
    try {
      watcher = watch(this.dir, { persistent: false }, schedule)
      watcher.on('error', () => {
        // A broken watch backend leaves the interval in place; losing the fast
        // path costs latency, not correctness, so there is nothing to report.
        watcher?.close()
        watcher = undefined
      })
    } catch {
      // The directory can be removed between `ensure()` and `watch()`. The
      // interval still finds it once the upstream recreates it.
    }
    return () => {
      if (pending !== undefined) clearTimeout(pending)
      clearInterval(sweep)
      watcher?.close()
    }
  }

  /** @returns directory entry names, or an empty list while the directory is absent. */
  private async readEntries(): Promise<string[]> {
    try {
      return await readdir(this.dir)
    } catch (error: unknown) {
      if (isMissing(error)) return []
      throw error
    }
  }

  /**
   * List the ids of one published channel.
   * @param prefix - channel prefix, such as `task-`.
   * @returns ids in directory order.
   */
  private async publishedIds(prefix: string): Promise<string[]> {
    const entries = await this.readEntries()
    const ids: string[] = []
    for (const name of entries) {
      const id = idFromName(name, prefix)
      if (id !== undefined) ids.push(id)
    }
    return ids
  }

  /**
   * List the ids of one channel whose claim file survives.
   * @param prefix - channel prefix, such as `task-`.
   * @returns ids in directory order.
   */
  private async claimedIds(prefix: string): Promise<string[]> {
    const entries = await this.readEntries()
    const suffix = `.md${CLAIM_SUFFIX}`
    const ids: string[] = []
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue
      const id = name.slice(prefix.length, -suffix.length)
      if (isFileId(id)) ids.push(id)
    }
    return ids
  }

  /**
   * Read one directory entry.
   * @param name - entry name.
   * @returns the contents.
   */
  private async readNamed(name: string): Promise<string> {
    return readFile(join(this.dir, name), 'utf8')
  }

  /**
   * Test whether one directory entry exists.
   * @param name - entry name.
   * @returns whether it is there.
   */
  private async hasNamed(name: string): Promise<boolean> {
    const entries = await this.readEntries()
    return entries.includes(name)
  }

  /**
   * Claim one published entry by renaming it out of its namespace.
   * @param name - published entry name.
   * @returns whether this worker won the rename.
   */
  private async claimNamed(name: string): Promise<boolean> {
    try {
      await rename(join(this.dir, name), join(this.dir, claimedName(name)))
      return true
    } catch (error: unknown) {
      if (isMissing(error)) return false
      throw error
    }
  }

  /**
   * Publish one entry atomically, under a `.tmp` name first.
   * @param name - final entry name.
   * @param contents - complete file text.
   */
  private async publishNamed(name: string, contents: string): Promise<void> {
    const temporary = join(this.dir, temporaryFileName(name))
    await writeFile(temporary, contents, 'utf8')
    await renameWithRetry(temporary, join(this.dir, name))
  }

  /**
   * Remove one claim file.
   * @param name - claim file name.
   */
  private async dropClaimNamed(name: string): Promise<void> {
    await rm(join(this.dir, claimedName(name)), { force: true })
  }
}

/**
 * Build the claim name of one published entry.
 * @param name - published entry name.
 * @returns the name the claim rename produces.
 */
function claimedName(name: string): string {
  return `${name}${CLAIM_SUFFIX}`
}

/**
 * Derive an id from one published file name.
 * @param name - directory entry name.
 * @param prefix - expected prefix.
 * @returns the id, or `undefined` when the name is not a published entry.
 */
function idFromName(name: string, prefix: string): string | undefined {
  if (!name.startsWith(prefix) || !name.endsWith('.md')) return undefined
  if (name.includes('.tmp.')) return undefined
  const id = name.slice(prefix.length, -3)
  return isFileId(id) ? id : undefined
}

/**
 * Test one thrown value for "the path is not there".
 * @param error - thrown value.
 * @returns whether it is a missing-file failure.
 */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/**
 * Rename with a short retry, for hosts that briefly lock a fresh file.
 * @param from - existing path.
 * @param to - destination path.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  let last: unknown
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error: unknown) {
      last = error
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_MS))
    }
  }
  throw last instanceof Error ? last : new Error('rename failed')
}
