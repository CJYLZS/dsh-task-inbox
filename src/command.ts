/**
 * The `/inbox` command.
 *
 * One command rather than a tool: the operator starts and stops the worker, and
 * a model should not be able to point a filesystem watcher at a directory on
 * its own. Everything the model needs to know about a task arrives inside the
 * task prompt, so nothing here is model-facing.
 *
 * @module dsh-task-inbox/command
 */

import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { isAbsolute } from 'node:path'
import { defaultInboxDir, type InboxConfig } from './config.ts'
import type { InboxService, InboxStatus } from './inbox-service.ts'

/** The grammar this command accepts, shown on every rejection. */
export const INBOX_USAGE = 'Usage: /inbox [on <directory> | off | status]'

/** One parsed invocation. */
type InboxCommand =
  | { readonly kind: 'status' }
  | { readonly kind: 'start'; readonly dir: string | undefined }
  | { readonly kind: 'stop' }

/**
 * Parse the text after `/inbox`.
 * @param rawInput - text following the command name, including separator whitespace.
 * @returns the parsed command.
 */
export function parseInboxCommand(rawInput: string): InboxCommand {
  const input = rawInput.trim()
  if (input === '') return { kind: 'status' }
  const [verb = '', ...rest] = input.split(/\s+/u)
  switch (verb.toLowerCase()) {
    case 'on': {
      const dir = rest.join(' ').trim()
      return { kind: 'start', dir: dir === '' ? undefined : dir }
    }
    case 'off':
      return { kind: 'stop' }
    case 'status':
      return { kind: 'status' }
    default:
      return { kind: 'status' }
  }
}

/**
 * Render the worker's state as command output.
 * @param status - state read from the worker.
 * @returns the text a user reads.
 */
export function renderStatus(status: InboxStatus): string {
  const running = status.runningIds.length > 0 ? status.runningIds.join(', ') : '(idle)'
  const lines = [
    `Inbox: ${status.watching ? 'watching' : 'stopped'}`,
    `Directory: ${status.dir ?? '(none)'}`,
    `Running: ${running}`,
    `Queued: ${String(status.queuedIds.length)}`,
    `Last result: ${status.last === undefined ? '(none)' : `${status.last.id} → ${status.last.status}`}`,
    `Queries answered: ${String(status.answered)}`,
    `Cancels acknowledged: ${String(status.cancels)}`,
    `Query answer bound: ${String(status.answerBoundMs)} ms`,
    '',
    INBOX_USAGE,
  ]
  return lines.join('\n')
}

/**
 * Build the `/inbox` definition.
 * @param service - the worker this command steers.
 * @param config - current configuration, read per invocation.
 * @returns the command definition to register.
 */
export function inboxCommand(
  service: InboxService,
  config: () => InboxConfig,
): CommandDefinition {
  return {
    name: 'inbox',
    description: 'Watch a task directory and run each task in a conversation, writing results back as files',
    input: { hint: 'on <directory> | off | status' },
    handler: (invocation: CommandInvocation): CommandResult | Promise<CommandResult> =>
      executeInboxCommand(service, config(), invocation.rawInput),
  }
}

/**
 * Execute one parsed invocation.
 * @param service - the worker.
 * @param settings - current configuration.
 * @param rawInput - text following the command name.
 * @returns the direct user-facing result.
 */
async function executeInboxCommand(
  service: InboxService,
  settings: InboxConfig,
  rawInput: string,
): Promise<CommandResult> {
  const command = parseInboxCommand(rawInput)
  switch (command.kind) {
    case 'status':
      return { kind: 'success', text: renderStatus(service.status()) }
    case 'stop':
      await service.stop()
      return { kind: 'success', text: 'Inbox stopped. No directory is being watched.' }
    case 'start': {
      const requested = command.dir ?? (settings.inboxDir === '' ? defaultInboxDir() : settings.inboxDir)
      if (!isAbsolute(requested)) {
        return {
          kind: 'error',
          text: `Inbox directory must be absolute, got ${JSON.stringify(requested)}. ${INBOX_USAGE}`,
        }
      }
      try {
        await service.start(requested)
      } catch (error: unknown) {
        return {
          kind: 'error',
          text: `Cannot watch ${JSON.stringify(requested)}: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      return {
        kind: 'success',
        text: `Inbox watching ${requested}.\n\n${renderStatus(service.status())}`,
      }
    }
  }
}
