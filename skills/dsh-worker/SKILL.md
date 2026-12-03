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

Use the bundled zero-dependency Node script `scripts/dsh-inbox.mjs` (relative to
this skill's directory) to talk to a local DeepSeek Harness running the
`dsh-task-inbox` plugin. Never hand-craft task files with shell redirections or
poll the inbox directory in a loop — the script handles atomic writes, liveness
probing, cancellation, and zero-token waiting.

## When to Delegate

- **Delegate to DSH**: broad codebase investigation, multi-file refactors,
  iterative bug-fix + test loops, log analysis, or repetitive edits where you
  only need the final summary.
- **Do it yourself**: reading 1–3 known files, small targeted edits, or quick
  commands that do not justify a full worker turn.

## Inbox Directory Resolution

`dsh-inbox.mjs` resolves the inbox directory in this order:
1. `--dir <path>`
2. `$DSH_INBOX_DIR`
3. `$DSH_HOME/inbox`
4. `~/.dsh/inbox`

## Commands

### 1. Check worker liveness & queue

```sh
node <skill-dir>/scripts/dsh-inbox.mjs status
```

Returns `watching`, watched `dir`, currently `running` task id, `queued` ids,
`last` result, and `worst_case_ms`. Exits `2` if DSH is not running or not
watching that directory.

### 2. Dispatch a task and wait for its summary

```sh
node <skill-dir>/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode read-only \
  --timeout 300 \
  --body "Investigate how auth tokens are refreshed. Report only: file paths, call chain, and any race conditions."
```

For multi-line or complex prompts, avoid shell quoting issues by passing
`--body-file <path>` or piping stdin:

```sh
node <skill-dir>/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode edit \
  --session "session-3f2a91c4" \
  --body-file /path/to/task.txt
```

Key flags:
- `--cwd <abs-path>` (**required**): absolute directory the worker operates in.
  It is also the DSH session's sandbox boundary for `read-only` and `edit`;
  `full-access` lifts that boundary.
- `--mode read-only|edit|full-access` (default: `read-only`): the worker's
  permission for this task. It both directs the worker in the prompt and sets
  the DSH session's sandbox mode, so the worker is actually confined:
  - `read-only` sets the session sandbox to `read-only` — the worker cannot
    create, modify, or delete files.
  - `edit` sets it to `workspace-write` — the worker may write inside `--cwd`,
    the session's workspace boundary.
  - `full-access` sets it to `danger-full-access` — the worker may write
    anywhere the Harness process can, including outside `--cwd`. **If the user
    explicitly approves, tasks may be dispatched using the full-access mode**;
    otherwise stay with `read-only` or `edit`.
  Never use `full-access` on a task whose `--cwd` you would not trust with
  unrestricted writes, since that mode is the whole machine, not the repository.
- `--session <id>` (optional): omit to start a new DSH conversation attached to
  the `--cwd` workspace; pass the `session_id` from a previous result to
  continue that warm conversation.
- `--timeout <sec>` (optional): wall-clock cap for the worker turn.
- `--no-wait`: publish the task and return the `task_id` immediately.
- `--archive` (or `DSH_INBOX_ARCHIVE=1`): once the result has been printed, move
  `result-<task-id>.md` into `<inbox-dir>/archive/`. Use it when this
  orchestrator runs unattended and will never re-read a result; leave it off
  when a human may want to open the file later.
- `--json`: emit machine-readable JSON on stdout.

### 3. Query a specific task

```sh
node <skill-dir>/scripts/dsh-inbox.mjs task <task-id>
```

Reports `unknown`, `queued`, `running`, or `finished` (with the result fields
and body). `unknown` means the worker never saw that task id.

While the task is `running`, the answer also carries that turn's recent
progress: `elapsed_sec`, `last_activity_sec_ago`, `tool_calls`, `last_tool`, and
a few sampled assistant messages. Narrow it with two flags:

```sh
node <skill-dir>/scripts/dsh-inbox.mjs task <task-id> --limit 3 --window-sec 600
```

- `--limit <n>`: how many samples to report (default 5, at most 20).
- `--window-sec <sec>`: only sample the last `<sec>` seconds; `0` or omitted
  means the whole turn.

Read `last_activity_sec_ago` against `tool_calls`: a recent sign of life with the
tool count rising means the turn is working quietly, both standing still means
it has stalled, and samples naming the wrong files mean it went off track. Only
assistant text is sampled — never reasoning, never tool arguments or output — so
the block stays small and says where the work is going, not what it ran.

`status` and `task` are read-only: they never change a task, a result, or a
queued item, so query as often as you need. Add `--archive` (or export
`DSH_INBOX_ARCHIVE=1`) when you also want the answer file they read moved into
`<inbox-dir>/archive/`; without it every answer stays where it was for another
reader.

### 4. Cancel a superseded task

Use this when you dispatched a task and then stopped wanting its result: the
user redirected you, the plan changed, or the task went to the wrong repository.
Cancelling is the cheap way to abandon it — it costs one file and one
acknowledgement instead of waiting out the task, and it frees the worker's
serial queue for the task that actually matters now.

```sh
node <skill-dir>/scripts/dsh-inbox.mjs cancel <task-id> --reason "superseded by user"
```

The CLI writes one `cancel-<cancel-id>.md` request, waits for
`cancel-ack-<cancel-id>.md`, and prints what happened to the target:

| Outcome | Meaning |
| --- | --- |
| `cancelled_queued` | Dequeued before it started; `result-<task-id>.md` now says `error`/`cancelled`. |
| `cancelling_running` | The running turn was asked to stop; `result-<task-id>.md` arrives shortly. |
| `already_finished` | Nothing was left to cancel; `result-<task-id>.md` was left untouched, so read it if you still want that work. |
| `unknown` | The worker never saw that task id — a typo, or the wrong inbox directory. |

Flags:
- `--reason <text>` (optional): recorded with the request and repeated as a
  `Reason: <text>` line in `result-<task-id>.md`, so the result explains why the
  work stopped instead of only that it did.
- `--timeout <sec>` (optional): cap on the ack wait; the default is the
  `worst_case_ms` the liveness probe reported plus 60 seconds of grace.
- `--archive` (or `DSH_INBOX_ARCHIVE=1`): move the ack into
  `<inbox-dir>/archive/` once it has been read.

## Writing a Good Work Order

Every task body should be self-contained and specify:
1. **Goal & scope**: exact module, bug, or feature to investigate or change.
2. **Constraints**: files to avoid, coding conventions, or tests that must pass.
3. **Verification**: exact build/typecheck/test command to run (for `edit` tasks).
4. **Output format**: explicitly ask for a concise summary (e.g., *root cause,
   files changed, verification output*) rather than raw logs or full files.

## Handling Exit Codes & Follow-ups

| Exit code | Meaning | Next step |
| --- | --- | --- |
| `0` | Task `done` | Read the summary; save `session_id` if you plan a follow-up turn in the same context. |
| `1` | Task returned `error` or `timeout` | Inspect `error` and the result body. If `error` is `session-busy`, either omit `--session` to start a separate conversation or wait until it finishes. On `timeout`, narrow the scope or increase `--timeout`. |
| `2` | Worker unreachable / CLI error | Confirm DSH is running and watching the inbox (`/inbox on <dir>` or `inboxDir` set in profile config), and that `--dir` / `DSH_INBOX_DIR` matches. |

`cancel` uses the same `0` (acknowledged), `1` (refused, with the worker's
`error` printed) and `2` (not watching, nothing written) codes, and adds `3`:
the request was written but no acknowledgement arrived before the deadline, so
the task may still be running and its result file may still appear.
