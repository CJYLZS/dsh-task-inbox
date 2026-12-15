/**
 * Direct, non-LLM command execution through the host shell service.
 *
 * `POST /v1/exec` is the one surface that runs a command without spending a
 * model turn on it: resolve a spec through `shell.resolve()`, spawn it with
 * `shell.execute()`, and report the foreground projection `result()`. The
 * `shell` service belongs to `@deepseek-ai/dsh-shell`, which is deliberately
 * not a dependency of this plugin — loading a second copy of a host package is
 * exactly the failure this plugin's import discipline exists to prevent — so
 * the seam is declared here as a duck type and read through
 * `ctx.get('shell')` on every call. A composition with no shell executor
 * reports `shell-unavailable` instead of failing to load.
 *
 * The task mode maps onto the sandbox mode the same way a dispatched
 * conversation's does (`read-only` → `read-only`, `edit` → `workspace-write`,
 * `full-access` → `danger-full-access`): what an exec caller asks for is the
 * confinement it gets, with no separate switch to widen it.
 *
 * Nothing here imports a `@deepseek-ai/*` package at runtime beyond this
 * package's own session-port mapping.
 *
 * @module dsh-task-inbox/exec
 */

import type { Context } from '@deepseek-ai/cordis'
import type { TaskMode } from './protocol.ts'
import { sandboxModeFor, type SandboxMode } from './session-port.ts'

/** Timeout an exec call applies when the caller names none, in milliseconds. */
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000

/** Shortest timeout an exec caller may name, in milliseconds. */
export const MIN_EXEC_TIMEOUT_MS = 1_000

/** Longest timeout an exec caller may name, in milliseconds. */
export const MAX_EXEC_TIMEOUT_MS = 600_000

/** One captured stream as the shell service reports it, possibly truncated. */
export interface ShellCollectedOutputLike {
  /** Collected text — the tail of the stream when truncated. */
  readonly text: string
  /** Whether bytes were dropped from `text`. */
  readonly truncated?: boolean
  /** Path to a file holding the complete stream, when truncated and available. */
  readonly spillPath?: string
}

/**
 * Sandbox policy for one exec call.
 *
 * `workspaceRoot` is the host policy's own field — the directory a
 * `workspace-write` run may write under — and `writableRoots` carries the same
 * directory under the spelling this plugin's exec contract names, so a
 * consumer reading either one confines the run to the requested directory.
 * `additionalWritableRoots` repeats it as the host's extra-roots field for an
 * `edit` run.
 */
export interface ShellSandboxPolicyLike {
  /** File-effect mode the command runs under. */
  readonly mode: SandboxMode
  /** Directory `workspace-write` may write under. */
  readonly workspaceRoot: string
  /** Writable roots for an `edit` run; empty for every other mode. */
  readonly writableRoots: readonly string[]
  /** Extra writable roots, present only for an `edit` run. */
  readonly additionalWritableRoots?: readonly string[]
}

/** One caller request to the shell service, before resolution. */
export interface ShellExecRequestLike {
  /** Command line to run. */
  readonly command: string
  /** Working directory the command runs in. */
  readonly workdir?: string
  /** Timeout in milliseconds; the executor caps it. */
  readonly timeoutMs?: number
  /** Cancellation; the executor kills the command when it fires. */
  readonly signal?: AbortSignal
  /** Fully resolved per-call sandbox policy. */
  readonly sandboxPolicy?: ShellSandboxPolicyLike
}

/**
 * A resolved execution spec, opaque to this plugin.
 *
 * `resolve()` fills and caps the required fields; what it returns is handed
 * straight back to `execute()`, so only the pass-through shape is declared.
 */
export interface ShellExecSpecLike {
  /** Command line the spec runs. */
  readonly command: string
  /** Resolved working directory. */
  readonly workdir: string
  /** Resolved timeout in milliseconds. */
  readonly timeoutMs: number
  /** Any further fields the executor resolved; carried through untouched. */
  readonly [key: string]: unknown
}

/** The foreground outcome of one shell execution. */
export interface ShellRunResultLike {
  /** Exit code; `null` when the process died from a signal or never ran. */
  readonly exitCode: number | null
  /** Terminating signal, or `null` when none was reported. */
  readonly signal: string | null
  /** Whether the executor's own timeout was the first cause to cut it short. */
  readonly timedOut: boolean
  /** Whether the caller's signal was the first cause to kill it. */
  readonly aborted: boolean
  /** Captured stdout, as collected text or the shell's output record. */
  readonly stdout: ShellCollectedOutputLike | string
  /** Captured stderr, as collected text or the shell's output record. */
  readonly stderr: ShellCollectedOutputLike | string
}

/** The handle `execute()` returns: the foreground projection is `result()`. */
export interface ShellExecutionLike {
  /**
   * Settle when the process closes, with split captured streams.
   * @returns the settled foreground result.
   */
  result(): Promise<ShellRunResultLike>
}

/**
 * The `ctx.shell` surface this plugin consumes, duck-typed from
 * `@deepseek-ai/dsh-shell`: resolve a request into a spec, execute the spec,
 * and read the execution's foreground result.
 */
export interface ShellExecPort {
  /**
   * Apply executor defaults and caps to one request.
   * @param request - the caller's request.
   * @returns the fully specified spec to hand to `execute()`.
   */
  resolve(request: ShellExecRequestLike): ShellExecSpecLike | Promise<ShellExecSpecLike>

  /**
   * Prepare and spawn the command under one resolved spec.
   * @param spec - a resolved spec from `resolve()`.
   * @returns the execution handle, including its `result()` projection.
   */
  execute(spec: ShellExecSpecLike): Promise<ShellExecutionLike>
}

/** One direct command execution, as `POST /v1/exec` accepts it. */
export interface ExecCommandInput {
  /** Directory the command runs in (already resolved from `cwd` or `remote`). */
  readonly cwd: string
  /** Command line to run. */
  readonly command: string
  /** Requested behaviour; governs the sandbox mode. Defaults to `'read-only'`. */
  readonly mode?: TaskMode
  /** Timeout in milliseconds, `1000..600000`. Defaults to `30000`. */
  readonly timeoutMs?: number
  /** Remote target text (`user@host:/path`), when the directory is an anchor. */
  readonly remote?: string
  /** Cancellation; the executor kills the command when it fires. */
  readonly signal?: AbortSignal
}

/** The reported outcome of one direct command execution. */
export interface ExecCommandResult {
  /** Whether the command succeeded: exit 0, and neither timed out nor aborted. */
  readonly ok: boolean
  /** Directory the command ran in. */
  readonly cwd: string
  /** Remote target text, when the directory sits under a remote anchor. */
  readonly remote?: string
  /** Process exit code; `null` when it died from a signal or never ran. */
  readonly exitCode: number | null
  /** Terminating signal, or `null` when none was reported. */
  readonly signal: string | null
  /** Whether the executor's own timeout cut the command short. */
  readonly timedOut: boolean
  /** Whether the caller's signal killed the command. */
  readonly aborted: boolean
  /** Wall-clock milliseconds the execution took, as measured here. */
  readonly durationMs: number
  /** Captured stdout text. */
  readonly stdout: string
  /** Captured stderr text. */
  readonly stderr: string
  /** Whether captured stdout was cut to fit its budget. */
  readonly stdoutTruncated?: boolean
  /** Whether captured stderr was cut to fit its budget. */
  readonly stderrTruncated?: boolean
}

/**
 * The non-LLM execution surface the worker engine consumes.
 *
 * `execute` is the operation; `exec` is accepted as an alias spelling so a
 * host port answering to either name can be injected. `isAvailable` is
 * optional so a plain object with just `execute` is a complete port — the lazy
 * adapter from {@link createExecPort} supplies it.
 */
export interface ExecPort {
  /** Whether the underlying shell service is mounted right now. */
  isAvailable?(): boolean
  /**
   * Run one command directly, with no model turn.
   * @param input - the command, its directory, and its limits.
   * @returns how the command ended.
   */
  execute(input: ExecCommandInput): Promise<ExecCommandResult>
  /**
   * Alias spelling of {@link ExecPort.execute}.
   * @param input - the command, its directory, and its limits.
   * @returns how the command ended.
   */
  exec?(input: ExecCommandInput): Promise<ExecCommandResult>
}

/**
 * Failure for "no shell service is mounted".
 *
 * Tagged with a stable `code` so the HTTP surface can answer `503
 * shell-unavailable` without comparing message text.
 */
export class ShellUnavailableError extends Error {
  /** Stable failure code the transport reports. */
  readonly code = 'shell-unavailable'

  /**
   * @param message - what the caller tried to do without the service.
   */
  constructor(message: string) {
    super(message)
    this.name = 'ShellUnavailableError'
  }
}

/**
 * Test whether one thrown value is the shell-unavailable failure.
 * @param error - thrown value.
 * @returns whether it carries this module's unavailable code.
 */
export function isShellUnavailableError(error: unknown): boolean {
  return error instanceof ShellUnavailableError
    || (typeof error === 'object' && error !== null
      && (error as { code?: unknown }).code === 'shell-unavailable')
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Shell execution service, when the composition mounts one.
     *
     * Optional because the owning package is not a dependency: a composition
     * without it has no direct exec, and `POST /v1/exec` reports exactly that
     * instead of failing to load.
     */
    shell?: ShellExecPort
  }
}

/**
 * Read the text of one captured stream.
 * @param output - collected output record, or plain text from a leaner executor.
 * @returns the stream's text.
 */
function outputText(output: ShellCollectedOutputLike | string): string {
  return typeof output === 'string' ? output : output.text ?? ''
}

/**
 * Read whether one captured stream lost bytes to its budget.
 * @param output - collected output record, or plain text.
 * @returns whether the stream was truncated.
 */
function outputTruncated(output: ShellCollectedOutputLike | string): boolean {
  return typeof output === 'string' ? false : output.truncated === true
}

/**
 * Build the lazy exec port over one plugin context.
 *
 * `ctx.get('shell')` is read on every execution, never captured at
 * construction: the shell executor may load after this plugin, unload, or be
 * hot-reloaded, and a captured executor would go stale in each of those cases.
 * When no executor is mounted the execution throws
 * {@link ShellUnavailableError} rather than guessing at a process API.
 * @param ctx - plugin context.
 * @returns the port to inject into the worker engine.
 */
export function createExecPort(ctx: Context): ExecPort {
  const service = (): ShellExecPort | undefined => ctx.get('shell')
  const run = async (input: ExecCommandInput): Promise<ExecCommandResult> => {
    const shell = service()
    if (shell === undefined) {
      throw new ShellUnavailableError(
        'shell-unavailable: cannot execute a command because the shell service'
        + ' (@deepseek-ai/dsh-shell) is not mounted in this composition',
      )
    }
    const mode: TaskMode = input.mode ?? 'read-only'
    const timeoutMs = input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
    const startedAt = Date.now()
    const spec = await shell.resolve({
      // Strip a leading UTF-8 BOM (Windows PowerShell 5.1 pipes and BOM-encoded
      // files inject `\uFEFF`, which remote POSIX bash treats as part of the
      // first command name) and normalize Windows CRLF/CR to LF.
      command: input.command.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n'),
      workdir: input.cwd,
      timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      sandboxPolicy: {
        mode: sandboxModeFor(mode),
        workspaceRoot: input.cwd,
        writableRoots: mode === 'edit' ? [input.cwd] : [],
        ...(mode === 'edit' ? { additionalWritableRoots: [input.cwd] } : {}),
      },
    })
    const execution = await shell.execute(spec)
    const res = await execution.result()
    const stdoutTruncated = outputTruncated(res.stdout)
    const stderrTruncated = outputTruncated(res.stderr)
    return {
      ok: res.exitCode === 0 && res.timedOut !== true && res.aborted !== true,
      cwd: input.cwd,
      ...(input.remote === undefined ? {} : { remote: input.remote }),
      exitCode: res.exitCode ?? null,
      signal: res.signal ?? null,
      timedOut: res.timedOut === true,
      aborted: res.aborted === true,
      durationMs: Math.max(0, Date.now() - startedAt),
      stdout: outputText(res.stdout),
      stderr: outputText(res.stderr),
      ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
      ...(stderrTruncated ? { stderrTruncated: true } : {}),
    }
  }
  return {
    isAvailable(): boolean {
      return service() !== undefined
    },
    execute: run,
    exec: run,
  }
}
