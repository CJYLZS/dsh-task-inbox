/**
 * Tests for UTF-8 BOM / chunk decoding fixes and the non-LLM `ctx.fs`
 * (`read` / `edit` / `write`) port, HTTP routes, and CLI subcommands.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type {
  RunOptions,
  RunOutcome,
  SessionPort,
  SessionStatus,
  SessionSummary,
} from '../src/dispatch.ts'
import { createExecPort, type ExecPort, type ShellExecRequestLike, type ShellExecSpecLike } from '../src/exec.ts'
import {
  FsOperationError,
  buildCompactUnifiedDiff,
  createFsPort,
  isFsUnavailableError,
  splitLines,
  type HostFsEditOutcomeLike,
  type HostFsEditRequestLike,
  type HostFsLike,
  type HostFsSandboxPolicyLike,
  type HostFsStatLike,
  type HostFsTargetLike,
  type HostFsWriteIntentLike,
  type HostFsWriteOutcomeLike,
} from '../src/fs.ts'
import { InboxHttpServer } from '../src/http-server.ts'
import type {
  EnsureAnchorResult,
  RemoteAnchorSummary,
  RemoteDevelopmentPort,
  RemoteMachineSummary,
} from '../src/remote.ts'
import { WorkerEngine, type WorkerEngineConfig } from '../src/worker-engine.ts'

const CLI_PATH = resolve('skills/dsh-worker/scripts/dsh-inbox.mjs')

const createdDirs: string[] = []
const servers: InboxHttpServer[] = []

after(async () => {
  await Promise.all(servers.map(s => s.stop()))
  await Promise.all(createdDirs.map(d => rm(d, { recursive: true, force: true })))
})

const logger = {
  warn(_message: string): void {},
}

const TEST_CONFIG: WorkerEngineConfig = {
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 4000,
  maxProgressChars: 2000,
}

class StubSessionPort implements SessionPort {
  status(_sessionId: string): SessionStatus { return undefined }
  listSessions(): SessionSummary[] { return [] }
  async run(_options: RunOptions): Promise<RunOutcome> {
    return { status: 'done', sessionId: 's-stub', body: 'ok', toolCalls: 0 }
  }
}

/** In-memory fake `HostFsLike` matching `RoutingFileSystem` semantics. */
class MemoryHostFs implements HostFsLike {
  readonly files = new Map<string, { content: string; version: number }>()
  readonly lastPolicies: Array<HostFsSandboxPolicyLike | undefined> = []
  writeCount = 0

  seed(absKey: string, content: string): void {
    this.files.set(absKey, { content, version: 1 })
  }

  async resolve(p: string, opts?: { cwd?: string }): Promise<HostFsTargetLike> {
    const base = opts?.cwd ?? ''
    const displayPath = p.startsWith('/') ? p : (base.endsWith('/') ? `${base}${p}` : `${base}/${p}`)
    return { targetKey: displayPath, displayPath }
  }

  async stat(target: HostFsTargetLike): Promise<HostFsStatLike | undefined> {
    const entry = this.files.get(target.targetKey)
    if (!entry) return undefined
    return { type: 'file', size: Buffer.byteLength(entry.content, 'utf8'), version: `v${String(entry.version)}` }
  }

  async readText(target: HostFsTargetLike): Promise<string> {
    const entry = this.files.get(target.targetKey)
    if (!entry) throw new FsOperationError(`"${target.displayPath}" was not found`, 'FS_NOT_FOUND')
    return entry.content
  }

  async editText(
    target: HostFsTargetLike,
    edit: HostFsEditRequestLike,
    expected?: { version: string },
    _signal?: AbortSignal,
    sandboxPolicy?: HostFsSandboxPolicyLike,
  ): Promise<HostFsEditOutcomeLike> {
    this.lastPolicies.push(sandboxPolicy)
    if (sandboxPolicy?.mode === 'read-only') {
      throw new FsOperationError('denied', 'FS_SANDBOX_DENIED')
    }
    const entry = this.files.get(target.targetKey)
    if (!entry) throw new FsOperationError(`"${target.displayPath}" was not found`, 'FS_NOT_FOUND')
    if (expected && `v${String(entry.version)}` !== expected.version) {
      throw new FsOperationError('stale version', 'FS_STALE_VERSION')
    }
    const before = entry.content.replaceAll('\r\n', '\n')
    const oldNorm = edit.oldString.replaceAll('\r\n', '\n')
    const newNorm = edit.newString.replaceAll('\r\n', '\n')
    const parts = before.split(oldNorm)
    const count = parts.length - 1
    if (count === 0) throw new FsOperationError('not found', 'FS_EDIT_NOT_FOUND')
    if (!edit.replaceAll && count > 1) throw new FsOperationError('ambiguous', 'FS_AMBIGUOUS_EDIT')
    const after = parts.join(newNorm)
    entry.content = after
    entry.version += 1
    this.writeCount += 1
    return { version: `v${String(entry.version)}`, before, after }
  }

  async writeText(
    target: HostFsTargetLike,
    content: string,
    expected?: HostFsWriteIntentLike,
    _signal?: AbortSignal,
    sandboxPolicy?: HostFsSandboxPolicyLike,
  ): Promise<HostFsWriteOutcomeLike> {
    this.lastPolicies.push(sandboxPolicy)
    if (sandboxPolicy?.mode === 'read-only') {
      throw new FsOperationError('denied', 'FS_SANDBOX_DENIED')
    }
    const existing = this.files.get(target.targetKey)
    if (expected?.kind === 'createIfAbsent' && existing) {
      throw new FsOperationError('already exists', 'FS_NOT_OBSERVED')
    }
    if (expected?.kind === 'replaceIfVersion' && (!existing || `v${String(existing.version)}` !== expected.version)) {
      throw new FsOperationError('stale version', 'FS_STALE_VERSION')
    }
    const before = existing?.content ?? null
    const nextVersion = (existing?.version ?? 0) + 1
    this.files.set(target.targetKey, { content, version: nextVersion })
    this.writeCount += 1
    return {
      operation: existing ? 'update' : 'create',
      version: `v${String(nextVersion)}`,
      before,
      after: content,
    }
  }
}

function fakeCtx(services: Record<string, unknown>): Context {
  return {
    get(name: string): unknown {
      return services[name]
    },
  } as unknown as Context
}

function runCli(
  args: readonly string[],
  stdinChunks?: readonly (Buffer | string)[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', reject)
    child.on('close', (code) => {
      resolvePromise({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
    if (stdinChunks !== undefined) {
      for (const chunk of stdinChunks) {
        child.stdin.write(chunk)
      }
    }
    child.stdin.end()
  })
}

async function startServer(options: {
  fs?: HostFsLike
  exec?: ExecPort
  remoteDevelopment?: RemoteDevelopmentPort
}): Promise<{ endpointFile: string; server: InboxHttpServer }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-inbox-fs-'))
  createdDirs.push(dir)
  const endpointFile = join(dir, 'server.json')
  const server = new InboxHttpServer({
    createEngine: () => new WorkerEngine({
      port: new StubSessionPort(),
      config: () => TEST_CONFIG,
      logger,
      ...(options.fs === undefined ? {} : { fs: createFsPort(fakeCtx({ fs: options.fs })) }),
      ...(options.exec === undefined ? {} : { exec: options.exec }),
      ...(options.remoteDevelopment === undefined ? {} : { remoteDevelopment: options.remoteDevelopment }),
    }),
    endpointFile: () => endpointFile,
    logger,
  })
  servers.push(server)
  await server.start(0)
  return { endpointFile, server }
}

test('createExecPort strips leading UTF-8 BOM and normalizes CRLF to LF', async () => {
  let receivedCommand = ''
  const shell = {
    resolve(req: ShellExecRequestLike): ShellExecSpecLike {
      receivedCommand = req.command
      return { command: req.command, workdir: req.workdir ?? '', timeoutMs: req.timeoutMs ?? 1000 }
    },
    async execute() {
      return {
        async result() {
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: 'ok', stderr: '' }
        },
      }
    },
  }
  const exec = createExecPort(fakeCtx({ shell }))
  const res = await exec.execute({
    cwd: '/srv/app',
    command: '\uFEFFecho hello\r\npwd\r\n',
  })
  assert.equal(res.ok, true)
  assert.equal(receivedCommand, 'echo hello\npwd\n')
})

test('splitLines and buildCompactUnifiedDiff produce clean compact hunks', () => {
  assert.deepEqual(splitLines(''), [])
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b'])
  assert.deepEqual(splitLines('a\r\nb\r\n'), ['a', 'b'])

  const before = ['l1', 'l2', 'l3', 'old', 'l5', 'l6'].join('\n')
  const after = ['l1', 'l2', 'l3', 'new1', 'new2', 'l5', 'l6'].join('\n')
  const diff = buildCompactUnifiedDiff(before, after, 2)
  assert.equal(
    diff,
    [
      '@@ -2,5 +2,6 @@',
      ' l2',
      ' l3',
      '-old',
      '+new1',
      '+new2',
      ' l5',
      ' l6',
    ].join('\n'),
  )
  assert.equal(buildCompactUnifiedDiff('same\n', 'same\n'), '')
})

test('createFsPort reports fs-unavailable when ctx.fs is not mounted', async () => {
  const port = createFsPort(fakeCtx({}))
  assert.equal(port.isAvailable?.(), false)
  await assert.rejects(
    () => port.readFile({ cwd: '/srv/app', path: 'a.txt' }),
    (err: unknown) => isFsUnavailableError(err),
  )
})

test('createFsPort multi-edit validates atomically before writing and preserves CRLF', async () => {
  const mem = new MemoryHostFs()
  mem.seed('/srv/app/config.yaml', 'host: old\r\nport: 8080\r\n')
  const port = createFsPort(fakeCtx({ fs: mem }))

  // Second edit fails -> zero writes performed!
  await assert.rejects(
    () => port.editFile({
      cwd: '/srv/app',
      path: 'config.yaml',
      edits: [
        { target: 'host: old', replacement: 'host: new' },
        { target: 'nonexistent', replacement: 'x' },
      ],
    }),
    (err: unknown) => (err as { code?: string }).code === 'FS_EDIT_NOT_FOUND',
  )
  assert.equal(mem.writeCount, 0)
  assert.equal(mem.files.get('/srv/app/config.yaml')?.content, 'host: old\r\nport: 8080\r\n')

  // Valid multi-edit succeeds in one atomic write and preserves CRLF
  const res = await port.editFile({
    cwd: '/srv/app',
    path: 'config.yaml',
    edits: [
      { target: 'host: old', replacement: 'host: new' },
      { target: 'port: 8080', replacement: 'port: 9090' },
    ],
  })
  assert.equal(res.editsApplied, 2)
  assert.equal(res.version, 'v2')
  assert.equal(mem.writeCount, 1)
  assert.equal(mem.files.get('/srv/app/config.yaml')?.content, 'host: new\r\nport: 9090\r\n')
  assert.match(res.diff, /-host: old/)
  assert.match(res.diff, /\+port: 9090/)
})

test('CLI exec strips BOM and decodes multibyte UTF-8 split across stdin chunks', async () => {
  let seenCommand = ''
  const fakeExec: ExecPort = {
    async execute(input) {
      seenCommand = input.command
      return {
        ok: true,
        cwd: input.cwd,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        durationMs: 1,
        stdout: 'ok',
        stderr: '',
      }
    },
  }
  const { endpointFile } = await startServer({ exec: fakeExec })
  const bom = Buffer.from([0xef, 0xbb, 0xbf])
  // Split a 3-byte Chinese character ('中' = E4 B8 AD) across two chunks
  const msg = Buffer.from('echo 中文测试\n', 'utf8')
  const splitAt = msg.indexOf(0xe4) + 1
  const cli = await runCli(
    ['exec', '--endpoint', endpointFile, '--cwd', resolve('.')],
    [bom, msg.subarray(0, splitAt), msg.subarray(splitAt)],
  )
  assert.equal(cli.code, 0, cli.stderr)
  assert.equal(seenCommand, 'echo 中文测试\n')
})

test('CLI read / edit / write end-to-end over HTTP with remote anchor and error mapping', async () => {
  const mem = new MemoryHostFs()
  const anchorDir = resolve('virtual-anchor')
  mem.seed(`${anchorDir}/serve.sh`, '#!/usr/bin/env bash\nPORT=8000\necho "hi $PORT"\n')

  const remotePort: RemoteDevelopmentPort = {
    listMachines(): readonly RemoteMachineSummary[] { return [] },
    listAnchors(): readonly RemoteAnchorSummary[] { return [] },
    ensureAnchor(machine: string, remotePath: string): EnsureAnchorResult {
      return {
        dir: anchorDir,
        remotePath,
        machine: { id: 'm1', name: machine, host: '10.0.0.2', port: 22, username: 'dev', authType: 'agent' },
      }
    },
    anchorForPath(localPath: string): RemoteAnchorSummary | null {
      if (localPath !== anchorDir) return null
      return {
        dir: anchorDir,
        machineId: 'm1',
        machineName: 'wsl',
        host: '10.0.0.2',
        port: 22,
        username: 'dev',
        remotePath: '/srv/app',
      }
    },
  }

  const { endpointFile } = await startServer({ fs: mem, remoteDevelopment: remotePort })

  // 1. read --remote
  const readRes = await runCli([
    'read', '--endpoint', endpointFile, '--remote', 'wsl:/srv/app', 'serve.sh', '--start', '1', '--end', '2',
  ])
  assert.equal(readRes.code, 0, readRes.stderr)
  assert.match(readRes.stdout, /ok .*serve\.sh L1-2\/3 truncated v=v1 \[remote=dev@10\.0\.0\.2:\/srv\/app\]/)
  assert.match(readRes.stdout, /1\| #!\/usr\/bin\/env bash/)
  assert.match(readRes.stdout, /2\| PORT=8000/)

  // 2. edit --remote via stdin with leading UTF-8 BOM + shorthand JSON
  const editRes = await runCli(
    ['edit', '--endpoint', endpointFile, '--remote', 'wsl:/srv/app', 'serve.sh'],
    [Buffer.from([0xef, 0xbb, 0xbf]), JSON.stringify({ target: 'PORT=8000', replacement: 'PORT=9000' })],
  )
  assert.equal(editRes.code, 0, editRes.stderr)
  assert.match(editRes.stdout, /ok .*serve\.sh edits=1 v=v2 \[remote=dev@10\.0\.0\.2:\/srv\/app\]/)
  assert.match(editRes.stdout, /-PORT=8000/)
  assert.match(editRes.stdout, /\+PORT=9000/)

  // 3. write --remote --create-only (new file succeeds, second call fails with 409 -> exit 1)
  const writeNew = await runCli(
    ['write', '--endpoint', endpointFile, '--remote', 'wsl:/srv/app', 'new.txt', '--create-only'],
    [Buffer.from([0xef, 0xbb, 0xbf]), 'line1\nline2\n'],
  )
  assert.equal(writeNew.code, 0, writeNew.stderr)
  assert.match(writeNew.stdout, /ok create .*new\.txt 12B 2L v=v1 \[remote=dev@10\.0\.0\.2:\/srv\/app\]/)

  const writeDup = await runCli(
    ['write', '--endpoint', endpointFile, '--remote', 'wsl:/srv/app', 'new.txt', '--create-only'],
    ['overwrite'],
  )
  assert.equal(writeDup.code, 1)
  assert.match(writeDup.stderr, /\[FS_NOT_OBSERVED\]/)

  // 4. write --file preserves content cleanly
  const tmpDir = await mkdtemp(join(tmpdir(), 'dsh-inbox-fs-file-'))
  createdDirs.push(tmpDir)
  const localFile = join(tmpDir, 'payload.txt')
  await writeFile(localFile, 'from-file\n', 'utf8')
  const writeFromFile = await runCli([
    'write', '--endpoint', endpointFile, '--remote', 'wsl:/srv/app', 'new.txt', '--file', localFile,
  ])
  assert.equal(writeFromFile.code, 0, writeFromFile.stderr)
  assert.match(writeFromFile.stdout, /ok update .*new\.txt 10B 1L v=v2/)

  // 5. read missing file -> 404 FS_NOT_FOUND -> exit 1
  const missing = await runCli([
    'read', '--endpoint', endpointFile, '--remote', 'wsl:/srv/app', 'nope.txt',
  ])
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /\[FS_NOT_FOUND\]/)
})

test('CLI read / edit / write label a WSL anchor as wsl:<distro>:<path>', async () => {
  const mem = new MemoryHostFs()
  const anchorDir = resolve('virtual-wsl-anchor')
  mem.seed(`${anchorDir}/serve.sh`, '#!/usr/bin/env bash\nPORT=8000\necho "hi $PORT"\n')

  const machine: RemoteMachineSummary = {
    id: 'wsl:Ubuntu',
    name: 'Ubuntu',
    kind: 'wsl',
    distro: 'Ubuntu',
    host: 'wsl',
    port: 0,
    username: '',
    workspace: '',
    color: '',
  }
  const remotePort: RemoteDevelopmentPort = {
    listMachines(): readonly RemoteMachineSummary[] { return [machine] },
    listAnchors(): readonly RemoteAnchorSummary[] { return [] },
    ensureAnchor(_machine: string, remotePath: string): EnsureAnchorResult {
      return { dir: anchorDir, remotePath, machine }
    },
    anchorForPath(localPath: string): RemoteAnchorSummary | null {
      if (localPath !== anchorDir) return null
      return {
        dir: anchorDir,
        kind: 'wsl',
        distro: 'Ubuntu',
        machineId: 'wsl:Ubuntu',
        machineName: 'Ubuntu',
        host: 'wsl',
        port: 0,
        username: '',
        remotePath: '/home/app',
      }
    },
  }

  const { endpointFile } = await startServer({ fs: mem, remoteDevelopment: remotePort })

  const readRes = await runCli([
    'read', '--endpoint', endpointFile, '--remote', 'wsl:Ubuntu:/home/app', 'serve.sh', '--start', '1', '--end', '2',
  ])
  assert.equal(readRes.code, 0, readRes.stderr)
  assert.match(readRes.stdout, /ok .*serve\.sh L1-2\/3 truncated v=v1 \[remote=wsl:Ubuntu:\/home\/app\]/)

  const editRes = await runCli(
    ['edit', '--endpoint', endpointFile, '--remote', 'wsl:Ubuntu:/home/app', 'serve.sh'],
    [JSON.stringify({ target: 'PORT=8000', replacement: 'PORT=9000' })],
  )
  assert.equal(editRes.code, 0, editRes.stderr)
  assert.match(editRes.stdout, /ok .*serve\.sh edits=1 v=v2 \[remote=wsl:Ubuntu:\/home\/app\]/)

  const writeRes = await runCli(
    ['write', '--endpoint', endpointFile, '--remote', 'wsl:Ubuntu:/home/app', 'new.txt'],
    ['line1\nline2\n'],
  )
  assert.equal(writeRes.code, 0, writeRes.stderr)
  assert.match(writeRes.stdout, /ok create .*new\.txt 12B 2L v=v1 \[remote=wsl:Ubuntu:\/home\/app\]/)
  assert.ok(!readRes.stdout.includes('@wsl:0'), readRes.stdout)
})

test('CLI read returns exit 2 when ctx.fs is unavailable (503)', async () => {
  const { endpointFile } = await startServer({})
  const res = await runCli(['read', '--endpoint', endpointFile, '--cwd', resolve('.'), 'package.json'])
  assert.equal(res.code, 2)
  assert.match(res.stderr, /\[fs-unavailable\]/)
})
