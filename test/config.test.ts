/**
 * Where the discovery file lives, and what a deployment gets when it names
 * nothing.
 *
 * The answer is shared with the client, so a wrong default is not cosmetic: the
 * two sides would look for different files and neither would find the other.
 */
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  Config,
  defaultEndpointFile,
  plainConfig,
  resolveEndpointFile,
  type InboxConfig,
  type InboxConfigInput,
} from '../src/config.ts'

/** A plain configuration a test can spread overrides into. */
const BASE: InboxConfig = {
  port: 0,
  autoStart: false,
  endpointFile: '',
  forwardApprovals: true,
  forwardQuestions: true,
  maxResultChars: 2000,
  maxProgressChars: 2000,
  maxFinishedTasks: 200,
}

test('DSH_INBOX_ENDPOINT names the file exactly', () => {
  assert.equal(
    defaultEndpointFile({
      DSH_INBOX_ENDPOINT: '/srv/workers/server.json',
      DSH_INBOX_DIR: '/srv/tasks',
      DSH_HOME: '/srv/home',
    }),
    '/srv/workers/server.json',
  )
})

test('DSH_INBOX_DIR holds the discovery file when no file is named', () => {
  assert.equal(
    defaultEndpointFile({ DSH_INBOX_DIR: '/srv/tasks', DSH_HOME: '/srv/home' }),
    join('/srv/tasks', 'server.json'),
  )
})

test('DSH_HOME holds the inbox when no other variable is set', () => {
  assert.equal(defaultEndpointFile({ DSH_HOME: '/srv/home' }), join('/srv/home', 'inbox', 'server.json'))
})

test('the OS home is the last resort', () => {
  assert.equal(defaultEndpointFile({}), join(homedir(), '.dsh', 'inbox', 'server.json'))
})

test('a blank variable counts as unset', () => {
  assert.equal(
    defaultEndpointFile({ DSH_INBOX_ENDPOINT: '  ', DSH_INBOX_DIR: '', DSH_HOME: '' }),
    join(homedir(), '.dsh', 'inbox', 'server.json'),
  )
})

test('an explicitly configured file wins over the environment', () => {
  assert.equal(
    resolveEndpointFile({ ...BASE, endpointFile: '/srv/explicit/server.json' }, { DSH_INBOX_ENDPOINT: '/srv/env.json' }),
    '/srv/explicit/server.json',
  )
})

test('a blank configured file resolves through the environment', () => {
  assert.equal(
    resolveEndpointFile(BASE, { DSH_INBOX_DIR: '/srv/tasks' }),
    join('/srv/tasks', 'server.json'),
  )
  assert.equal(
    resolveEndpointFile({ ...BASE, endpointFile: '   ' }, { DSH_HOME: '/srv/home' }),
    join('/srv/home', 'inbox', 'server.json'),
  )
})

test('the schema defaults describe a worker that serves at load', () => {
  const defaults = plainConfig(Config({}))
  assert.equal(defaults.port, 0)
  assert.equal(defaults.autoStart, true)
  assert.equal(defaults.endpointFile, '')
  assert.equal(defaults.forwardApprovals, true)
  assert.equal(defaults.forwardQuestions, true)
  assert.equal(defaults.maxResultChars, 20000)
  assert.equal(defaults.maxProgressChars, 2000)
  assert.equal(defaults.maxFinishedTasks, 200)
})

test('the schema carries an explicit deployment choice unchanged', () => {
  const configured = plainConfig(Config({
    port: 8765,
    autoStart: false,
    endpointFile: '/srv/server.json',
    forwardApprovals: false,
    forwardQuestions: false,
    maxResultChars: 100,
    maxProgressChars: 50,
    maxFinishedTasks: 3,
  }))
  assert.deepEqual(configured, {
    port: 8765,
    autoStart: false,
    endpointFile: '/srv/server.json',
    forwardApprovals: false,
    forwardQuestions: false,
    maxResultChars: 100,
    maxProgressChars: 50,
    maxFinishedTasks: 3,
  })
})

test('the plain configuration reads every volatile wrapper', () => {
  const input = {
    port: { get: () => 9000 },
    autoStart: { get: () => false },
    endpointFile: { get: () => '/srv/server.json' },
    forwardApprovals: { get: () => false },
    forwardQuestions: { get: () => false },
    maxResultChars: { get: () => 123 },
    maxProgressChars: { get: () => 45 },
    maxFinishedTasks: { get: () => 6 },
  } as unknown as InboxConfigInput
  assert.deepEqual(plainConfig(input), {
    port: 9000,
    autoStart: false,
    endpointFile: '/srv/server.json',
    forwardApprovals: false,
    forwardQuestions: false,
    maxResultChars: 123,
    maxProgressChars: 45,
    maxFinishedTasks: 6,
  })
})
