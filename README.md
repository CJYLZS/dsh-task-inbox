# dsh-task-inbox

English | [中文](README.zh.md)

## Overview

Turn DeepSeek Harness into a **local HTTP + SSE autonomous worker** for another AI agent (Antigravity, Claude Code, Codex) or automation script.

An upstream orchestrator submits a task over loopback HTTP and subscribes to its Server-Sent Events (SSE) stream with zero token cost. Broad codebase exploration, multi-file edits, and iterative test-fix loops stay inside a Harness conversation, and only a concise summary comes back — **keeping your orchestrator's context window and token budget small**. Every task runs in a real workspace session inside DSH, so you can watch it live, step in, or take over at any time.

## Key Features

- **Protect orchestrator context & budget.** Execution runs inside Harness while the upstream blocks on an SSE stream at 0 token cost and receives only the distilled summary.
- **Zero-dependency local HTTP + SSE.** Built on Node's `node:http` and native `fetch`. Binds `127.0.0.1` on an ephemeral port (`0` by default) and publishes connection details + a per-run Bearer token to a fixed discovery file (`server.json`).
- **Observable & take-over ready.** New sessions attach to the workspace matching the task's `cwd`, making every worker turn visible and interactive in the DSH GUI.
- **Ready-to-use cross-agent Skill.** Ships with `skills/dsh-worker/` (`SKILL.md` + zero-dependency Node 22+ CLI `dsh-inbox.mjs`) for Antigravity, Claude Code, Codex, and other skill-enabled agents.
- **Full asynchronous control plane.** Cross-session concurrency with per-session FIFO queueing, live progress & session queries (`status`, `sessions`, `session`, `task`), timeout-free checkpointing, **permission approval and user-question forwarding**, and cancellation with reason.

## Table of Contents

- [Key Features](#key-features)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Upstream Agent Integration (Skill)](#upstream-agent-integration-skill)
- [Compatibility](#compatibility)
- [Architecture & Scheduling](#architecture--scheduling)
- [HTTP + SSE Protocol](#http--sse-protocol)
- [Configuration](#configuration)
- [Known Limitations](#known-limitations)
- [Development](#development)

-----

## Installation

### Desktop (Recommended)

Open the plugin manager in DeepSeek Harness Desktop and paste this repository's GitHub URL:

```text
https://github.com/CJYLZS/dsh-task-inbox
```

**Restart the app** after installing. The built `lib/` artifacts are committed to the repository, so no local build step is required.

### Web / CLI (Alternative)

```sh
dsh plugin --profile web add github:CJYLZS/dsh-task-inbox
```

Update or remove:

```sh
dsh plugin --profile web update dsh-task-inbox
dsh plugin --profile web remove dsh-task-inbox
```

Restart Harness after installing or updating.

-----

## Quick Start

### 1. Start the local worker server

`autoStart` is `true` by default: the plugin binds `127.0.0.1:0` on launch and writes its discovery file (`~/.dsh/inbox/server.json`) automatically, so restarts are seamless. Control it at runtime with `/inbox`:

```text
/inbox status          # show bound URL, endpoint file, running & queued tasks
/inbox on              # start on configured port (default 0 = ephemeral)
/inbox on 18765        # or start on a specific loopback port
/inbox off             # stop server (cancels running tasks & cleans discovery file)
```

> Set `autoStart: false` if a Harness profile should stay inert until `/inbox on`.

### 2. Install the bundled Skill in your orchestrator

Copy or symlink `skills/dsh-worker/` into your upstream agent's skills directory:

- **Antigravity**: `~/.gemini/config/skills/dsh-worker` (or `.agents/skills/dsh-worker` in your project)
- **Claude Code**: `~/.claude/skills/dsh-worker`
- **Codex / other skill-enabled tools**: your tool's skills folder

### 3. Probe liveness and dispatch a task

```sh
# 1) Verify the worker server is reachable
node skills/dsh-worker/scripts/dsh-inbox.mjs status

# 2) Dispatch a read-only investigation
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/your-repo" \
  --mode read-only \
  --checkpoint 300 \
  --body "Trace the auth token refresh flow and report key file paths and concurrency risks."
```

DSH opens a session under the matching workspace, runs the turn, and returns the summary with `session_id`. Pass `--session <session_id>` on follow-up dispatches to reuse warm context (or add `--compact` to compact first).

-----

## Upstream Agent Integration (Skill)

`skills/dsh-worker/scripts/dsh-inbox.mjs` is a zero-dependency Node 22+ CLI over native `fetch` + SSE:

```sh
# Worker status, running/queued tasks, and stats
node skills/dsh-worker/scripts/dsh-inbox.mjs status

# List configured SSH machines, auto-discovered WSL distros, & anchors (when dsh-remote-development is installed)
node skills/dsh-worker/scripts/dsh-inbox.mjs remotes

# List active/known sessions or probe one session's live state & context usage
node skills/dsh-worker/scripts/dsh-inbox.mjs sessions
node skills/dsh-worker/scripts/dsh-inbox.mjs session <session-id>

# Dispatch a task (--cwd or --remote <machine>:<remotePath>, including WSL: wsl:<distro>:/path; --mode read-only|edit|full-access)
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode edit \
  --checkpoint 300 \
  --body-file task.txt

# Run a direct non-LLM verification command (stdin or --command-file; supports --cwd / --remote, --max-chars)
node skills/dsh-worker/scripts/dsh-inbox.mjs exec --remote "build-box:/srv/app" <<'EOF'
git status -s
git diff --stat
EOF

# Direct non-LLM file read / exact-match edit / write via ctx.fs (no shell quoting)
node skills/dsh-worker/scripts/dsh-inbox.mjs read --remote "build-box:/srv/app" config.yaml --start 1 --end 100
node skills/dsh-worker/scripts/dsh-inbox.mjs edit --remote "build-box:/srv/app" config.yaml --file edits.json
node skills/dsh-worker/scripts/dsh-inbox.mjs write --remote "build-box:/srv/app" new.sh --create-only --file new.sh

# Wait on an already-dispatched task via SSE (after --no-wait or checkpoint exit)
node skills/dsh-worker/scripts/dsh-inbox.mjs wait <task-id> --checkpoint 300

# Read-only status and live progress query for one task
node skills/dsh-worker/scripts/dsh-inbox.mjs task <task-id> [--limit 5] [--window-sec 0]

# Answer a forwarded permission request (--wait resumes the task SSE stream)
node skills/dsh-worker/scripts/dsh-inbox.mjs approve <approval-id> --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs reject <approval-id> --wait --reason "out of scope"

# Answer a forwarded user question / plan review (--wait resumes the task SSE stream)
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --select "Tool only" --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --answers-file answers.json --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --cancel --reason "plan changed"

# Cancel a queued or running task
node skills/dsh-worker/scripts/dsh-inbox.mjs cancel <task-id> --reason "plan changed"
```

Discovery file resolution matches the plugin: `--endpoint` > `$DSH_INBOX_ENDPOINT` > `--dir/server.json` > `$DSH_INBOX_DIR/server.json` > `$DSH_HOME/inbox/server.json` > `~/.dsh/inbox/server.json`.

### Exit Codes

| Code | `dispatch` / `wait` / `* --wait` | `approve` / `reject` / `answer` (no `--wait`) | `cancel` |
| --- | --- | --- | --- |
| `0` | Task finished (`done`) | Accepted | Acknowledged |
| `1` | Task failed (`error`, e.g. `session-busy`) | Refused / invalid / not found | Refused |
| `2` | Worker unreachable or CLI usage error | Worker unreachable / CLI error | Worker unreachable / CLI error |
| `3` | **Checkpoint reached** (still running; `progress` printed) | — | — |
| `4` | **Approval required** (permission details + `progress` printed) | — | — |
| `5` | **Question required** (`ask_user_question` / plan review + `progress` printed) | — | — |

-----

## Compatibility

- **DeepSeek Harness**: `>= 0.2.2-rc.1` (developed and verified against `0.2.2-rc.5`).
- **Node.js**: `>= 22.19` (required by the bundled `dsh-inbox.mjs` client for native `fetch`).
- **Coexistence**: Registers only `/inbox` and one loopback HTTP server. It takes over no official service rows and adds no model tools.

-----

## Architecture & Scheduling

```text
Upstream agent (dsh-inbox.mjs)         127.0.0.1:<port> (this plugin)
   |                                           |
   |-- 0. read server.json (url + token)       |
   |-- 1. POST /v1/tasks --------------------> |-- 2. enqueue / run turn in DSH session
   |-- 3. GET  /v1/tasks/:id/events (SSE) ---> |
   |<===== snapshot / progress / ping =========|
   |<===== approval_required / question_req ===| (optional interactive control)
   |-- 4. POST /v1/approvals/:id | questions ->|
   |<===== finished (done | error + summary) ==|
```

- **Concurrent across sessions, FIFO within a session.** Tasks without `sessionId` each get an ephemeral lane and run concurrently; tasks targeting the same `sessionId` queue FIFO in that session's lane.
- **Immediate reject on external busy sessions.** If a targeted `sessionId` is busy outside this plugin (e.g. an active GUI turn), the task immediately settles as `error` (`session-busy`).
- **Workspace attachment.** New sessions attach to the workspace for `cwd` (creating it if needed) so every worker session is visible and interactive in the DSH GUI.
- **`mode` drives both prompt and sandbox.** `read-only` → `read-only`, `edit` → `workspace-write` (confined to `cwd`), `full-access` → `danger-full-access` (unrestricted; use only with explicit user approval).
- **No hard task timeout.** The plugin never kills a healthy long turn on a timer. The client's `--checkpoint` (default `300s`) queries progress and exits `3`, leaving the continue-vs-cancel decision to the orchestrator.
- **Pure in-memory state.** Finished task results stay in an in-memory LRU cache (`maxFinishedTasks`, default `200`) rather than writing protocol files to disk; full conversation history lives in DSH itself.
- **Approval & question forwarding.** Intercepts `approval/request` and `user-questions/request` for inbox-dispatched sessions only, leaving other GUI sessions untouched. Timed question waits pause via `userQuestions.attachWait` while the upstream decides.

-----

## HTTP + SSE Protocol

### Discovery & Security

On start, the plugin atomically writes `server.json` (`0600` on POSIX):

```json
{
  "version": 1,
  "url": "http://127.0.0.1:54321",
  "port": 54321,
  "pid": 12345,
  "token": "<64-hex-chars>",
  "startedAt": "2026-12-09T12:00:00.000Z"
}
```

Security rules enforced on every request:
- Binds `127.0.0.1` only.
- `Host` header must match `127.0.0.1` or `localhost` (with optional port); otherwise `403` (blocks DNS rebinding).
- All `/v1/*` routes require `Authorization: Bearer <token>` (constant-time `timingSafeEqual`); otherwise `401`.
- JSON request bodies are capped at 2 MiB (`413`).
- On `stop()`, the discovery file is removed only if its `pid` and `token` still match this instance.

### Endpoints

| Method & Path | Purpose |
| --- | --- |
| `GET /v1/status` | Server liveness, bound URL, `running`, `runningIds`, `queuedIds`, `last`, and counters. |
| `GET /v1/remotes` | List SSH machines and anchors exposed by `dsh-remote-development` (`available: false` when absent). |
| `POST /v1/tasks` | Submit a task (`202`). Body: `{ cwd \| remote: { machine, path }, body, taskId?, sessionId?, mode?, compact? }`. |
| `POST /v1/exec` | Execute a command directly via `ctx.shell` without invoking an LLM (default `read-only`). Body: `{ cwd \| remote, command, mode?, timeoutMs? }`; returns `503` if `shell` is unavailable, `502` (`exec_failed`) on SSH/runtime errors. |
| `POST /v1/fs/read` | Read a line-paginated slice via `ctx.fs` (local or SFTP). Body: `{ cwd \| remote, path, startLine?, endLine?, maxChars? }`. |
| `POST /v1/fs/edit` | Apply atomic exact-match edits via `ctx.fs` and return a compact unified diff. Body: `{ cwd \| remote, path, edits: [{ target, replacement, replaceAll? }], mode?, expectedVersion? }`. |
| `POST /v1/fs/write` | Create or overwrite a UTF-8 file via `ctx.fs`. Body: `{ cwd \| remote, path, content, mode?, createOnly?, expectedVersion? }`. |
| `GET /v1/tasks/:id` | Read task state (`unknown` / `queued` / `running` with `progress` / `finished` with result). Supports `?progress_limit=&progress_window_sec=`. |
| `GET /v1/tasks/:id/events` | SSE stream. Immediately emits `snapshot` (or `finished` if already settled), then `progress`, `approval_required`, `question_required`, `finished`, plus `: ping` every 15s. |
| `POST /v1/tasks/:id/cancel` | Cancel a task. Body: `{ reason? }`. Returns `outcome`: `cancelled_queued`, `cancelling_running`, `already_finished`, or `unknown`. |
| `GET /v1/approvals/:id` | Read a pending approval request (`404` if not pending). |
| `POST /v1/approvals/:id` | Answer a permission request (`{ decision: "allow" \| "reject", reason? }`). Returns `{ outcome, taskId }`. |
| `GET /v1/questions/:id` | Read a pending user question batch (`404` if not pending). |
| `POST /v1/questions/:id` | Answer or cancel a question (`{ action: "answer" \| "cancel", answers?, reason? }`). Invalid answer batches return `400` and keep the question pending. |
| `GET /v1/sessions` | List active/known DSH sessions (`id`, `cwd`, `status`, context usage). |
| `GET /v1/sessions/:id` | Probe one session (`idle` / `running` / `cold` + context usage) without waking a cold session. |

### Progress Telemetry

While a task is `running`, `progress` reports:
- `session_id`, `elapsed_sec`, `last_activity_sec_ago`
- `phase` (`waiting_api` / `reasoning` / `responding` / `tool_args_streaming` / `tool_running` / `retrying_api`) and `last_stream_chunk_sec_ago`
- `turn_reasoning_tokens`, `turn_output_tokens`, and live `context_tokens` / `context_window` / `context_ratio`
- `tool_calls`, `last_tool`, and `recent_tools` (newest 5 calls, each with a ≤40-char `hint` — file basename or command prefix, never arguments)
- `window_sec`, `omitted_entries`, `recent` (assistant text only, ≤300 chars/entry; no reasoning or tool payloads)
- `pending_approval` / `pending_question` when blocked on one

-----

## Configuration

All options are editable in the DSH plugin settings page or `cordis.patch.yml`:

| Option | Default | When it takes effect | Description |
| --- | --- | --- | --- |
| `port` | `0` | On server start | Loopback port (`0` = OS-assigned ephemeral port). |
| `autoStart` | `true` | On load | Start serving automatically on plugin load; `false` stays inert until `/inbox on`. |
| `endpointFile` | `""` | On server start | Explicit discovery file path; empty resolves via env/default. |
| `forwardApprovals` | `true` | Immediately | Forward permission prompts for inbox sessions to upstream; `false` delegates to GUI. |
| `forwardQuestions` | `true` | Immediately | Forward user questions / plan reviews for inbox sessions to upstream; `false` delegates to GUI. |
| `maxResultChars` | `20000` | Immediately | Maximum model output characters kept in a finished task result. |
| `maxProgressChars` | `2000` | Immediately | Total character budget for `progress.recent`; oldest entries drop first. |
| `maxFinishedTasks` | `200` | Immediately | Finished task results kept in memory (LRU eviction). |

-----

## Known Limitations

- **`full-access` has no directory boundary.** Sets `danger-full-access`; use only when the user explicitly authorizes machine-wide writes.
- **In-memory results only.** Finished task records and progress clear when the server stops or DSH restarts (session transcripts remain persisted in DSH).
- **Approval & question boundaries.** Approvals grant `allowed-once` (`reject` lets the turn adapt). Both channels keep the latest 200 settled IDs in memory to distinguish `expired` from `unknown`, and abort pending waits on server stop. Pausing timed question waits requires `userQuestions.attachWait`.
- **Creating or resuming cold sessions requires `sessionController`.** Provided by Web / Desktop bundles; stripped profiles without it return `error` on new/cold sessions.

-----

## Development

```sh
pnpm install
pnpm run typecheck
pnpm test          # Node 24 native type stripping (node --test); no tsx, no enums or parameter properties
pnpm run build     # emits lib/, which is committed to the repository
```

-----

*Licensed under MIT. This repository is authorized for listing and display on [DSH Plugin (https://dsh-plugin.org/)](https://dsh-plugin.org/).*
