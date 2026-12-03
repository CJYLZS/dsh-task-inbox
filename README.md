# dsh-task-inbox

Turn a DeepSeek Harness conversation into a **file-driven worker** for another agent.

An orchestrator — Antigravity, a script, another model — writes `task-<id>.md` into one
directory and waits for `result-<id>.md`. The searching, editing, and test running happen
inside the Harness conversation; only the summary travels back. The orchestrator's context
stays small no matter how much work the worker did.

It can also ask what became of a dispatch: `query-<id>.md` is answered from the plugin's own
state into `answer-<id>.md`, without waiting for a task or touching a conversation. While a task
is still running, that answer reports what its turn is doing — recent assistant text and the tools
it has called — so an orchestrator can tell a busy turn from a stuck one.

```
upstream agent                          .dsh-inbox/                     this plugin
   |                                        |                              |
   |-- 1. write task-<id>.tmp.md            |                              |
   |-- 2. rename to task-<id>.md ---------> | -- 3. claim (atomic rename) ->|
   |                                        |                              |-- 4. run the turn
   |-- 5. wait for a file (0 tokens)        | <-- 6. result-<id>.md --------|
   |<-- 7. read the summary                 |                              |
```

## Install

The plugin is a normal Harness bundle patch:

```jsonc
// <DSH_HOME>/profiles/<profile>/package.json
{
  "dependencies": { "dsh-task-inbox": "github:CJYLZS/dsh-task-inbox" },
  "dsh": { "profile": { "bundles": [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "dsh-task-inbox"
  ] } }
}
```

Restart the app after installing. The bundle ships a built `lib/`, so no build step runs on
your machine.

## Use

```
/inbox on D:\work\inbox     # start watching a directory
/inbox status               # what is watching, what is running, what is queued
/inbox off                  # stop; a running turn is cancelled
```

`/inbox on` with no path uses `inboxDir` from configuration, then `$DSH_INBOX_DIR`, then
`$DSH_HOME/inbox`, then `~/.dsh/inbox`.

Watching is on for one directory at a time, and the switch is per Harness process, not per
conversation: the inbox is a mailbox, and every task says which conversation should open it.

A deployment that always serves an upstream agent should not need the command at all: with
`autoWatch: true`, or with `DSH_INBOX_DIR` exported, the watcher starts with the plugin, so a
Harness restart resumes where it left off and the upstream never learns the process changed.

## Upstream Agent Skill

The repository bundles a cross-agent skill in `skills/dsh-worker/` (`SKILL.md` + a zero-dependency
Node 22+ client `scripts/dsh-inbox.mjs`) so an orchestrator such as Antigravity, Claude Code, or
Codex can delegate work without hand-crafting files or polling in a loop.

Copy or symlink `skills/dsh-worker/` into your agent's skills directory (for example,
`~/.gemini/config/skills/dsh-worker` or `.agents/skills/dsh-worker` for Antigravity,
`~/.claude/skills/dsh-worker` for Claude Code), then invoke:

```sh
node skills/dsh-worker/scripts/dsh-inbox.mjs status
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode read-only \
  --checkpoint 300 \
  --body "Summarize how auth token refresh works."
node skills/dsh-worker/scripts/dsh-inbox.mjs wait <task-id>
node skills/dsh-worker/scripts/dsh-inbox.mjs task <task-id>
```

`dsh-inbox.mjs` resolves the inbox directory from `--dir`, `$DSH_INBOX_DIR`, `$DSH_HOME/inbox`, or
`~/.dsh/inbox`. Before writing a task, `dispatch` probes `status` by default so an unwatched inbox
fails fast (exit code `2`); exit code `0` means `done`, and `1` means the worker returned `error`.

There is no task deadline. `--checkpoint <sec>` (default 300, `--wait-sec` as its alias) is how long
`dispatch` or `wait` blocks before asking the worker for the progress of that window. When it
expires the command prints the progress and exits `3` without touching the task, so the orchestrator
decides whether to wait again or to cancel and correct course.

## The file contract

### Task — written by the upstream

```markdown
---
task_id: "20261201-152001"
cwd: "d:/code/my-project"
session_id: ""
mode: "edit"
---

Fix the concurrent-refresh race in `src/auth/`, then run the auth unit tests.
Report only: root cause, files changed, test result.
```

| key | required | meaning |
| --- | --- | --- |
| `task_id` | no | Must match the file name when present. |
| `cwd` | **yes** | Absolute directory the work happens in. |
| `session_id` | no | Empty: start a new conversation here. Set: continue exactly that conversation. |
| `mode` | no | `read-only` (default), `edit`, or `full-access`. It both instructs the model and sets the session's sandbox mode (`read-only` / `workspace-write` / `danger-full-access`). |

A task has no timeout key. `timeout_sec` from an older producer is ignored like any other unknown
key: the turn runs until it ends or until a `cancel` request names it. Deciding that a long turn is
no longer worth waiting for belongs to the upstream agent, which makes it from the progress a
`task` query reports.

Writers publish atomically: write `task-<id>.tmp.md`, then rename to `task-<id>.md`. The
plugin ignores any name containing `.tmp.`.

### Result — written by this plugin

```markdown
---
task_id: "20261201-152001"
status: "done"
session_id: "session-3f2a91c4"
cwd: "d:/code/my-project"
duration_sec: 42
---

Root cause: two callers refreshed the same token because the in-flight promise was
cleared before the request settled. Changed `src/auth/refresh.ts`. `npm test auth` passes 12/12.
```

`status` is `done` or `error`. An `error` result also carries an `error` field with the reason.
`session_id` is the conversation that ran the task: pass it back on the next task to continue that
conversation, which keeps the worker's context warm.

### Query — written by the upstream

A result only appears when a task finishes, so a dispatch that was lost leaves the upstream
waiting for a file that will never be written. A query asks this plugin what it knows, and it is
answered from the plugin's own state: no conversation, no model, nothing queued behind a
running task.

```markdown
---
query_id: "q-20261201-160000"
kind: "task"
target: "20261201-152001"
---
```

| key | required | meaning |
| --- | --- | --- |
| `query_id` | no | Must match the file name when present. |
| `kind` | **yes** | `status` or `task`. |
| `target` | for `task` | Task id to report on. |
| `progress_limit` | no | Samples a `running` answer may carry: default 5, at most 20. |
| `progress_window_sec` | no | Only sample the last this many seconds of the turn; `0` or omitted means the whole turn. |

| kind | what comes back |
| --- | --- |
| `status` | Watched directory, the running task, the queued task ids, the last result. |
| `task` | `unknown`, `queued`, `running`, or `finished` for one task id — with the published result's fields and body when there is one, and the running turn's recent progress while it is still running. |

`unknown` is the answer that matters: the plugin never saw that task id, so the dispatch was lost
or its result was never written. Send it again. The body of a query file is free-form and
ignored, so an upstream may leave its own notes in it.

### Answer — written by this plugin

```markdown
---
query_id: "q-20261201-160000"
kind: "task"
target: "20261201-152001"
ok: "true"
worst_case_ms: 1150
---

{
  "state": "finished",
  "result": {
    "status": "done",
    "session_id": "session-3f2a91c4",
    "cwd": "d:/code/my-project",
    "duration_sec": 42,
    "error": null
  },
  "body": "Root cause: two callers refreshed the same token because ..."
}
```

The body is always one JSON object, so the upstream parses rather than reads it. `ok` is
`"false"` when the query file itself could not be read — no `kind`, an unknown one, or a `task`
query without a target — and `error` says why. A refused query is still answered: silence would
tell the upstream nothing at all.

**Give up after `worst_case_ms`.** That is this plugin's worst case for producing an answer: one
scan interval, the watcher debounce, and the publish retry budget. With the defaults it is
1150 ms. If no `answer-<id>.md` exists by then, the query failed — the plugin is not loaded, or
it is not watching that directory — and waiting longer will not help. `/inbox status` prints the
same value as `Query answer bound`.

#### Progress while a task runs

A `task` query answered while the worker is inside that task's turn carries a `progress` object as
well. It is sampled from the session events this process already receives and kept in memory:
nothing is written to disk, nothing is replayed, and no model is asked anything.

```json
{
  "state": "running",
  "result": null,
  "body": "",
  "progress": {
    "session_id": "session-3f2a91c4",
    "elapsed_sec": 320,
    "last_activity_sec_ago": 5,
    "tool_calls": 14,
    "last_tool": "run_command",
    "window_sec": 600,
    "omitted_entries": 6,
    "recent": [{ "at_sec": 210, "text": "The retry loop is the suspect." }]
  }
}
```

| field | meaning |
| --- | --- |
| `session_id` | Conversation running the task; `null` only in the moment before a new one exists. |
| `elapsed_sec` | Seconds since the task started. |
| `last_activity_sec_ago` | Seconds since the last sampled message or tool call. |
| `tool_calls`, `last_tool` | How many tools the turn has called, and the most recent one. |
| `window_sec` | Window the answer applied; `0` means the whole turn. |
| `omitted_entries` | Samples the window held but the answer did not carry, so `recent.length + omitted_entries` is what it held. |
| `recent` | Oldest first; `at_sec` is seconds from the start of the task. |

Read `last_activity_sec_ago` against `tool_calls`: a rising gap with the count still climbing is a
turn working quietly, while both standing still is a turn that has stalled. Only assistant text is
sampled — never reasoning, never tool arguments, never tool output — because the question is
whether the work is moving in the right direction, and tool traffic is both the bulkiest and the
least trustworthy thing to forward.

Each sample keeps at most 300 characters, and the whole list is capped by `maxProgressChars` (2000
by default). Over budget, the oldest samples go first, so the newest progress always survives and
`omitted_entries` says how much was dropped. `progress` is absent for `queued`, `finished` and
`unknown` answers, so a consumer written before this existed still parses them unchanged.

### Cancel — written by the upstream

```markdown
---
cancel_id: "c-20261201-160500"
target: "20261201-152001"
reason: "the plan changed"
---

Abandon it.
```

| key | required | meaning |
| --- | --- | --- |
| `cancel_id` | no | Must match the file name when present. |
| `target` | **yes** | Task id to abandon, queued or running. |
| `reason` | no | Why it is no longer wanted; repeated as `Reason: …` in the result body. |

The body is ignored. Write it atomically like any other request (`cancel-<id>.tmp.md`, then
rename); it is acknowledged within one scan, the same bound a query has. Cancelling is the only
request that changes what the worker does, which is why it is a channel of its own rather than a
third query kind — a query stays safe to repeat only as long as answering it never acts.

### Cancel acknowledgement — written by this plugin

```markdown
---
cancel_id: "c-20261201-160500"
target: "20261201-152001"
ok: "true"
worst_case_ms: 1150
---

{
  "outcome": "cancelling_running"
}
```

| `outcome` | what happened |
| --- | --- |
| `cancelled_queued` | It had not started and never will. `result-<target>.md` already says `error` / `cancelled`. |
| `cancelling_running` | Its turn was asked to stop. `result-<target>.md` follows through the ordinary result path with `error: "cancelled"`, so wait for that file for the summary. |
| `already_finished` | A result already existed and was left untouched — overwriting one the upstream may have read would be worse than doing nothing. |
| `unknown` | Nothing was queued, running, or finished under that id. Dispatch again rather than wait. |

`ok: "false"` means the request itself was refused — unreadable frontmatter, a missing `target`,
an id that cannot be a file name — and `error` carries the reason. Every request is
acknowledged, refused or not, because silence leaves the upstream waiting for a file that will
never appear.

## Routing rules

- **A task that starts a conversation attaches it to a workspace.** The GUI groups
  conversations by workspace, so a conversation created for `D:\work\api` becomes a session of
  the workspace registered for that directory — created on demand if it does not exist yet.
  That is what makes the worker watchable and takeable-over instead of an invisible turn.
- **A named conversation that is mid-turn is refused immediately.** Two upstream agents
  steering one conversation would interleave their instructions and neither answer could be
  attributed, so the result is an `error` saying the session is busy. Dispatch with an empty
  `session_id` for a separate conversation, or retry after that turn ends.
- **`cwd` is the sandbox boundary.** A conversation's file policy is bounded by the directory
  it was created in, so a task can only be routed to a conversation that can write where it
  was told to work. That is why `cwd` is required and why the plugin never silently retargets
  a task to a different directory.
- **Tasks run one at a time**, in arrival order, because one conversation cannot run two turns
  at once.
- **A claim is atomic.** The worker renames the task to `task-<id>.md.running`; of any number
  of workers and processes, exactly one wins. Queries are claimed the same way.
- **A query never waits behind a task.** It is answered by the same scan that accepts tasks, so
  an answer arrives within `worst_case_ms` even while a turn runs for minutes.
- **An answer is eventually written, not best-effort.** The claim is released only after the
  answer file is on disk, so a write that fails is retried by the next scan, and a query left
  claimed by a crash is answered on the next start instead of reported as interrupted.
- **A restart does not silently retry.** A `.running` file with no result becomes an `error`
  result naming the interruption, because re-running an edit task on a half-applied tree is
  worse than asking for a fresh attempt.
- **A cancel never waits behind a task.** It is acted on before the same scan accepts new work,
  so a cancel cannot arrive and then have the task it names start anyway.
- **No task has a deadline.** A turn ends when it ends or when a cancel stops it; a plugin-side
  timer could only guess, and a wrong guess kills a healthy long task. Whether a turn is still
  worth waiting for is the upstream agent's call, made from the progress a `task` query reports.
  The bundled client makes that call cheap: its checkpoint (`--checkpoint`, 300 s by default)
  expires into a progress report and exit code `3`, leaving the task untouched.
- **A cancelled turn is a normal result.** Stopping a running task aborts its turn, so a cancelled
  task reports `status: "error"`, `error: "cancelled"` and whatever summary the turn had produced.
  Files it had already changed are left as they are. The request's `reason`, when it had one, is
  repeated in the body below a `Reason:` line — the same for a task stopped before it started.

## Configuration

```yaml
- insert:
    - id: task-inbox
      name: 'dsh-task-inbox'
      config:
        inboxDir: ''            # absolute; empty means "no directory named"
        autoWatch: false        # true: watch the default inbox at load
        archiveAfterHours: 0    # > 0: move spent files to archive/YYYY-MM/ when old
        maxResultChars: 20000   # model output kept in a result file
        maxProgressChars: 2000  # characters a task query spends on live progress
        sweepIntervalMs: 1000   # fallback scan; fs.watch is the fast path
```

A non-empty `inboxDir` starts the watcher at load. With it empty, `autoWatch: true` or an
exported `DSH_INBOX_DIR` starts it instead, on the same directory `dsh-inbox.mjs` resolves — one
variable, both ends of the protocol. Every field is editable at runtime without remounting the
plugin, except that `autoWatch` is read at load: flipping it mid-run starts nothing, because
starting and stopping belongs to `/inbox on` and `/inbox off`.

## Archiving

Only the two ends of the inbox can decide when a finished file is spent, so both offer a way, and
they are independent:

- **The consumer archives what it has read.** `dsh-inbox.mjs` takes `--archive` (or
  `DSH_INBOX_ARCHIVE=1`) and renames each result, answer, or acknowledgement into
  `<inboxDir>/archive/` after printing it. This is the better default: the reader is the only one
  that knows a file was fully consumed, so nothing can be moved out from under it.
- **The plugin archives by age.** `archiveAfterHours: 24` moves `result-*.md`, `answer-*.md` and
  `cancel-ack-*.md` that are older than that into `<inboxDir>/archive/YYYY-MM/`, at most once
  every ten minutes and once at load. It never moves `task-*`, `query-*`, `cancel-*`, a
  `.running` claim, or a `.tmp` write: an unread request is work not yet done.

The two layouts coexist — the client archives flat, the age sweep buckets by month, and nothing
reads either — so use whichever you prefer if the difference matters. Archiving has one visible
consequence: a `task` query for an archived result answers `unknown`, because the query reads the
result file and the file has moved.

## Known limitations

- **`full-access` is the whole machine, not the working directory.** That mode sets the session's
  sandbox to `danger-full-access`, so the worker may write anywhere the Harness process can. It is
  there for tasks the user explicitly approved with that reach; `read-only` and `edit` stay
  confined to reading and to the session's `cwd` respectively.
- **Task ids must be unique per dispatch.** A second task with the same id after the first
  result was archived is ignored until the Harness process restarts. The same holds for query
  ids: a query that reuses an id whose answer still exists is not answered again, so the answer
  read is the earlier one.
- **A cancel id must be unique per request.** A request whose acknowledgement already exists is
  not acted on again, so a reused id reads the earlier acknowledgement.
- **Queries are only answered while watching.** There is nothing to answer them from when
  `/inbox off`, so a query written then waits for the next `/inbox on` — past `worst_case_ms`,
  which is what that bound exists to tell you.
- **Progress is memory-only, and only for the turn that is running.** A `task` query sees nothing
  before the turn starts or after it ends, and a restart starts the sample empty: the events that
  fed it belong to a process that is gone.
- **The session controller is required for new or cold conversations.** It ships with the web
  and desktop bundles. A composition without it can still serve tasks to conversations that
  are already live; creating or resuming one reports an `error` result instead.
- **No UI surface yet.** `/inbox status` is the status bar. There is no client half and no
  settings page.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm test          # node --test, no tsx; avoid enum and parameter properties
pnpm run build     # writes lib/, which is committed
```

`lib/` is a committed artifact: rebuilding is part of the change, not a release step.
