/**
 * The directory operations the protocol depends on: a scan that ignores
 * half-written files, a claim exactly one worker can win, and a publish a
 * reader never sees half of.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { InboxDirectory } from '../src/inbox-directory.ts'

/** Directories this test created, removed when it finishes. */
const created: string[] = []

after(async () => {
  await Promise.all(created.map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * Create one inbox directory for a test.
 * @returns the bound directory and its path.
 */
async function inbox(): Promise<InboxDirectory> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-inbox-'))
  created.push(dir)
  const directory = new InboxDirectory(dir)
  await directory.ensure()
  return directory
}

test('the scan ignores write-in-progress files and claimed tasks', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'task-ready.md'), 'x')
  await writeFile(join(directory.dir, 'task-half.tmp.md'), 'x')
  await writeFile(join(directory.dir, 'task-done.md.running'), 'x')
  await writeFile(join(directory.dir, 'result-old.md'), 'x')
  await writeFile(join(directory.dir, 'notes.txt'), 'x')
  assert.deepEqual(await directory.listTasks(), ['ready'])
})

test('a claim renames the task out of the task namespace', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'task-a.md'), 'x')
  assert.equal(await directory.claim('a'), true)
  assert.deepEqual(await directory.listTasks(), [])
  assert.deepEqual(await readdir(directory.dir), ['task-a.md.running'])
  assert.deepEqual(await directory.listInterrupted(), ['a'])
})

test('a second claim on the same task loses without throwing', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'task-a.md'), 'x')
  assert.equal(await directory.claim('a'), true)
  assert.equal(await directory.claim('a'), false)
})

test('claiming a task that is not there reports a lost race', async () => {
  const directory = await inbox()
  assert.equal(await directory.claim('missing'), false)
})

test('publishing leaves a readable result and no intermediate file', async () => {
  const directory = await inbox()
  await directory.publishResult('a', 'contents')
  assert.equal(await directory.readResult('a'), 'contents')
  assert.deepEqual(await readdir(directory.dir), ['result-a.md'])
  assert.equal(await directory.hasResult('a'), true)
})

test('a missing result is absence, not a failure', async () => {
  const directory = await inbox()
  assert.equal(await directory.readResult('a'), undefined)
  assert.equal(await directory.hasResult('a'), false)
})

test('a claimed task can be released without restoring it', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'task-a.md'), 'x')
  await directory.claim('a')
  await directory.dropClaim('a')
  assert.deepEqual(await readdir(directory.dir), [])
})

test('scanning an absent directory reports no work instead of throwing', async () => {
  const dir = join(tmpdir(), `dsh-task-inbox-absent-${String(Date.now())}`)
  const directory = new InboxDirectory(dir)
  assert.deepEqual(await directory.listTasks(), [])
  assert.deepEqual(await directory.listInterrupted(), [])
})
