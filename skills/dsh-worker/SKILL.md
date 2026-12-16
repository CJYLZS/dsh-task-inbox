---
name: dsh-worker
description: >-
  Delegate heavy coding, codebase exploration, multi-file refactoring, or long
  test-fix loops to a local DeepSeek Harness (DSH) worker through the
  dsh-task-inbox local HTTP + SSE API, keeping this orchestrator's context small.
  Use when a task requires broad file searching, large edits, or iterative test
  runs that can be summarized back cleanly.
---

# Delegating Work to DeepSeek Harness (`dsh-worker`)

Use `scripts/dsh-inbox.mjs` (relative to this skill's directory) for all worker operations. Never hand-craft HTTP requests or poll in a loop — the script handles endpoint discovery, Bearer auth, SSE zero-token waiting, checkpoint progress reporting, permission approvals, user questions, and cancellation.

**Core model:** The plugin runs a local loopback HTTP + SSE server (`127.0.0.1`) with **no hard task timeout** and **forwards permission prompts and the model's own questions to you** instead of blocking on a human at the DSH window. A task runs until it finishes (`0`/`1`), hits a wait checkpoint (`3`), asks for permission (`4`), or asks a question (`5`) — in `3`, `4`, and `5`, the worker is **not** interrupted and you receive current `progress` so you can decide immediately.

## When to Delegate

- **Delegate to DSH**: broad codebase exploration, multi-file refactors, iterative test-fix loops, log analysis, or repetitive edits where you only need the final summary.
- **Do it yourself**: reading 1–3 known files, small targeted edits, or quick commands.

## Common Conventions

- **Endpoint discovery** (`server.json`): `--endpoint <path>` > `$DSH_INBOX_ENDPOINT` > `--dir <dir>/server.json` > `$DSH_INBOX_DIR/server.json` > `$DSH_HOME/inbox/server.json` > `~/.dsh/inbox/server.json`.
- **Output format**:
  - **Default (recommended for LLMs)**: compact high-density text with a fixed first-line stage token (`ok`, `done`, `error`, `checkpoint`, `approval`, `question`, `queued`, `running`, `unknown`, `cancel`, `session`, `sessions`), pipe tables for lists, single `prog:` summary lines, and raw unescaped result bodies after `---`.
  - **`--json`**: compact single-line JSON (deduplicated `progress` and `endpoint`), intended for scripts or lossless recovery of truncated fields (such as long approval arguments or question details).
- **Common flags** (all commands): `--endpoint <path>`, `--dir <path>`, `--json` (`--archive` and `--probe-ms` are accepted as no-ops for backward compatibility).
- **Checkpoint flags** (`dispatch`, `wait`, `approve --wait`, `reject --wait`, `answer --wait`): `--checkpoint <sec>` (default `300`; `--wait-sec` is an alias, passing both is refused).

## Commands

### 1. Check worker liveness & queue

```sh
node <skill-dir>/scripts/dsh-inbox.mjs status
```

Reports `listening`, `url`, `running`, `queued`, `last`, and counters. Exits `2` if DSH is not running or not serving.

### 2. Dispatch a task

```sh
node <skill-dir>/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode edit \
  --checkpoint 300 \
  --body-file /path/to/task.txt

# Or target a remote workspace managed by dsh-remote-development (auto-resolves/creates anchor):
node <skill-dir>/scripts/dsh-inbox.mjs dispatch \
  --remote "build-box:/srv/app" \
  --mode edit \
  --checkpoint 300 \
  --body-file /path/to/task.txt
```

- `--cwd <abs-path>` or `--remote <machine>:<remotePath>` (**one required**, mutually exclusive): absolute local working directory (and sandbox boundary for `read-only` / `edit`), or `<machine>:<remotePath>` resolved via `dsh-remote-development` (`machine` matches id, name, `user@host:port`, `user@host`, or unique host; `<remotePath>` must start with `/`).
- `--mode read-only|edit|full-access` (default: `read-only`): enforced both in prompt and DSH session sandbox:
  - `read-only` → `read-only` (no writes).
  - `edit` → `workspace-write` (writes confined to `--cwd`).
  - `full-access` → `danger-full-access` (unrestricted machine writes; **only use when the user explicitly approves**).
- `--session <id>`: omit to start a new conversation in `--cwd`; pass a prior `session_id` to continue warm context.
- `--compact`: compact the named `--session` before admitting the task (requires `--session`; fails without sending the prompt if compaction fails or no compaction backend is mounted).
- `--body <text>` | `--body-file <path>` | stdin: task instructions (prefer `--body-file` or stdin for multi-line prompts).
- `--task-id <id>`: custom task ID (default: auto-generated).
- `--no-wait`: submit and return `task_id` immediately.

Completed results report `context_tokens`, `context_window`, and `context_ratio` (when measurable), plus `compacted` when `--compact` was requested.

### 3. Wait for a dispatched task

```sh
node <skill-dir>/scripts/dsh-inbox.mjs wait <task-id> --checkpoint 300
```

Subscribes to the task's SSE stream without creating a new task. Use after `--no-wait` or after a checkpoint (`3`) when you decide to keep waiting. If the task already finished, returns the final result immediately (`0`/`1`).

### 4. Query tasks, sessions, and remotes (read-only)

```sh
node <skill-dir>/scripts/dsh-inbox.mjs task <task-id> [--limit 5] [--window-sec 0]
node <skill-dir>/scripts/dsh-inbox.mjs sessions
node <skill-dir>/scripts/dsh-inbox.mjs session <session-id>
node <skill-dir>/scripts/dsh-inbox.mjs remotes
```

- `task`: reports `unknown`, `queued`, `running` (with `progress`), or `finished` (with result fields, context level, and body). While `running`, `progress` carries:
  - `elapsed_sec` and `last_activity_sec_ago`: time since the task started and since the last sampled assistant text or tool call.
  - `phase`: current model call stage — `waiting_api`, `reasoning`, `responding`, `tool_args_streaming`, `tool_running`, or `retrying_api`.
  - `last_stream_chunk_sec_ago`: seconds since any streamed chunk, or `null` before the first one.
  - `turn_reasoning_tokens` / `turn_output_tokens`: cumulative tokens of this turn (exact when provider reports counts, otherwise estimated from streamed characters).
  - `tool_calls`, `last_tool`, and `recent_tools`: newest tool calls with a `hint` capped at 40 chars (file basename or command's first words — never arguments). Consecutive identical calls collapse to `xN`, e.g. `read(a.py) -> edit(a.py) -> pwsh(python -m unittest) x3`.
  - `window_sec`, `omitted_entries`, and `recent`: sampled assistant text only (never reasoning or tool output), capped at 300 chars/entry.
  - Live `context_tokens` / `context_window` / `context_ratio` when measurable, and `pending_approval` / `pending_question` while blocked on one.
  - `--limit` caps samples (default `5`, max `20`); `--window-sec` restricts to the last N seconds (`0` = whole turn).
- `sessions`: lists active/known sessions on the worker with status, `cwd` (showing `user@host:remotePath` for SSH anchors or `wsl:<distro>:<remotePath>` for WSL anchors), and context usage.
- `session <session-id>`: probes one session's live state (`idle`, `running`, or `cold`), context usage, and `remote` target (when on a remote/WSL anchor) without waking a cold session.
- `remotes`: lists SSH machines, auto-discovered WSL distributions (`kind=wsl`), and existing anchors exposed by `dsh-remote-development` (or `remotes: unavailable` if not installed).

### 5. Direct command execution without LLM (`exec`)

```sh
# POSIX shell (bash / zsh) — batch related checks in one call via heredoc:
node <skill-dir>/scripts/dsh-inbox.mjs exec --remote "build-box:/srv/app" <<'EOF'
git status -s
git log -n 5 --oneline
EOF

# PowerShell — use a single-quoted here-string (@' ... '@) piped to stdin:
@'
git status -s
git log -n 5 --oneline
'@ | node <skill-dir>/scripts/dsh-inbox.mjs exec --remote "build-box:/srv/app"

# Or read a script file (works identically on any shell):
node <skill-dir>/scripts/dsh-inbox.mjs exec --cwd "/abs/path/to/repo" --mode edit --timeout 60 --command-file check.sh
```

Runs a command directly through DSH's `ctx.shell` with zero LLM cost — ideal for remote reconnaissance before dispatching or independent verification (`git diff`, tests, builds) in workspaces managed by `dsh-remote-development`.

- **Command input (stdin or `--command-file <path>` only)**: inline command args are intentionally unsupported to avoid shell quoting issues; batch multiple related read-only checks into one multi-line script instead of running many single-command round-trips.
- `--cwd <abs-path>` or `--remote <machine>:<remotePath>` (one required, mutually exclusive). For native WSL workspaces (no SSH required), use `--remote wsl:<distro>:/path`, `--remote wsl:default:/path`, or `--remote <distro>:/path`.
- `--mode read-only|edit|full-access` (default: `read-only`).
- `--timeout <sec>` (default: `30`, range `1`–`600`).
- `--max-chars <n>` (default: `16000`): truncates combined `stdout`/`stderr` in default text output to protect context (`--json` always returns lossless full output).
- Exits `0` if command exited `0`, `1` on non-zero exit / timeout / abort, `2` on unreachable, `exec_failed` (e.g. SSH connect or remote `cd` failure), or CLI usage error.

### 5b. Direct file read / edit / write without LLM (`read` / `edit` / `write`)

Use these for small targeted file reads or edits (e.g. 1–20 lines in remote configs/scripts) instead of spawning an LLM turn or hand-crafting `sed`/`python` one-liners over `exec`. All three go directly through DSH's `ctx.fs` (local or SFTP via `dsh-remote-development`), with zero shell parsing:

```sh
# Read a line-paginated slice (returns line numbers + version token):
node <skill-dir>/scripts/dsh-inbox.mjs read --remote "build-box:/srv/app" config.yaml --start 1 --end 120

# Edit with exact-match JSON (stdin or --file; supports {"target","replacement"} or {"edits":[...]}):
# POSIX shell (bash / zsh):
node <skill-dir>/scripts/dsh-inbox.mjs edit --remote "build-box:/srv/app" config.yaml <<'EOF'
{"edits":[{"target":"port: 8000","replacement":"port: 9000"}]}
EOF

# PowerShell:
@'
{"edits":[{"target":"port: 8000","replacement":"port: 9000"}]}
'@ | node <skill-dir>/scripts/dsh-inbox.mjs edit --remote "build-box:/srv/app" config.yaml

# Write / create a new UTF-8 file (stdin or --file; add --create-only to fail if it exists):
node <skill-dir>/scripts/dsh-inbox.mjs write --remote "build-box:/srv/app" scripts/check.sh --create-only --file local-check.sh
```

- `--cwd <abs-path>` or `--remote <machine>:<remotePath>` (one required, mutually exclusive). For native WSL workspaces (no SSH required), use `--remote wsl:<distro>:/path`, `--remote wsl:default:/path`, or `--remote <distro>:/path`.
- `edit` validates every target in memory before writing (atomic all-or-nothing) and returns a compact unified diff.
- `edit` / `write` default to `--mode edit` (`workspace-write`, confined to the target directory); pass `--expected-version <v>` from `read` for optimistic concurrency.
- Exits `0` on success, `1` on file/edit refusal (`FS_NOT_FOUND`, `FS_EDIT_NOT_FOUND`, `FS_AMBIGUOUS_EDIT`, `FS_SANDBOX_DENIED`, `FS_STALE_VERSION`, `FS_NOT_OBSERVED`), `2` on unreachable or `fs-unavailable`.

### 6. Answer a permission approval

```sh
node <skill-dir>/scripts/dsh-inbox.mjs approve <approval-id> --wait
node <skill-dir>/scripts/dsh-inbox.mjs reject <approval-id> --wait --reason "out of scope"
```

- `--wait`: once accepted, immediately resume waiting on the task's SSE stream (`0`/`1`/`3`/`4`/`5`).
- `--reason <text>`: recorded on the decision.

### 7. Answer a user question or plan review

```sh
# Single-question shortcuts (auto-resolves question id via GET /v1/questions/<id>):
node <skill-dir>/scripts/dsh-inbox.mjs answer <question-id> --select "Tool only" [--custom "..."] --wait
node <skill-dir>/scripts/dsh-inbox.mjs answer <question-id> --skip --wait

# Multi-question batch (required when question_count > 1):
node <skill-dir>/scripts/dsh-inbox.mjs answer <question-id> --answers-json '{"answers":[{"id":"scope","selected":["Tool only"]}]}' --wait
node <skill-dir>/scripts/dsh-inbox.mjs answer <question-id> --answers-file answers.json --wait

# Withdraw the question (host receives ASK_CANCELLED):
node <skill-dir>/scripts/dsh-inbox.mjs answer <question-id> --cancel --reason "plan changed" --wait
```

- `--select <label>` is repeatable for multi-select; `--skip` sends `selected: []` with no `custom`.
- Every question ID must be answered once. Invalid batches exit `1` and keep the question pending, so fix and retry the same `<question-id>`.
- `--wait` resumes waiting on the task's SSE stream (`0`/`1`/`3`/`4`/`5`).

### 8. Cancel a task

```sh
node <skill-dir>/scripts/dsh-inbox.mjs cancel <task-id> --reason "off track: editing wrong module"
```

Abandons a queued or running task and records `Reason: <text>` in the cancelled result. Outcomes: `cancelled_queued`, `cancelling_running`, `already_finished` (result untouched), or `unknown`.

## Decision Guide: Context Budget, Checkpoints, Approvals & Questions

### Context budget & compaction (400k best-effort rule)

Make a **best effort** to keep a worker session's context below **400k tokens** — context beyond ~400k typically carries stale information that degrades judgment.

- **Never interrupt mid-turn for 400k**: Do **not** `cancel` a healthy, on-track running task just because `progress` approaches or crosses 400k. Let the active turn finish cleanly.
- **Prevent via task scoping & splitting**: Split complex work into focused, bounded tasks rather than packing multi-stage goals into one turn.
- **Decide between turns** using `context_tokens` from the previous result (or `session <session-id>`):
  - **Below 400k** and continuing related work → reuse with `--session <id>`.
  - **At or above 400k** and prior context is still useful → pass `--session <id> --compact` on the next dispatch.
  - **Switching to an unrelated task or stage** → omit `--session` and start a fresh conversation.

### At a checkpoint (exit `3`)

`dispatch` and `wait` never cancel on expiry; they query the last checkpoint window and print `progress` (`phase`, `last_chunk`, `reasoning_tokens`, `output_tokens`, `recent_tools`, `recent`, and live context usage).

| Signal | Action |
| --- | --- |
| **Generating**: `phase=reasoning` or `phase=tool_args_streaming` with a small `last_stream_chunk_sec_ago` | Actively generating — `wait <task-id>`. Watch `turn_reasoning_tokens`: cancel only if it plateaus or leaves scope. |
| **On target**: `phase=responding` / `tool_running`, `tool_calls` rising, `recent` matches the order | `wait <task-id>` to continue zero-token waiting. |
| **Stalled**: `phase=waiting_api` with a large `last_stream_chunk_sec_ago` or `none` | Likely a stalled upstream API — `cancel <task-id> --reason "..."`, then re-dispatch once healthy. |
| **Retrying**: `phase=retrying_api` | Host is retrying a failed API call. Allow one more checkpoint; if it keeps cycling with no stream, cancel. |
| **Looping**: `recent_tools` repeats the same call, e.g. `pwsh(python -m unittest) x3` | Stuck in a retry loop — `cancel <task-id> --reason "..."`, then re-dispatch a narrower task. |
| **Off track**: wrong files, wrong assumptions, unwanted refactor | `cancel <task-id> --reason "..."` immediately, then inspect `git status` / `git diff`. |

After cancelling, either continue the warm session (`--session <id>`, adding `--compact` if `context_tokens` is high or if the cancelled turn made 0 tool calls) or start a fresh session.

### On a permission request (exit `4`)

`dispatch` / `wait` wake immediately with `approval_id`, `tool_name`, `tool_arguments`, `reason`, and an embedded `progress` snapshot.

**Decide autonomously — do not disturb the user unless necessary:**
- **Approve (`approve <id> --wait`)**: clearly safe and within task scope (e.g., project tests/builds or in-scope commands).
- **Reject (`reject <id> --wait --reason "..."`)**: out of scope, unnecessary, or risky — the worker stays alive and adapts.
- **Cancel (`cancel <task-id> --reason "..."`)**: the task itself is off track or repeatedly escaping scope.
- **Ask the user only for genuine risk**: irreversible/destructive actions, secrets/credentials, writes outside the target repo not authorized by the user, or external side effects.

### On a user question (exit `5`)

`dispatch` / `wait` wake immediately with `question_id`, the `questions` batch (options, `detail`, `intent` such as `plan-review`), `timed`, and `progress`.

- **Answer directly**: choices already settled by the work order or your context → `answer <id> ... --wait`.
- **Escalate to the user**: product/scope ambiguity, unstated preferences, or destructive/external side effects → ask the user, then submit with `answer <id> ... --wait`.
- **Cancel**: mis-scoped question → `answer <id> --cancel --reason "..." --wait` (or `cancel <task-id>`).
- Use `--skip` only for genuinely optional items.

## Writing a Good Work Order

Include in every task body:
1. **Goal & scope**: exact module, bug, or feature.
2. **Constraints**: files to avoid, conventions, tests that must pass.
3. **Verification**: exact typecheck/test/build command (for `edit` tasks).
4. **Output format**: request a concise summary (root cause, changed files, verification results) rather than raw logs.

**Split work into micro-tasks.** One dispatch should carry **one concern and 1–2 files**. A multi-goal order makes a reasoning model stall for minutes before its first tool call; when refactoring a large file, prefer "copy then patch in small chunks" over generating hundreds of lines from scratch in one turn.

## Windows & WSL Environment Differences

On a Windows host, the shell a task lands in follows `--mode`: `edit` (`workspace-write`) typically runs Windows `pwsh`, while `full-access` may resolve to WSL `bash`. Do not assume they are interchangeable:

- **Paths**: a Windows absolute path like `C:\Users\me\scratch\out.json` inside WSL is a literal filename — convert with `wslpath` or `/mnt/<drive>/...`.
- **Toolchains**: Python environments, CLIs, and installed packages can differ between Windows and WSL.
- **Network**: proxy and egress settings are per-environment.

When the runtime matters, state it explicitly in the work order (e.g. "run under Windows `pwsh`" or "run under WSL `bash`").

## Exit Codes

| Code | `dispatch` / `wait` / `* --wait` | `approve` / `reject` / `answer` (no `--wait`) | `cancel` |
| --- | --- | --- | --- |
| `0` | Task `done` | Accepted | Acknowledged |
| `1` | Task `error` (on `session-busy`, omit `--session` or wait) | Refused / invalid / not found | Refused |
| `2` | Worker unreachable or CLI usage error | Worker unreachable / CLI error | Worker unreachable / CLI error |
| `3` | **Checkpoint expired** (still running; `progress` printed) | — | — |
| `4` | **Approval required** (permission details + `progress` printed) | — | — |
| `5` | **Question required** (`ask_user_question` / plan review + `progress` printed) | — | — |

> **Windows PowerShell 5.1 caveat:** an outer `powershell.exe -Command` wrapper collapses every non-zero exit code from a child command to **`1`**, so checkpoints (`3`), approvals (`4`), and questions (`5`) can all look like `Command exited with code 1`. The default text output already starts with a fixed first-line stage token (`done` / `error` / `checkpoint` / `approval` / `question`), so you do **not** need `--json` just to tell them apart; for scripts, inspect `--json`'s `stage` field or append `; Write-Host "EXIT=$LASTEXITCODE"` / `; exit $LASTEXITCODE`.
