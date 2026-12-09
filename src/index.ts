/**
 * Turn a conversation into a file-driven worker for another agent.
 *
 * The upstream agent — whatever orchestrates the work — never talks to this
 * conversation's model. It writes `task-<id>.md` into one directory, waits for
 * `result-<id>.md`, and moves on. The heavy work (searching a tree, editing
 * files, running tests) happens here, and only the summary travels back, which
 * is the whole point: the orchestrator's context stays small.
 *
 * It can also ask what became of a dispatch. `query-<id>.md` is answered from
 * this plugin's own state — no model, no queue — into `answer-<id>.md`, so an
 * orchestrator that lost a result can tell "still queued" from "never seen"
 * without waiting out a task it cannot see. A `task` query answered while the
 * turn is still running also reports what that turn is doing, sampled from the
 * session events this process already receives.
 *
 * And it can abandon one. `cancel-<id>.md` names a task to stop — queued or
 * already running — and `cancel-ack-<id>.md` reports what happened to it. That
 * is the only channel whose handling is not a read, which is exactly why it is
 * separate from the query channel rather than a third query kind.
 *
 * Routing is by task content, not by plugin instance. A task names a `cwd` and
 * optionally a `session_id`; an empty id starts a new conversation in that
 * directory, a named one continues exactly that conversation. Because the
 * sandbox boundary of a conversation is the `cwd` it was created with, the
 * directory a task names and the conversation that runs it are the same fact
 * seen twice — a task can never be routed to a conversation that cannot write
 * where it was told to work.
 *
 * @module dsh-task-inbox
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-workspace'
import { plainConfig, startupInboxDir, type InboxConfig, type InboxConfigInput } from './config.ts'
import { InboxService } from './inbox-service.ts'
import { inboxCommand } from './command.ts'
import { createSessionPort } from './session-port.ts'

export { Config, defaultInboxDir, plainConfig, startupInboxDir } from './config.ts'
export type { InboxConfig, InboxConfigInput } from './config.ts'
export {
  APPROVAL_ACK_PREFIX,
  APPROVAL_DECISION_PREFIX,
  APPROVAL_PREFIX,
  ARCHIVE_DIR_NAME,
  QUESTION_ACK_PREFIX,
  QUESTION_ANSWER_PREFIX,
  QUESTION_PREFIX,
  RESERVED_APPROVAL_ID_PREFIXES,
  RESERVED_QUESTION_ID_PREFIXES,
  answerFileName,
  approvalAckFileName,
  approvalDecisionFileName,
  approvalFileName,
  cancelAckFileName,
  cancelFileName,
  formatResult,
  isApprovalId,
  isFileId,
  isQuestionId,
  parseResult,
  parseTask,
  queryFileName,
  questionAckFileName,
  questionAnswerFileName,
  questionFileName,
  resultFileName,
  taskFileName,
} from './protocol.ts'
export type {
  InboxResult,
  InboxTask,
  PublishedResult,
  ResultStatus,
  TaskMode,
} from './protocol.ts'
export { formatAnswer, parseQuery, QUERY_KINDS, SESSION_STATES } from './query.ts'
export { CANCEL_OUTCOMES, formatCancelAck, parseCancel } from './cancel.ts'
export type { CancelAck, CancelOutcome, InboxCancel } from './cancel.ts'
export {
  contextRatio,
  liveContextLevel,
  measurementFromMeter,
  measurementFromProjection,
  measureSession,
  readProjectionMeasurement,
} from './measure.ts'
export type {
  ContextMeasurement,
  ContextPressureLike,
  MeteredAgent,
  SessionObservationLike,
  SessionQueryLike,
  TokenMeterLike,
} from './measure.ts'
export { compactionFor, NO_COMPACTION_BACKEND_MESSAGE } from './compaction.ts'
export type {
  AgentPresetsLike,
  CompactionAgentLike,
  CompactionEngineLike,
} from './compaction.ts'
export {
  APPROVAL_ACK_OUTCOMES,
  APPROVAL_DECISIONS,
  formatApprovalAck,
  formatApprovalDecision,
  formatApprovalRequest,
  makeApprovalId,
  parseApprovalDecision,
  parseApprovalRequest,
} from './approval.ts'
export type {
  ApprovalAck,
  ApprovalAckOutcome,
  ApprovalDecision,
  ApprovalDecisionParseResult,
  ApprovalRequestParseResult,
  InboxApprovalDecision,
  InboxApprovalRequest,
} from './approval.ts'
export {
  QUESTION_ACK_OUTCOMES,
  QUESTION_ACTIONS,
  formatQuestionAck,
  formatQuestionAnswer,
  formatQuestionRequest,
  makeQuestionId,
  parseQuestionAnswer,
  parseQuestionRequest,
  validateQuestionAnswers,
} from './question.ts'
export type {
  AskUserQuestionAnswerItem,
  AskUserQuestionIntent,
  AskUserQuestionItem,
  AskUserQuestionOption,
  InboxQuestionAnswer,
  InboxQuestionRequest,
  QuestionAck,
  QuestionAckOutcome,
  QuestionAction,
  QuestionAnswerItem,
  QuestionAnswerParseResult,
  QuestionRequestParseResult,
} from './question.ts'
export type {
  InboxAnswer,
  InboxQuery,
  QueryKind,
  SessionPayload,
  SessionState,
  StatusPayload,
  TaskPayload,
  TaskResult,
  TaskState,
} from './query.ts'
export {
  PROGRESS_BUFFER_CAPACITY,
  PROGRESS_DEFAULT_LIMIT,
  PROGRESS_ENTRY_CHARS,
  PROGRESS_MAX_LIMIT,
  PROGRESS_PHASES,
  PROGRESS_RECENT_TOOLS_CAPACITY,
  PROGRESS_TOOL_HINT_CHARS,
  ProgressBuffer,
} from './progress.ts'
export type {
  PendingApprovalSummary,
  PendingQuestionSummary,
  ProgressEvent,
  ProgressPhase,
  ProgressSample,
  ProgressSnapshot,
  RecentToolCall,
  StreamPhase,
} from './progress.ts'
export { answerBoundMs } from './inbox-service.ts'
export type { InboxStatus } from './inbox-service.ts'
export { COMPACT_WITHOUT_SESSION, composePrompt, dispatchTask } from './dispatch.ts'
export type {
  ApprovalAnswer,
  ApprovalRequestInfo,
  DispatchOutcome,
  QuestionAnswerResult,
  QuestionRequestInfo,
  SessionPort,
} from './dispatch.ts'

/** Plugin identity in cordis diagnostics. */
export const name = 'task-inbox'

/**
 * Services this plugin cannot work without.
 *
 * `commands` is the only way an operator starts and stops the watcher, so a
 * profile that mounts no command registry has no way to use the plugin at all —
 * failing the load is more useful than loading something inert. `agents` answers
 * the busy question and owns cancellation.
 *
 * The session controller is deliberately *not* injected: it is mounted by the
 * web and desktop bundles, and a headless composition that lacks it can still
 * serve tasks to conversations that are already live. It is resolved at the
 * point of use, where its absence becomes one task's `error` result instead of
 * a plugin that will not load.
 */
export const inject = ['commands', 'agents']

/**
 * Mount the worker and its command.
 * @param ctx - plugin context.
 * @param config - the configuration the loader holds, whose editable fields it
 * rewrites in place.
 */
export function apply(ctx: Context, config: InboxConfigInput): void {
  const resolve = (): InboxConfig => plainConfig(config)
  const service = new InboxService({
    port: createSessionPort(ctx),
    config: resolve,
    logger: { warn: message => { ctx.logger.warn(message) } },
  })
  ctx.effect(() => () => { void service.stop() }, 'dsh-task-inbox: watcher lifetime')
  ctx.effect(() => ctx.commands.register(inboxCommand(service, resolve)), 'dsh-task-inbox: command')

  // Watching from load is what makes a restart invisible to the upstream: it
  // keeps writing into the same directory and never learns that this process is
  // a new one. `startupInboxDir` owns the decision; `autoWatch` is on by
  // default, so a deployment watches from the start unless it opts out, names a
  // directory, or exports `DSH_INBOX_DIR` — the variable the client script
  // already resolves.
  const dir = startupInboxDir(resolve())
  if (dir !== undefined) {
    void service.start(dir).catch((error: unknown) => {
      ctx.logger.warn(`dsh-task-inbox: cannot watch ${JSON.stringify(dir)} at load: ${String(error)}`)
    })
  }
}
