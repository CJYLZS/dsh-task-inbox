/**
 * Direct, non-LLM file reading, editing, and writing through the host `ctx.fs`
 * service.
 *
 * `POST /v1/fs/read`, `POST /v1/fs/edit`, and `POST /v1/fs/write` reuse the
 * host filesystem service (`SandboxedFileSystem` locally, transparently
 * extended by `dsh-remote-development`'s `RoutingFileSystem` over SFTP for
 * remote anchors). Just like `src/exec.ts` consumes `ctx.get('shell')`, this
 * module duck-types `ctx.get('fs')` and reads it lazily on every call so this
 * plugin imports zero `@deepseek-ai/*` runtime packages beyond
 * `@deepseek-ai/schemastery`.
 *
 * @module dsh-task-inbox/fs
 */

import type { Context } from '@deepseek-ai/cordis'
import type { TaskMode } from './protocol.ts'
import { sandboxModeFor, type SandboxMode } from './session-port.ts'

/** Default line window size for `readFile` when `endLine` is omitted. */
export const DEFAULT_FS_READ_LINES = 200

/** Default character cap for `readFile` content. */
export const DEFAULT_FS_READ_MAX_CHARS = 16_000

/** Minimum allowed `maxChars` for `readFile`. */
export const MIN_FS_READ_MAX_CHARS = 256

/** Maximum allowed `maxChars` for `readFile`. */
export const MAX_FS_READ_MAX_CHARS = 200_000

/** Opaque target returned by `ctx.fs.resolve()`. */
export interface HostFsTargetLike {
  /** Opaque routing key (`rdv:...` for remote targets). */
  readonly targetKey: string
  /** Display path (remote POSIX path for remote targets). */
  readonly displayPath: string
}

/** Stat metadata returned by `ctx.fs.stat()`. */
export interface HostFsStatLike {
  /** Entry kind (`'file'`, `'directory'`, etc.). */
  readonly type: string
  /** Byte size when known. */
  readonly size?: number
  /** Opaque optimistic-concurrency version token when known. */
  readonly version?: string
}

/** Single literal edit request accepted by `ctx.fs.editText()`. */
export interface HostFsEditRequestLike {
  readonly oldString: string
  readonly newString: string
  readonly replaceAll?: boolean
}

/** Outcome returned by `ctx.fs.editText()`. */
export interface HostFsEditOutcomeLike {
  readonly version: string
  readonly before: string
  readonly after: string
}

/** Write guard accepted by `ctx.fs.writeText()`. */
export type HostFsWriteIntentLike =
  | { readonly kind: 'createIfAbsent' }
  | { readonly kind: 'replaceIfVersion'; readonly version: string }

/** Outcome returned by `ctx.fs.writeText()`. */
export interface HostFsWriteOutcomeLike {
  readonly operation: 'create' | 'update'
  readonly version: string
  readonly before: string | null
  readonly after: string
}

/** Per-call sandbox policy passed to `ctx.fs.editText()` / `writeText()`. */
export interface HostFsSandboxPolicyLike {
  readonly mode: SandboxMode
  readonly workspaceRoot: string
  readonly writableRoots: readonly string[]
  readonly additionalWritableRoots?: readonly string[]
}

/**
 * Duck-typed `ctx.fs` surface from `@deepseek-ai/dsh-fs` /
 * `@deepseek-ai/dsh-fs-sandbox` / `dsh-remote-development`.
 */
export interface HostFsLike {
  resolve(p: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<HostFsTargetLike>
  stat?(target: HostFsTargetLike, signal?: AbortSignal): Promise<HostFsStatLike | undefined>
  readText(target: HostFsTargetLike, signal?: AbortSignal): Promise<string>
  editText(
    target: HostFsTargetLike,
    edit: HostFsEditRequestLike,
    expected?: { version: string },
    signal?: AbortSignal,
    sandboxPolicy?: HostFsSandboxPolicyLike,
  ): Promise<HostFsEditOutcomeLike>
  writeText(
    target: HostFsTargetLike,
    content: string,
    expected?: HostFsWriteIntentLike,
    signal?: AbortSignal,
    sandboxPolicy?: HostFsSandboxPolicyLike,
  ): Promise<HostFsWriteOutcomeLike>
}

/** Input to {@link FsPort.readFile}. */
export interface FsReadInput {
  /** Resolved working directory (local path or remote anchor dir). */
  readonly cwd: string
  /** Relative or absolute path to read. */
  readonly path: string
  /** Annotated remote coordinate (`user@host:/path`), when remote. */
  readonly remote?: string
  /** 1-based inclusive start line (defaults to 1). */
  readonly startLine?: number
  /** 1-based inclusive end line (defaults to `startLine + 199`). */
  readonly endLine?: number
  /** Character cap for returned content (defaults to 16000). */
  readonly maxChars?: number
  /** Cancellation signal. */
  readonly signal?: AbortSignal
}

/** Outcome of {@link FsPort.readFile}. */
export interface FsReadResult {
  readonly ok: true
  readonly path: string
  readonly cwd: string
  readonly remote?: string
  readonly totalLines: number
  readonly startLine: number
  readonly endLine: number
  readonly truncated: boolean
  readonly version?: string
  readonly content: string
}

/** One exact-match edit item. */
export interface FsEditItem {
  readonly target: string
  readonly replacement: string
  readonly replaceAll?: boolean
}

/** Input to {@link FsPort.editFile}. */
export interface FsEditInput {
  /** Resolved working directory (local path or remote anchor dir). */
  readonly cwd: string
  /** Relative or absolute path to edit. */
  readonly path: string
  /** Annotated remote coordinate (`user@host:/path`), when remote. */
  readonly remote?: string
  /** Sandbox mode (defaults to `'edit'`). */
  readonly mode?: TaskMode
  /** Non-empty ordered list of exact-match edits. */
  readonly edits: readonly FsEditItem[]
  /** Optional optimistic-concurrency version token. */
  readonly expectedVersion?: string
  /** Cancellation signal. */
  readonly signal?: AbortSignal
}

/** Outcome of {@link FsPort.editFile}. */
export interface FsEditResult {
  readonly ok: true
  readonly path: string
  readonly cwd: string
  readonly remote?: string
  readonly editsApplied: number
  readonly version: string
  readonly diff: string
}

/** Input to {@link FsPort.writeFile}. */
export interface FsWriteInput {
  /** Resolved working directory (local path or remote anchor dir). */
  readonly cwd: string
  /** Relative or absolute path to write. */
  readonly path: string
  /** Annotated remote coordinate (`user@host:/path`), when remote. */
  readonly remote?: string
  /** Sandbox mode (defaults to `'edit'`). */
  readonly mode?: TaskMode
  /** Full UTF-8 text content to write. */
  readonly content: string
  /** Refuse if the target already exists. */
  readonly createOnly?: boolean
  /** Optional optimistic-concurrency version token. */
  readonly expectedVersion?: string
  /** Cancellation signal. */
  readonly signal?: AbortSignal
}

/** Outcome of {@link FsPort.writeFile}. */
export interface FsWriteResult {
  readonly ok: true
  readonly path: string
  readonly cwd: string
  readonly remote?: string
  readonly operation: 'create' | 'update'
  readonly bytes: number
  readonly lines: number
  readonly version: string
}

/** The non-LLM filesystem surface consumed by {@link WorkerEngine}. */
export interface FsPort {
  isAvailable?(): boolean
  readFile(input: FsReadInput): Promise<FsReadResult>
  editFile(input: FsEditInput): Promise<FsEditResult>
  writeFile(input: FsWriteInput): Promise<FsWriteResult>
}

/** Failure for "no `ctx.fs` service is mounted". */
export class FsUnavailableError extends Error {
  readonly code = 'fs-unavailable'

  constructor(message: string) {
    super(message)
    this.name = 'FsUnavailableError'
  }
}

/** Failure carrying a host-compatible `FS_*` error code. */
export class FsOperationError extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = 'FsOperationError'
    this.code = code
  }
}

/** Test whether a thrown value is {@link FsUnavailableError}. */
export function isFsUnavailableError(error: unknown): boolean {
  return error instanceof FsUnavailableError
    || (typeof error === 'object' && error !== null
      && (error as { code?: unknown }).code === 'fs-unavailable')
}

/** Read a string `.code` from any thrown error, if present. */
export function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Filesystem service, when the composition mounts one.
     *
     * Optional because the owning package is not a dependency: a composition
     * without it reports `503 fs-unavailable` on `/v1/fs/*` instead of failing
     * to load.
     */
    fs?: HostFsLike
  }
}

/**
 * Split text into logical lines without creating a phantom trailing line for a
 * final newline.
 * @param text - UTF-8 text.
 * @returns array of lines without line terminators.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n?/gu, '\n')
  const parts = normalized.split('\n')
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop()
  }
  return parts
}

function detectCrlf(raw: string): boolean {
  const sample = raw.slice(0, 4096)
  const crlf = sample.split('\r\n').length - 1
  const lf = sample.split('\n').length - 1 - crlf
  return crlf > lf
}

function countOccurrences(content: string, needle: string): number {
  let count = 0
  let index = 0
  for (;;) {
    const found = content.indexOf(needle, index)
    if (found === -1) return count
    count += 1
    index = found + needle.length
  }
}

interface DiffOp {
  readonly kind: ' ' | '-' | '+'
  readonly line: string
}

/**
 * Build a compact unified diff with hunk headers (`@@ -a,b +c,d @@`) and
 * `contextLines` surrounding context lines, using only pure JS.
 * @param before - normalized LF text before the edit.
 * @param after - normalized LF text after the edit.
 * @param contextLines - unchanged context lines kept around each change.
 * @returns unified diff text (empty string when identical).
 */
export function buildCompactUnifiedDiff(before: string, after: string, contextLines = 2): string {
  const oldLines = splitLines(before)
  const newLines = splitLines(after)
  if (oldLines.length === newLines.length && oldLines.every((line, i) => line === newLines[i])) {
    return ''
  }

  // Trim identical prefix and suffix first so small edits in large files stay
  // O(changed_window^2) rather than O(total_lines^2).
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < minLen - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix)
  const newMid = newLines.slice(prefix, newLines.length - suffix)

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: ' ', line: oldLines[i]! })

  // Bound DP table size so huge rewrites degrade cleanly to a single replace hunk.
  const MAX_DP_CELLS = 400_000
  if (oldMid.length * newMid.length <= MAX_DP_CELLS) {
    const m = oldMid.length
    const n = newMid.length
    const dp = new Int32Array((m + 1) * (n + 1))
    const stride = n + 1
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1
        } else {
          const down = dp[(i + 1) * stride + j]!
          const right = dp[i * stride + (j + 1)]!
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m || j < n) {
      if (i < m && j < n && oldMid[i] === newMid[j]) {
        ops.push({ kind: ' ', line: oldMid[i]! })
        i += 1
        j += 1
      } else if (i < m && (j === n || dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!)) {
        ops.push({ kind: '-', line: oldMid[i]! })
        i += 1
      } else {
        ops.push({ kind: '+', line: newMid[j]! })
        j += 1
      }
    }
  } else {
    for (const line of oldMid) ops.push({ kind: '-', line })
    for (const line of newMid) ops.push({ kind: '+', line })
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    ops.push({ kind: ' ', line: oldLines[i]! })
  }

  // Group non-context ops into hunks with `contextLines` of padding.
  const changeIndices: number[] = []
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.kind !== ' ') changeIndices.push(idx)
  }
  if (changeIndices.length === 0) return ''

  const ranges: Array<{ start: number; end: number }> = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(ops.length - 1, idx + contextLines)
    const prev = ranges[ranges.length - 1]
    if (prev !== undefined && start <= prev.end + 1) {
      prev.end = end
    } else {
      ranges.push({ start, end })
    }
  }

  // Precompute 1-based line numbers before each op.
  const oldPos: number[] = new Array(ops.length)
  const newPos: number[] = new Array(ops.length)
  let oLine = 1
  let nLine = 1
  for (let idx = 0; idx < ops.length; idx += 1) {
    oldPos[idx] = oLine
    newPos[idx] = nLine
    const kind = ops[idx]!.kind
    if (kind !== '+') oLine += 1
    if (kind !== '-') nLine += 1
  }

  const out: string[] = []
  for (const range of ranges) {
    let oldCount = 0
    let newCount = 0
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const kind = ops[idx]!.kind
      if (kind !== '+') oldCount += 1
      if (kind !== '-') newCount += 1
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldPos[range.start]! - 1) : oldPos[range.start]!
    const newStart = newCount === 0 ? Math.max(0, newPos[range.start]! - 1) : newPos[range.start]!
    out.push(`@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`)
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const op = ops[idx]!
      out.push(`${op.kind}${op.line}`)
    }
  }
  return out.join('\n')
}

function buildSandboxPolicy(mode: TaskMode, cwd: string): HostFsSandboxPolicyLike {
  return {
    mode: sandboxModeFor(mode),
    workspaceRoot: cwd,
    writableRoots: mode === 'edit' ? [cwd] : [],
    ...(mode === 'edit' ? { additionalWritableRoots: [cwd] } : {}),
  }
}

/**
 * Build the lazy filesystem port over one plugin context.
 * @param ctx - plugin context.
 * @returns the port to inject into {@link WorkerEngine}.
 */
export function createFsPort(ctx: Context): FsPort {
  const service = (): HostFsLike | undefined => ctx.get('fs')
  const requireFs = (): HostFsLike => {
    const fs = service()
    if (fs === undefined) {
      throw new FsUnavailableError(
        'fs-unavailable: cannot perform file operations because the filesystem service'
        + ' (@deepseek-ai/dsh-fs) is not mounted in this composition',
      )
    }
    return fs
  }

  return {
    isAvailable(): boolean {
      return service() !== undefined
    },

    async readFile(input: FsReadInput): Promise<FsReadResult> {
      const fs = requireFs()
      const target = await fs.resolve(input.path, {
        cwd: input.cwd,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const stat = fs.stat === undefined ? undefined : await fs.stat(target, input.signal)
      const raw = await fs.readText(target, input.signal)
      const allLines = splitLines(raw)
      const totalLines = allLines.length

      const maxChars = Math.min(
        MAX_FS_READ_MAX_CHARS,
        Math.max(MIN_FS_READ_MAX_CHARS, input.maxChars ?? DEFAULT_FS_READ_MAX_CHARS),
      )

      if (totalLines === 0) {
        return {
          ok: true,
          path: target.displayPath,
          cwd: input.cwd,
          ...(input.remote === undefined ? {} : { remote: input.remote }),
          totalLines: 0,
          startLine: 0,
          endLine: 0,
          truncated: false,
          ...(stat?.version === undefined ? {} : { version: stat.version }),
          content: '',
        }
      }

      const requestedStart = Math.max(1, input.startLine ?? 1)
      const startLine = Math.min(requestedStart, totalLines)
      const requestedEnd = input.endLine ?? (startLine + DEFAULT_FS_READ_LINES - 1)
      const clampedEnd = Math.min(totalLines, Math.max(startLine, requestedEnd))

      const selected: string[] = []
      let usedChars = 0
      let truncated = clampedEnd < totalLines
      let actualEnd = startLine - 1

      for (let lineNo = startLine; lineNo <= clampedEnd; lineNo += 1) {
        const line = allLines[lineNo - 1]!
        const addition = selected.length === 0 ? line.length : line.length + 1
        if (usedChars + addition > maxChars) {
          if (selected.length === 0) {
            selected.push(line.slice(0, maxChars))
            actualEnd = lineNo
          }
          truncated = true
          break
        }
        selected.push(line)
        usedChars += addition
        actualEnd = lineNo
      }

      return {
        ok: true,
        path: target.displayPath,
        cwd: input.cwd,
        ...(input.remote === undefined ? {} : { remote: input.remote }),
        totalLines,
        startLine,
        endLine: actualEnd,
        truncated,
        ...(stat?.version === undefined ? {} : { version: stat.version }),
        content: selected.join('\n'),
      }
    },

    async editFile(input: FsEditInput): Promise<FsEditResult> {
      const fs = requireFs()
      const mode: TaskMode = input.mode ?? 'edit'
      if (mode === 'read-only') {
        throw new FsOperationError(
          `cannot edit "${input.path}": file mutation denied under read-only mode`,
          'FS_SANDBOX_DENIED',
        )
      }
      if (input.edits.length === 0) {
        throw new FsOperationError('edits must contain at least one edit item', 'FS_EDIT_NOT_FOUND')
      }
      for (const item of input.edits) {
        if (typeof item.target !== 'string' || item.target.length === 0) {
          throw new FsOperationError('every edit target must be a non-empty string', 'FS_EDIT_NOT_FOUND')
        }
      }

      const target = await fs.resolve(input.path, {
        cwd: input.cwd,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const policy = buildSandboxPolicy(mode, input.cwd)

      if (input.edits.length === 1) {
        const only = input.edits[0]!
        const outcome = await fs.editText(
          target,
          {
            oldString: only.target,
            newString: only.replacement,
            ...(only.replaceAll === undefined ? {} : { replaceAll: only.replaceAll }),
          },
          input.expectedVersion === undefined ? undefined : { version: input.expectedVersion },
          input.signal,
          policy,
        )
        return {
          ok: true,
          path: target.displayPath,
          cwd: input.cwd,
          ...(input.remote === undefined ? {} : { remote: input.remote }),
          editsApplied: 1,
          version: outcome.version,
          diff: buildCompactUnifiedDiff(outcome.before, outcome.after),
        }
      }

      // Multi-edit: validate and apply every item in memory first so a later
      // mismatch never leaves a half-edited file on disk, then publish once
      // with an optimistic version guard.
      const stat = fs.stat === undefined ? undefined : await fs.stat(target, input.signal)
      if (input.expectedVersion !== undefined && stat?.version !== undefined && stat.version !== input.expectedVersion) {
        throw new FsOperationError(
          `"${target.displayPath}" changed since it was observed (stale version)`,
          'FS_STALE_VERSION',
        )
      }
      const raw = await fs.readText(target, input.signal)
      const crlf = detectCrlf(raw)
      const before = crlf ? raw.replaceAll('\r\n', '\n') : raw
      let current = before
      for (let idx = 0; idx < input.edits.length; idx += 1) {
        const item = input.edits[idx]!
        const oldNorm = item.target.replaceAll('\r\n', '\n')
        const newNorm = item.replacement.replaceAll('\r\n', '\n')
        const occurrences = countOccurrences(current, oldNorm)
        if (occurrences === 0) {
          throw new FsOperationError(
            `edit[${String(idx)}] target was not found in "${target.displayPath}"`,
            'FS_EDIT_NOT_FOUND',
          )
        }
        if (item.replaceAll !== true && occurrences > 1) {
          throw new FsOperationError(
            `edit[${String(idx)}] target matched ${String(occurrences)} times in "${target.displayPath}";`
            + ' provide a more specific target or set replaceAll to true',
            'FS_AMBIGUOUS_EDIT',
          )
        }
        current = current.split(oldNorm).join(newNorm)
      }

      const restored = crlf ? current.split('\n').join('\r\n') : current
      const guardVersion = input.expectedVersion ?? stat?.version
      const outcome = await fs.writeText(
        target,
        restored,
        guardVersion === undefined ? undefined : { kind: 'replaceIfVersion', version: guardVersion },
        input.signal,
        policy,
      )
      return {
        ok: true,
        path: target.displayPath,
        cwd: input.cwd,
        ...(input.remote === undefined ? {} : { remote: input.remote }),
        editsApplied: input.edits.length,
        version: outcome.version,
        diff: buildCompactUnifiedDiff(before, current),
      }
    },

    async writeFile(input: FsWriteInput): Promise<FsWriteResult> {
      const fs = requireFs()
      const mode: TaskMode = input.mode ?? 'edit'
      if (mode === 'read-only') {
        throw new FsOperationError(
          `cannot write "${input.path}": file mutation denied under read-only mode`,
          'FS_SANDBOX_DENIED',
        )
      }
      const target = await fs.resolve(input.path, {
        cwd: input.cwd,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const policy = buildSandboxPolicy(mode, input.cwd)
      const intent: HostFsWriteIntentLike | undefined = input.createOnly === true
        ? { kind: 'createIfAbsent' }
        : input.expectedVersion === undefined
          ? undefined
          : { kind: 'replaceIfVersion', version: input.expectedVersion }
      const outcome = await fs.writeText(target, input.content, intent, input.signal, policy)
      return {
        ok: true,
        path: target.displayPath,
        cwd: input.cwd,
        ...(input.remote === undefined ? {} : { remote: input.remote }),
        operation: outcome.operation,
        bytes: Buffer.byteLength(input.content, 'utf8'),
        lines: splitLines(input.content).length,
        version: outcome.version,
      }
    },
  }
}
