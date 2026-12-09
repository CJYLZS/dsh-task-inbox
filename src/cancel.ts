/**
 * The cancel vocabulary: the one control operation in the protocol.
 *
 * A task query asks a question and is safe to repeat, so reading it twice costs
 * nothing. Cancelling is not that kind of operation — it changes what the worker
 * does — so it has its own endpoint rather than being another query kind:
 * `POST /v1/tasks/:id/cancel` with an optional reason, answered by a
 * {@link CancelOutcome} that says which branch the task was found in.
 *
 * The acknowledgement used to repeat a `worst_case_ms` deadline because a file
 * answer was eventual. A loopback response is immediate, so only the vocabulary
 * remains.
 *
 * @module dsh-task-inbox/cancel
 */

/** Outcomes one cancel request can have. */
export const CANCEL_OUTCOMES = ['cancelled_queued', 'cancelling_running', 'already_finished', 'unknown'] as const

/** One reported cancel outcome. */
export type CancelOutcome = typeof CANCEL_OUTCOMES[number]

/** One cancel request, as the request body describes it. */
export interface InboxCancel {
  /** Task whose work should be abandoned. */
  readonly target: string
  /** Why the upstream no longer wants the result; empty when it said nothing. */
  readonly reason?: string
}
