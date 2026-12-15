/**
 * Turn a conversation into a local HTTP worker for another agent.
 *
 * The upstream agent — whatever orchestrates the work — never talks to this
 * conversation's model. It reads a discovery file, submits a task over loopback
 * HTTP, and follows that task's Server-Sent Events until the summary arrives.
 * The heavy work (searching a tree, editing files, running tests) happens here,
 * and only the summary travels back, which is the whole point: the
 * orchestrator's context stays small.
 *
 * A task says what to do and where. It names an absolute `cwd` and optionally a
 * `session_id`; an empty id starts a new conversation in that directory, a named
 * one continues exactly that conversation. Because the sandbox boundary of a
 * conversation is the `cwd` it was created with, the directory a task names and
 * the conversation that runs it are the same fact seen twice — a task can never
 * be routed to a conversation that cannot write where it was told to work.
 *
 * Three things make the surface usable by an orchestrator that is not a person:
 * a `snapshot` event delivered the moment a stream opens (so a client can never
 * miss the race between submitting a task and watching it), `approval_required`
 * and `question_required` events for the two ways a turn blocks on a decision,
 * and a `finished` event that closes the stream.
 *
 * @module dsh-task-inbox
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-workspace'
import {
  plainConfig,
  resolveEndpointFile,
  type InboxConfig,
  type InboxConfigInput,
} from './config.ts'
import { InboxHttpServer } from './http-server.ts'
import { inboxCommand } from './command.ts'
import { createSessionPort } from './session-port.ts'
import { createExecPort } from './exec.ts'
import { createFsPort } from './fs.ts'
import { createRemotePort } from './remote.ts'
import { WorkerEngine } from './worker-engine.ts'

export { Config, defaultEndpointFile, plainConfig, resolveEndpointFile } from './config.ts'
export type { InboxConfig, InboxConfigInput } from './config.ts'
export {
  DEFAULT_MAX_BODY_BYTES,
  ENDPOINT_VERSION,
  EVENT_STREAM_PING_INTERVAL_MS,
  InboxHttpServer,
} from './http-server.ts'
export type { InboxEndpoint, InboxHttpServerOptions, InboxHttpStatus } from './http-server.ts'
export {
  DEFAULT_MAX_FINISHED_TASKS,
  ENGINE_APPROVAL_DECISIONS,
  ENGINE_QUESTION_ACTIONS,
  WorkerEngine,
} from './worker-engine.ts'
export type {
  AnswerApprovalResult,
  AnswerQuestionResult,
  ApprovalDecisionInput,
  EngineApprovalDecision,
  EngineQuestionAction,
  EngineTaskState,
  FinishedTaskResult,
  PendingApprovalPayload,
  PendingQuestionPayload,
  QuestionAnswerInput,
  RemotesResult,
  SessionView,
  SubmitTaskFailureCode,
  SubmitTaskInput,
  SubmitTaskResult,
  TaskEvent,
  TaskEventListener,
  TaskView,
  TaskViewOptions,
  WorkerEngineConfig,
  WorkerEngineLogger,
  WorkerEngineOptions,
  WorkerStatus,
} from './worker-engine.ts'
export { RESULT_STATUSES, TASK_MODES, isFileId, truncateResult } from './protocol.ts'
export type { InboxTask, ResultStatus, TaskMode } from './protocol.ts'
export { makeApprovalId } from './approval.ts'
export type { InboxApprovalRequest } from './approval.ts'
export { QUESTION_ACTIONS, makeQuestionId, validateQuestionAnswers } from './question.ts'
export type {
  AskUserQuestionAnswerItem,
  AskUserQuestionIntent,
  AskUserQuestionItem,
  AskUserQuestionOption,
  InboxQuestionAnswer,
  InboxQuestionRequest,
  QuestionAction,
  QuestionAnswerItem,
} from './question.ts'
export { CANCEL_OUTCOMES } from './cancel.ts'
export type { InboxCancel } from './cancel.ts'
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
export { COMPACT_WITHOUT_SESSION, composePrompt, dispatchTask } from './dispatch.ts'
export type {
  ApprovalAnswer,
  ApprovalRequestInfo,
  DispatchOutcome,
  QuestionAnswerResult,
  QuestionRequestInfo,
  SessionPort,
  SessionStatus,
  SessionSummary,
} from './dispatch.ts'
export {
  RemoteDevelopmentUnavailableError,
  createRemotePort,
  formatRemoteTarget,
  isRemoteDevelopmentUnavailable,
} from './remote.ts'
export type {
  EnsureAnchorResult,
  RemoteAnchorSummary,
  RemoteDevelopmentPort,
  RemoteMachineSummary,
  RemoteTargetInput,
} from './remote.ts'
export {
  DEFAULT_EXEC_TIMEOUT_MS,
  MAX_EXEC_TIMEOUT_MS,
  MIN_EXEC_TIMEOUT_MS,
  ShellUnavailableError,
  createExecPort,
  isShellUnavailableError,
} from './exec.ts'
export type {
  ExecCommandInput,
  ExecCommandResult,
  ExecPort,
  ShellCollectedOutputLike,
  ShellExecutionLike,
  ShellExecPort,
  ShellExecRequestLike,
  ShellExecSpecLike,
  ShellRunResultLike,
  ShellSandboxPolicyLike,
} from './exec.ts'
export {
  DEFAULT_FS_READ_LINES,
  DEFAULT_FS_READ_MAX_CHARS,
  FsOperationError,
  FsUnavailableError,
  MAX_FS_READ_MAX_CHARS,
  MIN_FS_READ_MAX_CHARS,
  buildCompactUnifiedDiff,
  createFsPort,
  fsErrorCode,
  isFsUnavailableError,
  splitLines,
} from './fs.ts'
export type {
  FsEditInput,
  FsEditItem,
  FsEditResult,
  FsPort,
  FsReadInput,
  FsReadResult,
  FsWriteInput,
  FsWriteResult,
  HostFsEditOutcomeLike,
  HostFsEditRequestLike,
  HostFsLike,
  HostFsSandboxPolicyLike,
  HostFsStatLike,
  HostFsTargetLike,
  HostFsWriteIntentLike,
  HostFsWriteOutcomeLike,
} from './fs.ts'

/** Plugin identity in cordis diagnostics. */
export const name = 'task-inbox'

/**
 * Services this plugin cannot work without.
 *
 * `commands` is the only way an operator starts and stops the server, so a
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
 * Mount the server and its command.
 * @param ctx - plugin context.
 * @param config - the configuration the loader holds, whose editable fields it
 * rewrites in place.
 */
export function apply(ctx: Context, config: InboxConfigInput): void {
  const resolve = (): InboxConfig => plainConfig(config)
  const logger = {
    warn: (message: string): void => { ctx.logger.warn(message) },
  }
  const server = new InboxHttpServer({
    // One engine per start: a stopped worker is terminal, so `/inbox on` after
    // `/inbox off` must begin from a clean one rather than revive the old
    // lifetime signal.
    createEngine: () => new WorkerEngine({
      port: createSessionPort(ctx),
      config: resolve,
      logger,
      // All sibling ports read their service through `ctx.get` on every call, so
      // mounting, unloading, or hot-reloading any sibling plugin after this one
      // loads never leaves a stale service behind.
      remoteDevelopment: createRemotePort(ctx),
      exec: createExecPort(ctx),
      fs: createFsPort(ctx),
    }),
    endpointFile: () => resolveEndpointFile(resolve()),
    logger,
  })
  ctx.effect(() => () => { void server.stop() }, 'dsh-task-inbox: server lifetime')
  ctx.effect(() => ctx.commands.register(inboxCommand(server, resolve)), 'dsh-task-inbox: command')

  // Serving from load is what makes a restart invisible to the upstream: it
  // reads the same discovery file and never learns that this process is a new
  // one. A deployment that is not serving an agent turns `autoStart` off and
  // stays inert until `/inbox on`.
  if (resolve().autoStart) {
    void server.start(resolve().port).catch((error: unknown) => {
      logger.warn(`dsh-task-inbox: cannot start the HTTP server at load: ${describe(error)}`)
    })
  }
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param error - thrown value.
 * @returns a message safe to log.
 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable thrown value>'
  }
}
