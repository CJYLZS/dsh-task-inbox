/**
 * Where the inbox lives when nobody names one, and when watching starts.
 *
 * Both answers are shared with the client script, so a wrong default is not a
 * cosmetic problem: the two sides would simply watch different directories.
 */
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  Config,
  defaultInboxDir,
  plainConfig,
  startupInboxDir,
  type InboxConfig,
  type InboxConfigInput,
} from '../src/config.ts'

/** Configuration with the watcher switched off, as an inert deployment sets it. */
const BASE: InboxConfig = {
  inboxDir: '',
  autoWatch: false,
  archiveAfterHours: 0,
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 2000,
  maxProgressChars: 2000,
  sweepIntervalMs: 60_000,
}

test('DSH_INBOX_DIR wins over DSH_HOME', () => {
  assert.equal(
    defaultInboxDir({ DSH_INBOX_DIR: '/srv/tasks', DSH_HOME: '/srv/home' }),
    '/srv/tasks',
  )
})

test('DSH_HOME holds the inbox when no inbox is named', () => {
  assert.equal(defaultInboxDir({ DSH_HOME: '/srv/home' }), join('/srv/home', 'inbox'))
})

test('the OS home is the last resort', () => {
  assert.equal(defaultInboxDir({}), join(homedir(), '.dsh', 'inbox'))
})

test('a blank variable counts as unset', () => {
  assert.equal(defaultInboxDir({ DSH_INBOX_DIR: '   ', DSH_HOME: '' }), join(homedir(), '.dsh', 'inbox'))
})

test('nothing is watched at load when nothing asks for it', () => {
  assert.equal(startupInboxDir(BASE, {}), undefined)
})

test('the schema watches the default inbox at load unless a deployment opts out', () => {
  const defaults = plainConfig(Config({}))
  assert.equal(defaults.autoWatch, true)
  // The default directory is the one the client script resolves too.
  assert.equal(startupInboxDir(defaults, { DSH_HOME: '/srv/home' }), join('/srv/home', 'inbox'))
  assert.equal(startupInboxDir(defaults, {}), join(homedir(), '.dsh', 'inbox'))
})

test('autoWatch: false keeps a deployment inert until a directory is named', () => {
  const optedOut = plainConfig(Config({ autoWatch: false }))
  assert.equal(optedOut.autoWatch, false)
  assert.equal(startupInboxDir(optedOut, {}), undefined)
  // Opting out of the default does not disable the two explicit ways in.
  assert.equal(startupInboxDir({ ...optedOut, inboxDir: '/srv/tasks' }, {}), '/srv/tasks')
  assert.equal(startupInboxDir(optedOut, { DSH_INBOX_DIR: '/srv/tasks' }), '/srv/tasks')
})

test('a named directory is watched at load', () => {
  assert.equal(startupInboxDir({ ...BASE, inboxDir: '/srv/tasks' }, {}), '/srv/tasks')
})

test('a named directory wins over autoWatch', () => {
  assert.equal(
    startupInboxDir({ ...BASE, inboxDir: '/srv/tasks', autoWatch: true }, { DSH_INBOX_DIR: '/srv/other' }),
    '/srv/tasks',
  )
})

test('autoWatch watches the default directory', () => {
  assert.equal(
    startupInboxDir({ ...BASE, autoWatch: true }, { DSH_HOME: '/srv/home' }),
    join('/srv/home', 'inbox'),
  )
})

test('exporting DSH_INBOX_DIR is enough on its own', () => {
  assert.equal(startupInboxDir(BASE, { DSH_INBOX_DIR: '/srv/tasks' }), '/srv/tasks')
})

test('a blank DSH_INBOX_DIR does not start the watcher', () => {
  assert.equal(startupInboxDir(BASE, { DSH_INBOX_DIR: ' ' }), undefined)
})

test('the plain configuration carries the approval and question forwarder switches', () => {
  const input = {
    ...BASE,
    forwardApprovals: { get: () => false },
    forwardQuestions: { get: () => false },
    inboxDir: { get: () => '/srv/tasks' },
    autoWatch: { get: () => false },
    archiveAfterHours: { get: () => 0 },
    maxResultChars: { get: () => 2000 },
    maxProgressChars: { get: () => 2000 },
    sweepIntervalMs: { get: () => 1000 },
  } as unknown as InboxConfigInput
  assert.equal(plainConfig(input).forwardApprovals, false)
  assert.equal(plainConfig(input).forwardQuestions, false)
})
