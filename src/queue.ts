/**
 * The FIFO a worker drains, one task at a time.
 *
 * One conversation cannot run two turns at once, and this plugin never wants to:
 * a task that arrived second must not be able to interleave its instructions
 * with the first one. The queue is therefore strictly serial and holds task
 * identity only — the parsed task travels with it so a rescan cannot replace a
 * work order that is already admitted.
 *
 * @module dsh-task-inbox/queue
 */

import type { InboxTask } from './protocol.ts'

/** A first-in-first-out queue that refuses duplicate task identities. */
export class TaskQueue {
  private readonly items: InboxTask[] = []
  private readonly ids = new Set<string>()

  /** @returns how many tasks are waiting. */
  get size(): number {
    return this.items.length
  }

  /** @returns the waiting task ids, in arrival order. */
  waitingIds(): readonly string[] {
    return this.items.map(task => task.id)
  }

  /**
   * Append one task.
   * @param task - parsed task.
   * @returns whether it was appended; `false` means this id is already waiting.
   */
  enqueue(task: InboxTask): boolean {
    if (this.ids.has(task.id)) return false
    this.ids.add(task.id)
    this.items.push(task)
    return true
  }

  /**
   * Take the oldest waiting task.
   * @returns the task, or `undefined` when the queue is empty.
   */
  dequeue(): InboxTask | undefined {
    const task = this.items.shift()
    if (task !== undefined) this.ids.delete(task.id)
    return task
  }

  /**
   * Test whether one task is already waiting.
   * @param id - task id.
   * @returns whether it is queued.
   */
  has(id: string): boolean {
    return this.ids.has(id)
  }

  /**
   * Take one waiting task out of the queue by identity.
   *
   * Used by the cancel channel: a task that has not started cannot be stopped
   * any other way, and removing it here is what keeps it from running after the
   * upstream said it is no longer wanted.
   * @param id - task id.
   * @returns the task that was waiting, or `undefined` when it was not queued.
   */
  remove(id: string): InboxTask | undefined {
    const index = this.items.findIndex(task => task.id === id)
    if (index < 0) return undefined
    const [removed] = this.items.splice(index, 1)
    this.ids.delete(id)
    return removed
  }

  /** Drop every waiting task, keeping the queue usable. */
  clear(): void {
    this.items.length = 0
    this.ids.clear()
  }
}
