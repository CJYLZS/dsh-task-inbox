---
name: dsh-worker
description: >-
  Delegate heavy coding, codebase exploration, multi-file refactoring, or long
  test-fix loops to a local DeepSeek Harness (DSH) worker through the
  dsh-task-inbox file protocol, keeping this orchestrator's context small.
  Use when a task requires broad file searching, large edits, or iterative test
  runs that can be summarized back cleanly.
---

# Delegating Work to DeepSeek Harness (`dsh-worker`)

Use `scripts/dsh-inbox.mjs` (relative to this skill's directory) for all worker operations. Never hand-craft protocol files or poll the inbox directory in a loop — the script handles atomic writes, liveness probes, checkpoint progress reporting, permission approvals, cancellation, and zero-token waiting.

**Core model:** The plugin has **no hard task timeout** and **forwards permission prompts to you** instead of blocking on a human at the DSH window. A task runs until it finishes (`0`/`1`), hits a wait checkpoint (`3`), or asks for permission (`4`) — in both `3` and `4`, the worker is **not** interrupted and you receive current `progress` so you can decide immediately.

## When to Delegate

- **Delegate to DSH**: broad codebase exploration, multi-file refactors, iterative test-fix loops, log analysis, or repetitive edits where you only need the final summary.
- **Do it yourself**: reading 1–3 known files, small targeted edits, or quick commands.

## Common Conventions

- **Inbox directory resolution**: `--dir <path>` > `$DSH_INBOX_DIR` > `$DSH_HOME/inbox` > `~/.dsh/inbox`.
- **Common flags** (supported across commands): `--dir <path>`, `--probe-ms <ms>` (default `2000`), `--archive` (or `DSH_INBOX_ARCHIVE=1`, moves read results/answers/receipts into `<dir>/archive/`), `--json`.
- **Checkpoint flags** (`dispatch`, `wait`, `approve --wait`, `reject --wait`): `--checkpoint <sec>` (default `300`; `--wait-sec` is an alias, passing both is refused).

## Commands

### 1. Check worker liveness & queue

```sh
node <skill-dir>/scripts/dsh-inbox.mjs status
```

Reports `watching`, `dir`, `running`, `queued`, `last`, and `worst_case_ms`. Exits `2` if DSH is not running or not watching that directory.

### 2. Dispatch a task

```sh
node <skill-dir>/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode edit \
  --checkpoint 300 \
  --body-file /path/to/task.txt
```

- `--cwd <abs-path>` (**required**): absolute working directory and sandbox boundary for `read-only` / `edit`.
- `--mode read-only|edit|full-access` (default: `read-only`): enforced both in prompt and DSH session sandbox:
  - `read-only` → `read-only` (no writes).
  - `edit` → `workspace-write` (writes confined to `--cwd`).
  - `full-access` → `danger-full-access` (unrestricted machine writes; **only use when the user explicitly approves**).
- `--session <id>`: omit to start a new conversation in `--cwd`; pass a prior `session_id` to continue warm context.
- `--compact`: compact the named `--session` before admitting the task (requires `--session`; fails without sending the prompt if compaction fails or no compaction backend is mounted).
- `--body <text>` | `--body-file <path>` | stdin: task instructions (prefer `--body-file` or stdin for multi-line prompts).
- `--task-id <id>`: custom task ID (default: auto-generated).
- `--no-probe`: skip initial liveness check.
- `--no-wait`: publish and return `task_id` immediately.

Completed results report `context_tokens`, `context_window`, and `context_ratio` (when measurable), plus `compacted` when `--compact` was requested.

### 3. Wait for a dispatched task

```sh
node <skill-dir>/scripts/dsh-inbox.mjs wait <task-id> --checkpoint 300
```

Blocks for `result-<task-id>.md` without creating a new task. Use after `--no-wait` or after a checkpoint (`3`) when you decide to keep waiting. If the task finished right before the checkpoint query, returns the final result directly (`0`/`1`).

### 4. Query a task or session (read-only)

```sh
node <skill-dir>/scripts/dsh-inbox.mjs task <task-id> [--limit 5] [--window-sec 0]
node <skill-dir>/scripts/dsh-inbox.mjs session <session-id>
```

- `task`: reports `unknown`, `queued`, `running` (with `progress`: `elapsed_sec`, `last_activity_sec_ago`, `tool_calls`, `last_tool`, live `context_tokens` / `context_window` / `context_ratio` when measurable, and recent sampled assistant text — never reasoning or tool output), or `finished` (with result fields, context level, and body). `--limit` caps samples (default `5`, max `20`); `--window-sec` restricts to the last N seconds (`0` = whole turn).
- `session`: probes a conversation's live state (`idle`, `running`, or `cold`) and current context usage (`context_tokens`, `context_window`, `context_ratio`) without waking a cold session. Use before resuming an older `session_id` to decide whether to reuse, compact, or start fresh.

### 5. Answer a permission approval

```sh
node <skill-dir>/scripts/dsh-inbox.mjs approve <approval-id> --wait
node <skill-dir>/scripts/dsh-inbox.mjs reject <approval-id> --wait --reason "out of scope"
```

- `--wait`: once the decision receipt is accepted, immediately resume waiting for the task result (may exit `4` again for another approval, `3` at checkpoint, or `0`/`1` on completion).
- `--reason <text>`: recorded on the decision.
- `--timeout <sec>`: receipt wait cap (default `worst_case_ms + 60`).

### 6. Cancel a task

```sh
node <skill-dir>/scripts/dsh-inbox.mjs cancel <task-id> --reason "off track: editing wrong module"
```

Abandons a queued or running task and records `Reason: <text>` in `result-<task-id>.md`. Outcomes: `cancelled_queued`, `cancelling_running`, `already_finished` (result left untouched), or `unknown`. Supports `--timeout <sec>` for ack wait cap.

## Decision Guide: Context Budget, Checkpoints & Approvals

### Context budget & compaction (400k best-effort rule)
Make a **best effort** to keep a worker session's context below **400k tokens** — context beyond ~400k typically carries substantial stale or irrelevant information that degrades agent judgment and reliability.

- **Best-effort, never interrupt mid-turn for 400k**: Do **not** `cancel` a healthy, on-track running task just because its checkpoint `progress` approaches or crosses 400k (e.g., 399k → 410k). Let the active turn finish cleanly.
- **Prevent via task scoping & splitting**: The primary way to stay under 400k is splitting complex work into focused, bounded tasks rather than packing multi-stage goals into one turn.
- **Decide between turns** using `context_tokens` from the previous `result` (or `session <session-id>` before resuming an older session):
  - **Below 400k** and continuing related work → reuse with `--session <id>`.
  - **At or above 400k** (e.g., a rare complex turn exceeded 400k on its own) and prior context is still useful → pass `--session <id> --compact` on the next dispatch so the worker compacts before seeing the new prompt.
  - **Switching to an unrelated task or stage** → omit `--session` and start a fresh conversation (cleaner and cheaper than compacting).

### At a checkpoint (exit `3`)
`dispatch` and `wait` never cancel on expiry; they automatically query the last checkpoint window and print `progress` (including live `context_tokens` / `context_window` / `context_ratio` when available). Decide from `last_activity_sec_ago`, `tool_calls`, and `recent`:

| Signal | Action |
| --- | --- |
| Active (`last_activity_sec_ago` small, `tool_calls` rising) and on target | `wait <task-id>` to continue zero-token waiting (even if `context_tokens` approaches/crosses 400k; compact before the *next* turn instead) |
| Stalled (`last_activity_sec_ago` large, `tool_calls` flat) or looping on the same error | `cancel <task-id> --reason "..."`, then re-dispatch a narrower task |
| Off track (wrong files, wrong assumptions, unwanted refactor) | `cancel <task-id> --reason "..."` immediately, then inspect `git status` / `git diff` |

After cancelling, either **continue the warm session** (`--session <id>`, adding `--compact` if `context_tokens` is high) if the context is still useful, or **clean the tree and start a fresh session** if the misunderstanding was structural.

### On a permission request (exit `4`)
When the worker hits a sandbox/permission boundary, `dispatch` / `wait` wake immediately with `approval_id`, `tool_name`, `tool_arguments`, `reason`, and an embedded `progress` snapshot (no extra `task` query needed).

**Decide autonomously — do not disturb the user unless necessary:**
- **Approve (`approve <id> --wait`)**: clearly safe and within task scope (e.g., running project tests/builds or in-scope commands).
- **Reject (`reject <id> --wait --reason "..."`)**: out of scope, unnecessary, or risky — the worker stays alive and adapts without that action.
- **Cancel (`cancel <task-id> --reason "..."`)**: the task itself is off track or repeatedly trying to escape scope.
- **Ask the user only for genuine risk**: irreversible/destructive actions, credentials/secrets, writes outside the target repository that the user did not authorize, or external side effects.

## Writing a Good Work Order

Include in every task body:
1. **Goal & scope**: exact module, bug, or feature.
2. **Constraints**: files to avoid, conventions, tests that must pass.
3. **Verification**: exact typecheck/test/build command (for `edit` tasks).
4. **Output format**: request a concise summary (root cause, changed files, verification results) rather than raw logs.

## Exit Codes

| Code | `dispatch` / `wait` / `approve --wait` / `reject --wait` | `approve` / `reject` (no `--wait`) | `cancel` |
| --- | --- | --- | --- |
| `0` | Task `done` | Receipt accepted | Acknowledged |
| `1` | Task `error` (on `session-busy`, omit `--session` or wait) | Refused / expired | Refused |
| `2` | Worker unreachable or CLI usage error | Worker unreachable / CLI error | Not watching / CLI error |
| `3` | **Checkpoint expired** (still running; `progress` printed) | Receipt timed out | Ack timed out (task may still run) |
| `4` | **Approval required** (blocked on permission; details + `progress` printed) | — | — |
