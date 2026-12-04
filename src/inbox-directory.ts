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

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { watch } from 'node:fs'
import {
  ANSWER_PREFIX,
  APPROVAL_ACK_PREFIX,
  APPROVAL_DECISION_PREFIX,
  APPROVAL_PREFIX,
  ARCHIVE_DIR_NAME,
  CANCEL_ACK_PREFIX,
  CANCEL_PREFIX,
  CLAIM_SUFFIX,
  QUERY_PREFIX,
  QUESTION_ACK_PREFIX,
  QUESTION_ANSWER_PREFIX,
  QUESTION_PREFIX,
  RESERVED_APPROVAL_ID_PREFIXES,
  RESERVED_CANCEL_ID_PREFIX,
  RESERVED_QUESTION_ID_PREFIXES,
  RESULT_PREFIX,
  TASK_PREFIX,
  answerFileName,
  approvalAckFileName,
  approvalDecisionFileName,
  approvalFileName,
  cancelAckFileName,
  cancelFileName,
  isFileId,
  queryFileName,
  questionAckFileName,
  questionAnswerFileName,
  questionFileName,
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
   * List the cancel ids waiting to be acted on.
   *
   * A cancel acknowledgement shares the `cancel-` prefix, so its ids are
   * filtered out: without that, an acknowledgement would be read as a request
   * to cancel a task named `ack-…`.
   * @returns cancel ids in directory order.
   */
  async listCancels(): Promise<string[]> {
    return (await this.publishedIds(CANCEL_PREFIX))
      .filter(id => !id.startsWith(RESERVED_CANCEL_ID_PREFIX))
  }

  /**
   * List the cancel ids a previous process claimed but never acknowledged.
   * @returns cancel ids whose claim file survives.
   */
  async listClaimedCancels(): Promise<string[]> {
    return (await this.claimedIds(CANCEL_PREFIX))
      .filter(id => !id.startsWith(RESERVED_CANCEL_ID_PREFIX))
  }

  /**
   * List the approvals this plugin published that nobody has decided yet.
   *
   * The decision and acknowledgement names share the `approval-` prefix, so
   * their ids are filtered out: without that, a decision file would be read as
   * a pending request for an approval named `decision-…`.
   * @returns approval ids in directory order.
   */
  async listApprovals(): Promise<string[]> {
    return (await this.publishedIds(APPROVAL_PREFIX))
      .filter(id => !RESERVED_APPROVAL_ID_PREFIXES.some(prefix => id.startsWith(prefix)))
  }

  /**
   * List the questions this plugin published that nobody has answered yet.
   *
   * The answer and acknowledgement names share the `question-` prefix, so their
   * ids are filtered out: without that, an answer file would be read as a
   * pending request for a question named `answer-…`.
   * @returns question ids in directory order.
   */
  async listQuestions(): Promise<string[]> {
    return (await this.publishedIds(QUESTION_PREFIX))
      .filter(id => !RESERVED_QUESTION_ID_PREFIXES.some(prefix => id.startsWith(prefix)))
  }

  /**
   * List the question answers waiting to be applied.
   * @returns answer ids in directory order.
   */
  async listQuestionAnswers(): Promise<string[]> {
    return this.publishedIds(QUESTION_ANSWER_PREFIX)
  }

  /**
   * List the question ids a previous process claimed but never acknowledged.
   * @returns answer ids whose claim file survives.
   */
  async listClaimedQuestionAnswers(): Promise<string[]> {
    return this.claimedIds(QUESTION_ANSWER_PREFIX)
  }

  /**
   * List the approval decisions waiting to be applied.
   * @returns decision ids in directory order.
   */
  async listApprovalDecisions(): Promise<string[]> {
    return this.publishedIds(APPROVAL_DECISION_PREFIX)
  }

  /**
   * List the approval ids a previous process claimed but never acknowledged.
   * @returns decision ids whose claim file survives.
   */
  async listClaimedApprovalDecisions(): Promise<string[]> {
    return this.claimedIds(APPROVAL_DECISION_PREFIX)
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
   * Read one claimed cancel request.
   * @param id - cancel id.
   * @returns the file contents.
   */
  async readClaimedCancel(id: string): Promise<string> {
    return this.readNamed(claimedName(cancelFileName(id)))
  }

  /**
   * Read one claimed approval decision.
   * @param id - approval id.
   * @returns the file contents.
   */
  async readClaimedApprovalDecision(id: string): Promise<string> {
    return this.readNamed(claimedName(approvalDecisionFileName(id)))
  }

  /**
   * Read one claimed question answer.
   * @param id - question id.
   * @returns the file contents.
   */
  async readClaimedQuestionAnswer(id: string): Promise<string> {
    return this.readNamed(claimedName(questionAnswerFileName(id)))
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
   * Test whether an acknowledgement was already published for one cancel.
   * @param id - cancel id.
   * @returns whether `cancel-ack-<id>.md` exists.
   */
  async hasCancelAck(id: string): Promise<boolean> {
    return this.hasNamed(cancelAckFileName(id))
  }

  /**
   * Test whether an acknowledgement was already published for one approval.
   * @param id - approval id.
   * @returns whether `approval-ack-<id>.md` exists.
   */
  async hasApprovalAck(id: string): Promise<boolean> {
    return this.hasNamed(approvalAckFileName(id))
  }

  /**
   * Test whether an acknowledgement was already published for one question.
   * @param id - question id.
   * @returns whether `question-ack-<id>.md` exists.
   */
  async hasQuestionAck(id: string): Promise<boolean> {
    return this.hasNamed(questionAckFileName(id))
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
   * Claim one cancel request by renaming it out of its namespace.
   * @param id - cancel id.
   * @returns whether this worker now owns the request.
   */
  async claimCancel(id: string): Promise<boolean> {
    return this.claimNamed(cancelFileName(id))
  }

  /**
   * Claim one approval decision by renaming it out of its namespace.
   * @param id - approval id.
   * @returns whether this worker now owns the decision.
   */
  async claimApprovalDecision(id: string): Promise<boolean> {
    return this.claimNamed(approvalDecisionFileName(id))
  }

  /**
   * Claim one question answer by renaming it out of its namespace.
   * @param id - question id.
   * @returns whether this worker now owns the answer.
   */
  async claimQuestionAnswer(id: string): Promise<boolean> {
    return this.claimNamed(questionAnswerFileName(id))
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
   * Publish one cancel acknowledgement atomically.
   * @param id - cancel id.
   * @param contents - complete acknowledgement file text.
   */
  async publishCancelAck(id: string, contents: string): Promise<void> {
    await this.publishNamed(cancelAckFileName(id), contents)
  }

  /**
   * Publish one pending approval atomically.
   * @param id - approval id.
   * @param contents - complete request file text.
   */
  async publishApproval(id: string, contents: string): Promise<void> {
    await this.publishNamed(approvalFileName(id), contents)
  }

  /**
   * Withdraw one pending approval.
   *
   * Missing is success: a decision may have raced the cancellation, and there
   * is nothing left to remove either way.
   * @param id - approval id.
   */
  async dropApproval(id: string): Promise<void> {
    await rm(join(this.dir, approvalFileName(id)), { force: true })
  }

  /**
   * Publish one approval acknowledgement atomically.
   * @param id - approval id.
   * @param contents - complete acknowledgement file text.
   */
  async publishApprovalAck(id: string, contents: string): Promise<void> {
    await this.publishNamed(approvalAckFileName(id), contents)
  }

  /**
   * Publish one pending question atomically.
   * @param id - question id.
   * @param contents - complete request file text.
   */
  async publishQuestion(id: string, contents: string): Promise<void> {
    await this.publishNamed(questionFileName(id), contents)
  }

  /**
   * Withdraw one pending question.
   *
   * Missing is success: an answer may have raced the cancellation, and there is
   * nothing left to remove either way.
   * @param id - question id.
   */
  async dropQuestion(id: string): Promise<void> {
    await rm(join(this.dir, questionFileName(id)), { force: true })
  }

  /**
   * Publish one question acknowledgement atomically.
   * @param id - question id.
   * @param contents - complete acknowledgement file text.
   */
  async publishQuestionAck(id: string, contents: string): Promise<void> {
    await this.publishNamed(questionAckFileName(id), contents)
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
   * Remove the claim file left by an interrupted cancel acknowledgement.
   * @param id - cancel id.
   */
  async dropCancelClaim(id: string): Promise<void> {
    await this.dropClaimNamed(cancelFileName(id))
  }

  /**
   * Remove the claim file left by an interrupted approval acknowledgement.
   * @param id - approval id.
   */
  async dropApprovalDecisionClaim(id: string): Promise<void> {
    await this.dropClaimNamed(approvalDecisionFileName(id))
  }

  /**
   * Remove the claim file left by an interrupted question acknowledgement.
   * @param id - question id.
   */
  async dropQuestionAnswerClaim(id: string): Promise<void> {
    await this.dropClaimNamed(questionAnswerFileName(id))
  }

  /**
   * Move finished files nobody has read into `archive/YYYY-MM/`, by age.
   *
   * Only terminal products move: a result, an answer, an acknowledgement. Every
   * input file stays where the protocol put it, because an unread request is
   * work not yet done, and a `.running` claim belongs to a worker that may still
   * be executing it. The caller decides when this is safe; this method only
   * refuses to move a file younger than `olderThanMs`.
   * @param olderThanMs - age at which a finished file is archived.
   * @param now - clock to compare modification times against.
   * @returns the entry names that moved.
   */
  async archiveExpired(olderThanMs: number, now: number = Date.now()): Promise<string[]> {
    const entries = await this.readEntries()
    const moved: string[] = []
    for (const name of entries) {
      if (!isArchivable(name)) continue
      const source = join(this.dir, name)
      let writtenAt: number
      try {
        const info = await stat(source)
        if (!info.isFile()) continue
        writtenAt = info.mtimeMs
      } catch (error: unknown) {
        if (isMissing(error)) continue
        throw error
      }
      if (now - writtenAt <= olderThanMs) continue
      const monthDir = join(this.dir, ARCHIVE_DIR_NAME, monthOf(writtenAt))
      try {
        await mkdir(monthDir, { recursive: true })
        await renameWithRetry(source, join(monthDir, name))
        moved.push(name)
      } catch (error: unknown) {
        // The consumer archived this file first, or the host holds it open.
        // Either way the next sweep is ten minutes away, not a lost file: both
        // paths leave the contents somewhere the upstream can still find.
        if (!isMissing(error)) throw error
      }
    }
    return moved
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
 * Test whether one entry is a finished product this plugin may archive.
 * @param name - directory entry name.
 * @returns whether it is a published result, answer, or acknowledgement.
 */
function isArchivable(name: string): boolean {
  if (!name.endsWith('.md') || name.includes('.tmp.')) return false
  // Only finished products move. A pending approval, a pending question, and an
  // unapplied answer or decision are still live requests, however old they are,
  // so none of those prefixes appears here.
  const prefix = [RESULT_PREFIX, ANSWER_PREFIX, CANCEL_ACK_PREFIX, APPROVAL_ACK_PREFIX, QUESTION_ACK_PREFIX]
    .find(candidate => name.startsWith(candidate))
  if (prefix === undefined) return false
  return isFileId(name.slice(prefix.length, -3))
}

/**
 * Build the archive bucket name one timestamp falls in.
 * @param ms - modification time, in milliseconds since the epoch.
 * @returns `YYYY-MM` in local time, which is what a human browsing the tree expects.
 */
function monthOf(ms: number): string {
  const at = new Date(ms)
  return `${String(at.getFullYear())}-${String(at.getMonth() + 1).padStart(2, '0')}`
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
