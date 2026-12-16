/**
 * The optional `remoteDevelopment` port, reached without importing its owner.
 *
 * `dsh-remote-development` registers a secret-free service under
 * `remoteDevelopment` so sibling plugins can discover configured machines and
 * anchors, ensure an anchor on demand, and map a local anchor path back to its
 * remote coordinates. That package is deliberately not a dependency of this
 * one — it owns process-level state, and a second copy loaded for its types
 * alone would be a silent fault — so the surface is declared here as a plain
 * duck type and resolved through `ctx.get('remoteDevelopment')` on every call.
 * A composition that mounts no remote plugin simply gets `undefined` there,
 * which the port reports as unavailable rather than as an error.
 *
 * Nothing here imports a `@deepseek-ai/*` package at runtime.
 *
 * @module dsh-task-inbox/remote
 */

import type { Context } from '@deepseek-ai/cordis'

/**
 * One configured remote machine, without any credential material.
 *
 * Field-for-field the summary `dsh-remote-development` publishes: a machine a
 * caller may name, display, and serialize, and nothing a login could use.
 */
export interface RemoteMachineSummary {
  /** Stable machine identity; the unambiguous way to name it. */
  id: string
  /** Human-readable machine name configured by the operator. */
  name: string
  /**
   * Machine transport: SSH or a local WSL distribution.
   *
   * Optional for backward compatibility with older `dsh-remote-development`
   * releases that published only SSH machines; an absent value means `'ssh'`.
   */
  kind?: 'ssh' | 'wsl'
  /** WSL distribution name when `kind === 'wsl'`. */
  distro?: string
  /** Remote host name or address. */
  host: string
  /** Remote SSH port. */
  port: number
  /** Remote login user. */
  username: string
  /** Configured default workspace on the machine. */
  workspace: string
  /** Presentation color the operator picked for the machine. */
  color: string
}

/** One anchor, joined with the configured machine behind it when there is one. */
export interface RemoteAnchorSummary {
  /** Local anchor directory a session or command is rooted in. */
  dir: string
  /**
   * Anchor transport: SSH or a local WSL distribution.
   *
   * Optional for backward compatibility with older `dsh-remote-development`
   * releases that published only SSH anchors; an absent value means `'ssh'`.
   */
  kind?: 'ssh' | 'wsl'
  /** WSL distribution name when `kind === 'wsl'`. */
  distro?: string
  /** Remote host the anchor maps onto. */
  host: string
  /** Remote SSH port. */
  port: number
  /** Remote login user. */
  username: string
  /** Remote directory (or mapped subdirectory for `anchorForPath`). */
  remotePath: string
  /** The serving machine's id, or '' when no configured machine matches. */
  machineId: string
  /** The serving machine's name, or '' when no configured machine matches. */
  machineName: string
}

/** The outcome of ensuring an anchor for one machine and remote path. */
export interface EnsureAnchorResult {
  /** Local anchor directory; the `cwd` a task or command then runs in. */
  dir: string
  /** Normalized absolute remote path. */
  remotePath: string
  /** Machine the anchor was ensured on. */
  machine: RemoteMachineSummary
}

/**
 * The `remoteDevelopment` surface this plugin consumes.
 *
 * Synchronous because the service it mirrors is: listing and mapping are
 * in-memory reads, and ensuring an anchor only creates a local directory.
 * `isAvailable` is optional so a plain object carrying just the four service
 * methods is a complete port; the lazy adapter from {@link createRemotePort}
 * supplies it.
 */
export interface RemoteDevelopmentPort {
  /** Whether the underlying service is mounted right now. */
  isAvailable?(): boolean

  /**
   * Every configured machine, secret-free.
   * @returns the machine summaries, in registry order.
   */
  listMachines(): RemoteMachineSummary[]

  /**
   * Every anchor, joined with its configured machine.
   * @returns the anchor summaries.
   */
  listAnchors(): RemoteAnchorSummary[]

  /**
   * Ensure the anchor for one remote directory on one machine.
   * @param machineQuery - machine id, name, `user@host:port`, `user@host`, or host.
   * @param remotePath - absolute remote directory.
   * @returns the anchor directory, normalized path, and machine summary.
   */
  ensureAnchor(machineQuery: string, remotePath: string): EnsureAnchorResult

  /**
   * Map a local path back to its anchor and remote coordinates.
   * @param localPath - local path to classify.
   * @returns the anchor summary, or `null` when the path is not under an anchor.
   */
  anchorForPath(localPath: string): RemoteAnchorSummary | null
}

/** One remote target as a caller names it: a machine query and a remote path. */
export interface RemoteTargetInput {
  /** Machine id, name, `user@host:port`, `user@host`, or host. */
  machine: string
  /** Absolute path on that machine. */
  path: string
}

/**
 * Failure for "no remote-development service is mounted".
 *
 * Tagged with a stable `code` so the HTTP surface can answer
 * `remote-development-unavailable` without comparing message text.
 */
export class RemoteDevelopmentUnavailableError extends Error {
  /** Stable failure code the transport reports. */
  readonly code = 'remote-development-unavailable'

  /**
   * @param message - what the caller tried to do without the service.
   */
  constructor(message: string) {
    super(message)
    this.name = 'RemoteDevelopmentUnavailableError'
  }
}

/**
 * Test whether one thrown value is the unavailable-remote failure.
 * @param error - thrown value.
 * @returns whether it carries this module's unavailable code.
 */
export function isRemoteDevelopmentUnavailable(error: unknown): boolean {
  return error instanceof RemoteDevelopmentUnavailableError
    || (typeof error === 'object' && error !== null
      && (error as { code?: unknown }).code === 'remote-development-unavailable')
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Remote-development service, when the composition mounts one.
     *
     * Optional because the owning package is not a dependency: a composition
     * without it has no remotes, and every remote surface reports exactly that
     * instead of failing to load.
     */
    remoteDevelopment?: RemoteDevelopmentPort
  }
}

/**
 * Render one remote target as `user@host:/remote/path` or `wsl:<distro>:/remote/path`.
 *
 * For SSH, port `22` is the SSH default and is left out — it is noise in every
 * line a human reads — while any other port is spelled
 * `user@host:port:/remote/path` so the coordinates stay unambiguous.
 *
 * A WSL anchor's transport coordinates are meaningless (`host` is a synthetic
 * `wsl`, `port` is `0`), so a WSL target is always rendered from its
 * distribution (falling back to the host, then `default`) as
 * `wsl:<distro>:<remotePath>`. An absent `kind` means `'ssh'`, preserving the
 * behavior of older remote-development releases.
 * @param info - remote coordinates to render.
 * @returns the target text.
 */
export function formatRemoteTarget(info: {
  readonly kind?: 'ssh' | 'wsl' | undefined
  readonly distro?: string | undefined
  readonly username?: string | undefined
  readonly host?: string | undefined
  readonly port?: number | undefined
  readonly remotePath: string
}): string {
  if (info.kind === 'wsl') {
    const distro = info.distro || info.host || 'default'
    return `wsl:${distro}:${info.remotePath}`
  }
  return info.port === 22
    ? `${info.username}@${info.host}:${info.remotePath}`
    : `${info.username}@${info.host}:${String(info.port)}:${info.remotePath}`
}

/**
 * Build the lazy remote port over one plugin context.
 *
 * `ctx.get('remoteDevelopment')` is read on every call, never captured at
 * construction: the remote plugin may load after this one, unload, or be
 * hot-reloaded, and a captured service would go stale in each of those cases.
 * Reads that can answer "nothing" (`anchorForPath`, `isAvailable`) do so when
 * no service is mounted; the operations that need a machine or an anchor throw
 * {@link RemoteDevelopmentUnavailableError}.
 * @param ctx - plugin context.
 * @returns the port to inject into the worker engine.
 */
export function createRemotePort(ctx: Context): RemoteDevelopmentPort {
  const service = (): RemoteDevelopmentPort | undefined => ctx.get('remoteDevelopment')
  const requireService = (what: string): RemoteDevelopmentPort => {
    const found = service()
    if (found === undefined) {
      throw new RemoteDevelopmentUnavailableError(
        `remote-development-unavailable: cannot ${what} because the remote-development`
        + ' service (dsh-remote-development) is not mounted in this composition',
      )
    }
    return found
  }
  return {
    isAvailable(): boolean {
      return service() !== undefined
    },
    listMachines(): RemoteMachineSummary[] {
      return requireService('list remote machines').listMachines()
    },
    listAnchors(): RemoteAnchorSummary[] {
      return requireService('list remote anchors').listAnchors()
    },
    ensureAnchor(machineQuery: string, remotePath: string): EnsureAnchorResult {
      return requireService('ensure a remote anchor').ensureAnchor(machineQuery, remotePath)
    },
    anchorForPath(localPath: string): RemoteAnchorSummary | null {
      const found = service()
      return found === undefined ? null : found.anchorForPath(localPath)
    },
  }
}
