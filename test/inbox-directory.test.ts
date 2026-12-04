/**
 * The directory operations the protocol depends on: a scan that ignores
 * half-written files, a claim exactly one worker can win, a publish a reader
 * never sees half of, and an archive sweep that moves only what nobody needs.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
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

test('a cancel acknowledgement is never mistaken for a cancel request', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'cancel-c1.md'), 'x')
  await writeFile(join(directory.dir, 'cancel-ack-c1.md'), 'x')
  await writeFile(join(directory.dir, 'cancel-c2.md.running'), 'x')
  await writeFile(join(directory.dir, 'cancel-c3.tmp.md'), 'x')
  assert.deepEqual(await directory.listCancels(), ['c1'])
  assert.deepEqual(await directory.listClaimedCancels(), ['c2'])
})

test('a cancel claim is the same exclusive rename as a task claim', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'cancel-c1.md'), 'x')
  assert.equal(await directory.claimCancel('c1'), true)
  assert.equal(await directory.claimCancel('c1'), false)
  assert.deepEqual(await readdir(directory.dir), ['cancel-c1.md.running'])
  assert.equal(await directory.readClaimedCancel('c1'), 'x')
  await directory.dropCancelClaim('c1')
  assert.deepEqual(await readdir(directory.dir), [])
})

test('an acknowledgement is published atomically under its own name', async () => {
  const directory = await inbox()
  assert.equal(await directory.hasCancelAck('c1'), false)
  await directory.publishCancelAck('c1', 'contents')
  assert.equal(await directory.hasCancelAck('c1'), true)
  assert.deepEqual(await readdir(directory.dir), ['cancel-ack-c1.md'])
})

test('archiving moves expired finished files and leaves every input alone', async () => {
  const directory = await inbox()
  const names = [
    'result-old.md',
    'answer-old.md',
    'cancel-ack-old.md',
    'task-waiting.md',
    'query-q.md',
    'cancel-c.md',
    'task-claimed.md.running',
    'result-half.tmp.md',
    'notes.txt',
  ]
  for (const name of names) await writeFile(join(directory.dir, name), 'x')
  const old = new Date(Date.now() - 3 * 3_600_000)
  for (const name of names) await utimes(join(directory.dir, name), old, old)
  // Written after the sweep's own clock, so it is young however old the rest is.
  await writeFile(join(directory.dir, 'result-fresh.md'), 'x')

  const moved = await directory.archiveExpired(3_600_000)

  assert.deepEqual(moved.sort(), ['answer-old.md', 'cancel-ack-old.md', 'result-old.md'])
  const buckets = await readdir(join(directory.dir, 'archive'))
  assert.equal(buckets.length, 1)
  const bucket = buckets[0] ?? ''
  assert.match(bucket, /^\d{4}-\d{2}$/u)
  assert.deepEqual(
    (await readdir(join(directory.dir, 'archive', bucket))).sort(),
    ['answer-old.md', 'cancel-ack-old.md', 'result-old.md'],
  )
  assert.deepEqual((await readdir(directory.dir)).sort(), [
    'archive',
    'cancel-c.md',
    'notes.txt',
    'query-q.md',
    'result-fresh.md',
    'result-half.tmp.md',
    'task-claimed.md.running',
    'task-waiting.md',
  ])
})

test('archiving a directory with nothing expired moves nothing', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'result-new.md'), 'x')
  assert.deepEqual(await directory.archiveExpired(3_600_000), [])
  assert.deepEqual(await readdir(directory.dir), ['result-new.md'])
})

test('an absent directory archives nothing instead of throwing', async () => {
  const dir = join(tmpdir(), `dsh-task-inbox-absent-${String(Date.now())}`)
  assert.deepEqual(await new InboxDirectory(dir).archiveExpired(0), [])
})

test('the pending approval scan ignores decisions, acknowledgements, and claims', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'approval-task-1-aaaaaa.md'), 'x')
  await writeFile(join(directory.dir, 'approval-task-2-bbbbbb.md'), 'x')
  await writeFile(join(directory.dir, 'approval-decision-task-1-aaaaaa.md'), 'x')
  await writeFile(join(directory.dir, 'approval-ack-task-2-bbbbbb.md'), 'x')
  await writeFile(join(directory.dir, 'approval-task-3-cccccc.tmp.md'), 'x')
  await writeFile(join(directory.dir, 'approval-task-4-dddddd.md.running'), 'x')
  assert.deepEqual(await directory.listApprovals(), ['task-1-aaaaaa', 'task-2-bbbbbb'])
})

test('an approval decision is claimed with the same exclusive rename as a task', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'approval-decision-task-1-aaaaaa.md'), 'x')
  assert.equal(await directory.claimApprovalDecision('task-1-aaaaaa'), true)
  assert.equal(await directory.claimApprovalDecision('task-1-aaaaaa'), false)
  assert.deepEqual(await readdir(directory.dir), ['approval-decision-task-1-aaaaaa.md.running'])
  assert.deepEqual(await directory.listClaimedApprovalDecisions(), ['task-1-aaaaaa'])
  assert.equal(await directory.readClaimedApprovalDecision('task-1-aaaaaa'), 'x')
  await directory.dropApprovalDecisionClaim('task-1-aaaaaa')
  assert.deepEqual(await readdir(directory.dir), [])
})

test('publishing an approval and its acknowledgement is atomic under distinct names', async () => {
  const directory = await inbox()
  await directory.publishApproval('task-1-aaaaaa', 'request')
  assert.equal(await directory.hasApprovalAck('task-1-aaaaaa'), false)
  await directory.publishApprovalAck('task-1-aaaaaa', 'ack')
  assert.equal(await directory.hasApprovalAck('task-1-aaaaaa'), true)
  assert.deepEqual((await readdir(directory.dir)).sort(), [
    'approval-ack-task-1-aaaaaa.md',
    'approval-task-1-aaaaaa.md',
  ])
  await directory.dropApproval('task-1-aaaaaa')
  await directory.dropApproval('task-1-aaaaaa')
  assert.deepEqual(await readdir(directory.dir), ['approval-ack-task-1-aaaaaa.md'])
})

test('archiving moves approval receipts but never a pending request or decision', async () => {
  const directory = await inbox()
  const names = [
    'approval-task-1-aaaaaa.md',
    'approval-decision-task-2-bbbbbb.md',
    'approval-ack-task-3-cccccc.md',
  ]
  for (const name of names) await writeFile(join(directory.dir, name), 'x')
  const old = new Date(Date.now() - 3 * 3_600_000)
  for (const name of names) await utimes(join(directory.dir, name), old, old)

  const moved = await directory.archiveExpired(3_600_000)

  assert.deepEqual(moved, ['approval-ack-task-3-cccccc.md'])
  assert.deepEqual((await readdir(directory.dir)).sort(), [
    'approval-decision-task-2-bbbbbb.md',
    'approval-task-1-aaaaaa.md',
    'archive',
  ])
})

test('the pending question scan ignores answers, acknowledgements, and claims', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'question-task-1-aaaaaa.md'), 'x')
  await writeFile(join(directory.dir, 'question-task-2-bbbbbb.md'), 'x')
  await writeFile(join(directory.dir, 'question-answer-task-1-aaaaaa.md'), 'x')
  await writeFile(join(directory.dir, 'question-ack-task-2-bbbbbb.md'), 'x')
  await writeFile(join(directory.dir, 'question-task-3-cccccc.tmp.md'), 'x')
  await writeFile(join(directory.dir, 'question-task-4-dddddd.md.running'), 'x')
  assert.deepEqual(await directory.listQuestions(), ['task-1-aaaaaa', 'task-2-bbbbbb'])
})

test('a question answer is claimed with the same exclusive rename as a task', async () => {
  const directory = await inbox()
  await writeFile(join(directory.dir, 'question-answer-task-1-aaaaaa.md'), 'x')
  assert.equal(await directory.claimQuestionAnswer('task-1-aaaaaa'), true)
  assert.equal(await directory.claimQuestionAnswer('task-1-aaaaaa'), false)
  assert.deepEqual(await readdir(directory.dir), ['question-answer-task-1-aaaaaa.md.running'])
  assert.deepEqual(await directory.listClaimedQuestionAnswers(), ['task-1-aaaaaa'])
  assert.equal(await directory.readClaimedQuestionAnswer('task-1-aaaaaa'), 'x')
  await directory.dropQuestionAnswerClaim('task-1-aaaaaa')
  assert.deepEqual(await readdir(directory.dir), [])
})

test('publishing a question and its acknowledgement is atomic under distinct names', async () => {
  const directory = await inbox()
  await directory.publishQuestion('task-1-aaaaaa', 'request')
  assert.equal(await directory.hasQuestionAck('task-1-aaaaaa'), false)
  assert.deepEqual(await directory.listQuestions(), ['task-1-aaaaaa'])
  await directory.publishQuestionAck('task-1-aaaaaa', 'ack')
  assert.equal(await directory.hasQuestionAck('task-1-aaaaaa'), true)
  assert.deepEqual((await readdir(directory.dir)).sort(), [
    'question-ack-task-1-aaaaaa.md',
    'question-task-1-aaaaaa.md',
  ])
  await directory.dropQuestion('task-1-aaaaaa')
  await directory.dropQuestion('task-1-aaaaaa')
  assert.deepEqual(await readdir(directory.dir), ['question-ack-task-1-aaaaaa.md'])
})

test('archiving moves question receipts but never a pending request or answer', async () => {
  const directory = await inbox()
  const names = [
    'question-task-1-aaaaaa.md',
    'question-answer-task-1-aaaaaa.md',
    'question-ack-task-2-bbbbbb.md',
  ]
  for (const name of names) await writeFile(join(directory.dir, name), 'x')
  const old = new Date(Date.now() - 3 * 3_600_000)
  for (const name of names) await utimes(join(directory.dir, name), old, old)

  const moved = await directory.archiveExpired(3_600_000)

  assert.deepEqual(moved, ['question-ack-task-2-bbbbbb.md'])
  assert.deepEqual((await readdir(directory.dir)).sort(), [
    'archive',
    'question-answer-task-1-aaaaaa.md',
    'question-task-1-aaaaaa.md',
  ])
})
