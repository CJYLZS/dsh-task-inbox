/**
 * Plugin configuration, changeable from cordis.yml.
 *
 * Every field is a deployment choice: which directory the upstream agent writes
 * into, when spent files are archived, and how much model output survives into
 * the result file. Protocol constants — the file names, the frontmatter keys,
 * the atomic-write rule — live in `protocol.ts` and are not configurable,
 * because the upstream agent reads them.
 *
 * A task has no wall clock here. Whether a long turn is still worth waiting for
 * is the upstream agent's decision, made from the progress a `task` query
 * reports; cancelling is the cancel channel's job. A plugin-side deadline could
 * only guess, and guessing wrong kills a healthy long-running turn.
 *
 * Fields are `volatile()` so a settings edit reaches a running plugin instead of
 * remounting it around a live watcher. The schema stays free of `transform()`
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

/**
 * Resolve the inbox a deployment gets when it names none.
 *
 * A harness-level directory rather than a project one: the inbox is the
 * rendezvous with an upstream agent, and that agent addresses one machine, not
 * one project. Tasks carry their own `cwd`, so nothing about the inbox's
 * location constrains where work happens.
 *
 * The order — `DSH_INBOX_DIR`, then `$DSH_HOME/inbox`, then `~/.dsh/inbox` — is
 * the one `skills/dsh-worker/scripts/dsh-inbox.mjs` resolves, so an operator who
 * exports a variable once gets both sides of the protocol pointing at the same
 * directory. A bare variable is used verbatim, like the client's `--dir`: this
 * side never rewrites a path the other side composed.
 * @param env - environment to read `DSH_INBOX_DIR` and `DSH_HOME` from.
 * @returns the default inbox directory.
 */
export function defaultInboxDir(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.DSH_INBOX_DIR?.trim()
  if (named !== undefined && named !== '') return named
  const configured = env.DSH_HOME?.trim()
  const home = configured !== undefined && configured !== '' ? configured : join(homedir(), DSH_HOME_DIR_NAME)
  return join(home, INBOX_DIR_NAME)
}

/** Resolved plugin configuration. */
export interface InboxConfig {
  /** Configured inbox directory; empty means "none named", which `autoWatch` may still act on. */
  inboxDir: string
  /**
   * Watch the default inbox at load even though `inboxDir` names none.
   *
   * `true` by default, so a worker deployment is listening after a restart
   * without anyone typing a command. Setting it to `false` keeps a deployment
   * inert at load unless it names a directory or exports `DSH_INBOX_DIR`.
   */
  autoWatch: boolean
  /** Move finished files into `archive/` once they are this many hours old; `0` disables. */
  archiveAfterHours: number
  /**
   * Intercept permission requests raised by a task this inbox is running.
   *
   * When `true`, a task's `approval/request` becomes an `approval-<id>.md` file
   * for the upstream agent to answer, instead of waiting for someone at the DSH
   * window. Requests from any other conversation always go to the host's own
   * answerers, so turning this on never changes how the GUI behaves.
   */
  forwardApprovals: boolean
  /**
   * Intercept structured user questions raised by a task this inbox is running.
   *
   * When `true`, a task's `user-questions/request` becomes a `question-<id>.md`
   * file for the upstream agent to answer, instead of blocking on the DSH
   * window or failing with `NO_PROVIDER`. Requests from any other conversation
   * always go to the host's own answerers, so turning this on never changes how
   * the GUI behaves.
   */
  forwardQuestions: boolean
  /** Model output kept in a result file; the remainder is cut with a marker. */
  maxResultChars: number
  /** Characters a `task` query may spend on the running task's progress samples. */
  maxProgressChars: number
  /** Fallback directory scan interval, in milliseconds. */
  sweepIntervalMs: number
}

/**
 * The fields the settings page edits, as the loader holds them.
 *
 * A volatile field is a reference the loader rewrites in place, which is how an
 * edit reaches a running plugin without remounting it.
 */
export interface InboxConfigVolatile {
  inboxDir: Volatile<string>
  autoWatch: Volatile<boolean>
  archiveAfterHours: Volatile<number>
  forwardApprovals: Volatile<boolean>
  forwardQuestions: Volatile<boolean>
  maxResultChars: Volatile<number>
  maxProgressChars: Volatile<number>
  sweepIntervalMs: Volatile<number>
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
    inboxDir: config.inboxDir.get(),
    autoWatch: config.autoWatch.get(),
    archiveAfterHours: config.archiveAfterHours.get(),
    forwardApprovals: config.forwardApprovals.get(),
    forwardQuestions: config.forwardQuestions.get(),
    maxResultChars: config.maxResultChars.get(),
    maxProgressChars: config.maxProgressChars.get(),
    sweepIntervalMs: config.sweepIntervalMs.get(),
  }
}

/**
 * Decide what to watch when the plugin loads.
 *
 * Watching starts three ways: `autoWatch` (on unless a deployment turns it
 * off), a directory named in `inboxDir`, or an exported `DSH_INBOX_DIR`. All
 * three resolve through {@link defaultInboxDir}, so the directory this side
 * watches and the directory the client script writes into are the same by
 * construction rather than by a second setting an operator has to keep in sync.
 * A deployment that sets `autoWatch: false` and names neither stays inert until
 * `/inbox on`, which is what a harness that is not serving an upstream agent
 * should do.
 * @param settings - resolved configuration.
 * @param env - environment to read `DSH_INBOX_DIR` from.
 * @returns the directory to watch at load, or `undefined` to wait for a command.
 */
export function startupInboxDir(
  settings: InboxConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (settings.inboxDir !== '') return settings.inboxDir
  const named = env.DSH_INBOX_DIR?.trim()
  if (settings.autoWatch || (named !== undefined && named !== '')) return defaultInboxDir(env)
  return undefined
}

/**
 * Schema for {@link InboxConfigInput}.
 *
 * The defaults describe a worker that is already listening when it loads:
 * `autoWatch` is on, so the default inbox becomes the rendezvous without anyone
 * typing a command, and a restart is invisible to the upstream. A deployment
 * that is not serving an upstream agent turns that off with `autoWatch: false`
 * while naming no `inboxDir` and exporting no `DSH_INBOX_DIR`, which keeps the
 * plugin inert until `/inbox on`. Archiving is off by default: moving a file the
 * upstream has not read yet is worse than a directory that grows.
 */
export const Config = z.object({
  inboxDir: z.string().default('').volatile(),
  autoWatch: z.boolean().default(true).volatile(),
  archiveAfterHours: z.natural().default(0).volatile(),
  forwardApprovals: z.boolean().default(true).volatile(),
  forwardQuestions: z.boolean().default(true).volatile(),
  maxResultChars: z.natural().min(1).default(20000).volatile(),
  maxProgressChars: z.natural().min(1).default(2000).volatile(),
  sweepIntervalMs: z.natural().min(50).default(1000).volatile(),
})
