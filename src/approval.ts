/**
 * The approval vocabulary: a permission request and the id it travels under.
 *
 * A task can hit a host permission boundary mid-turn — a command outside its
 * sandbox, a write outside its workspace. The host asks its `approval/request`
 * answerers, and without one the request fails closed and the task stalls. This
 * plugin answers only for tasks it is itself running: it turns the request into
 * an `approval_required` event carrying everything the orchestrator needs to
 * decide, and the decision comes back as `POST /v1/approvals/:id`.
 *
 * The shape below is the JSON payload of that event. The transport is JSON now,
 * so there is no file to parse and no frontmatter to agree on.
 *
 * @module dsh-task-inbox/approval
 */

import { randomBytes } from 'node:crypto'
import type { ProgressSnapshot } from './progress.ts'

/** One pending approval, as the event stream describes it. */
export interface InboxApprovalRequest {
  /** Approval identity a decision must name. */
  readonly approvalId: string
  /** Task whose turn is blocked on this decision. */
  readonly taskId: string
  /** Session running that task. */
  readonly sessionId: string
  /** Tool whose operation needs the decision. */
  readonly toolName: string
  /** Exact tool call, when the host supplied one. */
  readonly callId?: string
  /** Why the host is asking, in the asker's own words. */
  readonly reason?: string
  /** Localized presentation of the reason, flattened to the `en` text. */
  readonly displayReason?: string
  /** Tool arguments as the model produced them, cut to the request budget. */
  readonly toolArguments?: string
  /** Progress of the blocked task at the moment it asked. */
  readonly progress?: ProgressSnapshot
}

/**
 * Build the id one approval travels under.
 *
 * The task id prefix lets a client waiting on that task recognize its request
 * without being woken by another task's; the random tail keeps two requests of
 * the same task apart.
 * @param taskId - task whose turn is blocked.
 * @param random - hex tail source; tests may pin it.
 * @returns an id usable as the path segment of a decision.
 */
export function makeApprovalId(taskId: string, random: () => string = () => randomBytes(3).toString('hex')): string {
  return `${taskId}-${random()}`
}
