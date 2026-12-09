/**
 * The `/inbox` command.
 *
 * One command rather than a tool: the operator starts and stops the local HTTP
 * server, and a model should not be able to open a listening socket on the
 * machine by itself. Everything the model needs to know about a task arrives
 * inside the task prompt, so nothing here is model-facing.
 *
 * @module dsh-task-inbox/command
 */

import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { InboxConfig } from './config.ts'
import type { InboxHttpServer, InboxHttpStatus } from './http-server.ts'

/** The grammar this command accepts, shown on every rejection. */
export const INBOX_USAGE = 'Usage: /inbox [on [port] | off | status]'

/** One parsed invocation. */
export type InboxCommand =
  | { readonly kind: 'status' }
  | { readonly kind: 'start'; readonly port: number | undefined }
  | { readonly kind: 'stop' }
  | { readonly kind: 'invalid'; readonly error: string }

/** Ports beyond the range a TCP listener accepts. */
const MAX_PORT = 65535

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
      if (rest.length === 0) return { kind: 'start', port: undefined }
      if (rest.length > 1) {
        return { kind: 'invalid', error: `expected at most one port, got ${JSON.stringify(rest.join(' '))}` }
      }
      const raw = rest[0] ?? ''
      if (!/^\d+$/u.test(raw)) {
        return { kind: 'invalid', error: `port must be a whole number from 0 to ${String(MAX_PORT)}, got ${JSON.stringify(raw)}` }
      }
      const port = Number(raw)
      if (!Number.isSafeInteger(port) || port > MAX_PORT) {
        return { kind: 'invalid', error: `port must be a whole number from 0 to ${String(MAX_PORT)}, got ${JSON.stringify(raw)}` }
      }
      return { kind: 'start', port }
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
 * Render the server's state as command output.
 * @param status - state read from the server.
 * @returns the text a user reads.
 */
export function renderStatus(status: InboxHttpStatus): string {
  const running = status.runningIds.length > 0 ? status.runningIds.join(', ') : '(idle)'
  const target = status.listening ? `listening on ${status.url ?? '(unknown)'}` : 'stopped'
  const lines = [
    `Inbox: ${target}`,
    `Endpoint file: ${status.endpointFile === '' ? '(none)' : status.endpointFile}`,
    `Running: ${running}`,
    `Queued: ${String(status.queuedIds.length)}`,
    `Last result: ${status.last === undefined ? '(none)' : `${status.last.id} → ${status.last.status}`}`,
    `Stats: ${String(status.stats.submitted)} submitted, ${String(status.stats.finished)} finished,`
      + ` ${String(status.stats.cancelled)} cancelled`,
    '',
    INBOX_USAGE,
  ]
  return lines.join('\n')
}

/**
 * Build the `/inbox` definition.
 * @param server - the local server this command steers.
 * @param config - current configuration, read per invocation.
 * @returns the command definition to register.
 */
export function inboxCommand(
  server: InboxHttpServer,
  config: () => InboxConfig,
): CommandDefinition {
  return {
    name: 'inbox',
    description: 'Serve the local HTTP task inbox that turns this conversation into a worker for another agent',
    input: { hint: 'on [port] | off | status' },
    handler: (invocation: CommandInvocation): CommandResult | Promise<CommandResult> =>
      executeInboxCommand(server, config(), invocation.rawInput),
  }
}

/**
 * Execute one parsed invocation.
 * @param server - the local server.
 * @param settings - current configuration.
 * @param rawInput - text following the command name.
 * @returns the direct user-facing result.
 */
async function executeInboxCommand(
  server: InboxHttpServer,
  settings: InboxConfig,
  rawInput: string,
): Promise<CommandResult> {
  const command = parseInboxCommand(rawInput)
  switch (command.kind) {
    case 'status':
      return { kind: 'success', text: renderStatus(server.status()) }
    case 'stop':
      await server.stop()
      return { kind: 'success', text: 'Inbox stopped. No port is listening.' }
    case 'start': {
      const port = command.port ?? settings.port
      try {
        await server.start(port)
      } catch (error: unknown) {
        return {
          kind: 'error',
          text: `Cannot start the inbox server on port ${String(port)}: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      return {
        kind: 'success',
        text: `Inbox listening on ${server.status().url ?? `port ${String(port)}`}.\n\n${renderStatus(server.status())}`,
      }
    }
    case 'invalid':
      return { kind: 'error', text: `${command.error}. ${INBOX_USAGE}` }
  }
}
