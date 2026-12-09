/**
 * Plugin configuration, changeable from cordis.yml.
 *
 * Every field is a deployment choice: which loopback port the HTTP server
 * listens on, where its discovery file is written, and how much model output
 * survives into a finished result. The wire protocol itself — routes, status
 * codes, the Bearer token, the SSE event names — is not configurable, because
 * the upstream client reads it.
 *
 * A task has no wall clock here. Whether a long turn is still worth waiting for
 * is the upstream agent's decision, made from the progress an event stream
 * reports; cancelling is the cancel endpoint's job. A plugin-side deadline could
 * only guess, and guessing wrong kills a healthy long-running turn.
 *
 * Fields are `volatile()` so a settings edit reaches a running plugin instead of
 * remounting it around a live server. The schema stays free of `transform()`
 * and `.check()`: the settings shell rebuilds it from `toJSON()`, where a
 * callback survives only as source text and cannot reference anything.
 */
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Directory name of the default harness home, under the OS home. */
const DSH_HOME_DIR_NAME = '.dsh'

/** Directory name of the inbox inside the harness home. */
const INBOX_DIR_NAME = 'inbox'

/** Discovery file the client reads to find a running server. */
const ENDPOINT_FILE_NAME = 'server.json'

/**
 * Resolve the discovery file a deployment gets when it names none.
 *
 * A harness-level file rather than a project one: the endpoint is the rendezvous
 * with an upstream agent, and that agent addresses one machine, not one project.
 * Tasks carry their own `cwd`, so nothing about the file's location constrains
 * where work happens.
 *
 * The order — `DSH_INBOX_ENDPOINT`, then `$DSH_INBOX_DIR/server.json`, then
 * `$DSH_HOME/inbox/server.json`, then `~/.dsh/inbox/server.json` — keeps the
 * client and this server resolving the same file from one exported variable. A
 * bare variable is used verbatim: this side never rewrites a path the other side
 * composed.
 * @param env - environment to read the variables from.
 * @returns the default discovery file path.
 */
export function defaultEndpointFile(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.DSH_INBOX_ENDPOINT?.trim()
  if (named !== undefined && named !== '') return named
  const inbox = env.DSH_INBOX_DIR?.trim()
  if (inbox !== undefined && inbox !== '') return join(inbox, ENDPOINT_FILE_NAME)
  const configured = env.DSH_HOME?.trim()
  const home = configured !== undefined && configured !== '' ? configured : join(homedir(), DSH_HOME_DIR_NAME)
  return join(home, INBOX_DIR_NAME, ENDPOINT_FILE_NAME)
}

/** Resolved plugin configuration. */
export interface InboxConfig {
  /** Loopback port to listen on; `0` asks the OS for an ephemeral one. */
  port: number
  /**
   * Start the HTTP server at load even though nobody typed `/inbox on`.
   *
   * `true` by default, so a worker deployment is serving after a restart without
   * anyone touching it. Setting it to `false` keeps a deployment inert until the
   * command starts it, which is what a harness that is not serving an upstream
   * agent wants.
   */
  autoStart: boolean
  /** Discovery file the client reads; empty means "resolve the default". */
  endpointFile: string
  /**
   * Let the orchestrator answer permission requests raised by a task it dispatched.
   *
   * When `true`, a task's `approval/request` becomes an `approval_required`
   * event for the upstream agent to answer, instead of waiting for someone at
   * the DSH window. Requests from any other conversation always go to the host's
   * own answerers, so turning this on never changes how the GUI behaves.
   */
  forwardApprovals: boolean
  /**
   * Let the orchestrator answer structured questions raised by a task it dispatched.
   *
   * When `true`, a task's `user-questions/request` becomes a `question_required`
   * event for the upstream agent to answer, instead of blocking on the DSH
   * window or failing with `NO_PROVIDER`. Requests from any other conversation
   * always go to the host's own answerers.
   */
  forwardQuestions: boolean
  /** Model output kept in a finished result; the remainder is cut with a marker. */
  maxResultChars: number
  /** Characters a progress snapshot may spend on the running task's samples. */
  maxProgressChars: number
  /** Finished results kept in memory for later reads; the oldest is evicted. */
  maxFinishedTasks: number
}

/**
 * The fields the settings page edits, as the loader holds them.
 *
 * A volatile field is a reference the loader rewrites in place, which is how an
 * edit reaches a running plugin without remounting it.
 */
export interface InboxConfigVolatile {
  port: Volatile<number>
  autoStart: Volatile<boolean>
  endpointFile: Volatile<string>
  forwardApprovals: Volatile<boolean>
  forwardQuestions: Volatile<boolean>
  maxResultChars: Volatile<number>
  maxProgressChars: Volatile<number>
  maxFinishedTasks: Volatile<number>
}

/** What the loader hands `apply`: {@link InboxConfig} with its editable fields wrapped. */
export type InboxConfigInput = Omit<InboxConfig, keyof InboxConfigVolatile> & InboxConfigVolatile

/**
 * Read the current values out of a resolved configuration.
 *
 * Called per use rather than once, because a volatile field's contents change
 * when the settings page writes one; the wrapper is what stays the same.
 * @param config - the configuration the loader holds.
 * @returns the plain configuration the rest of the plugin works with.
 */
export function plainConfig(config: InboxConfigInput): InboxConfig {
  return {
    port: config.port.get(),
    autoStart: config.autoStart.get(),
    endpointFile: config.endpointFile.get(),
    forwardApprovals: config.forwardApprovals.get(),
    forwardQuestions: config.forwardQuestions.get(),
    maxResultChars: config.maxResultChars.get(),
    maxProgressChars: config.maxProgressChars.get(),
    maxFinishedTasks: config.maxFinishedTasks.get(),
  }
}

/**
 * Resolve the discovery file one settings snapshot describes.
 *
 * An explicitly named file wins verbatim; otherwise the environment decides, so
 * a deployment that exports one variable gets the client and the server pointing
 * at the same path rather than a second setting an operator must keep in sync.
 * @param settings - resolved configuration.
 * @param env - environment to read the fallback variables from.
 * @returns the absolute-or-relative path the server writes.
 */
export function resolveEndpointFile(
  settings: InboxConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const named = settings.endpointFile.trim()
  return named === '' ? defaultEndpointFile(env) : named
}

/**
 * Schema for {@link InboxConfigInput}.
 *
 * The defaults describe a worker that is already serving when it loads:
 * `autoStart` is on, so the discovery file appears without anyone typing a
 * command and a restart is invisible to the upstream. A deployment that is not
 * serving an upstream agent turns that off. The port defaults to `0`, so two
 * harnesses never fight over a fixed number; the client reads the real one from
 * the discovery file.
 */
export const Config = z.object({
  port: z.natural().max(65535).default(0).volatile(),
  autoStart: z.boolean().default(true).volatile(),
  endpointFile: z.string().default('').volatile(),
  forwardApprovals: z.boolean().default(true).volatile(),
  forwardQuestions: z.boolean().default(true).volatile(),
  maxResultChars: z.natural().min(1).default(20000).volatile(),
  maxProgressChars: z.natural().min(1).default(2000).volatile(),
  maxFinishedTasks: z.natural().min(1).default(200).volatile(),
})
