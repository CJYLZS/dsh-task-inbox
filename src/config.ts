/**
 * Plugin configuration, changeable from cordis.yml.
 *
 * Every field is a deployment choice: which directory the upstream agent writes
 * into, how long one task may run, and how much model output survives into the
 * result file. Protocol constants — the file names, the frontmatter keys, the
 * atomic-write rule — live in `protocol.ts` and are not configurable, because
 * the upstream agent reads them.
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
 * @param env - environment to read `DSH_HOME` from.
 * @returns the absolute default inbox directory.
 */
export function defaultInboxDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim()
  const home = configured !== undefined && configured !== '' ? configured : join(homedir(), DSH_HOME_DIR_NAME)
  return join(home, INBOX_DIR_NAME)
}

/** Resolved plugin configuration. */
export interface InboxConfig {
  /** Absolute inbox directory; empty means "not configured, wait for `/inbox on`". */
  inboxDir: string
  /** Wall clock one task may run when its file omits `timeout_sec`. */
  defaultTimeoutSec: number
  /** Model output kept in a result file; the remainder is cut with a marker. */
  maxResultChars: number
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
  defaultTimeoutSec: Volatile<number>
  maxResultChars: Volatile<number>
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
    defaultTimeoutSec: config.defaultTimeoutSec.get(),
    maxResultChars: config.maxResultChars.get(),
    sweepIntervalMs: config.sweepIntervalMs.get(),
  }
}

/**
 * Schema for {@link InboxConfigInput}.
 *
 * The defaults describe a plugin that watches nothing until it is told where:
 * an inbox directory that does not exist yet is not a deployment choice, so
 * naming one is what starts the watcher.
 */
export const Config = z.object({
  inboxDir: z.string().default('').volatile(),
  defaultTimeoutSec: z.natural().min(1).default(300).volatile(),
  maxResultChars: z.natural().min(1).default(20000).volatile(),
  sweepIntervalMs: z.natural().min(50).default(1000).volatile(),
})
