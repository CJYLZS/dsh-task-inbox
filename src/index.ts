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
 * without waiting out a task it cannot see.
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
import { plainConfig, type InboxConfig, type InboxConfigInput } from './config.ts'
import { InboxService } from './inbox-service.ts'
import { inboxCommand } from './command.ts'
import { createSessionPort } from './session-port.ts'

export { Config, defaultInboxDir, plainConfig } from './config.ts'
export type { InboxConfig, InboxConfigInput } from './config.ts'
export {
  answerFileName,
  formatResult,
  isFileId,
  parseResult,
  parseTask,
  queryFileName,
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
export { formatAnswer, parseQuery } from './query.ts'
export type {
  InboxAnswer,
  InboxQuery,
  QueryKind,
  StatusPayload,
  TaskPayload,
  TaskResult,
  TaskState,
} from './query.ts'
export { answerBoundMs } from './inbox-service.ts'
export type { InboxStatus } from './inbox-service.ts'
export { composePrompt, dispatchTask } from './dispatch.ts'
export type { DispatchOutcome, SessionPort } from './dispatch.ts'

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

  // A deployment that names a directory in cordis.yml wants it watched from the
  // start; naming one is the whole opt-in, so no second switch is needed.
  const configured = resolve().inboxDir
  if (configured !== '') {
    void service.start(configured).catch((error: unknown) => {
      ctx.logger.warn(`dsh-task-inbox: cannot watch ${JSON.stringify(configured)} at load: ${String(error)}`)
    })
  }
}
