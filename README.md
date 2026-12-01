# dsh-task-inbox

Turn a DeepSeek Harness conversation into a **file-driven worker** for another agent.

An orchestrator — Antigravity, a script, another model — writes `task-<id>.md` into one
directory and waits for `result-<id>.md`. The searching, editing, and test running happen
inside the Harness conversation; only the summary travels back. The orchestrator's context
stays small no matter how much work the worker did.

It can also ask what became of a dispatch: `query-<id>.md` is answered from the plugin's own
state into `answer-<id>.md`, without waiting for a task or touching a conversation.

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

`/inbox on` with no path uses `inboxDir` from configuration, and falls back to
`<DSH_HOME>/inbox`.

Watching is on for one directory at a time, and the switch is per Harness process, not per
conversation: the inbox is a mailbox, and every task says which conversation should open it.

## The file contract

### Task — written by the upstream

```markdown
---
task_id: "20261201-152001"
cwd: "d:/code/my-project"
session_id: ""
mode: "edit"
timeout_sec: 300
---

Fix the concurrent-refresh race in `src/auth/`, then run the auth unit tests.
Report only: root cause, files changed, test result.
```

| key | required | meaning |
| --- | --- | --- |
| `task_id` | no | Must match the file name when present. |
| `cwd` | **yes** | Absolute directory the work happens in. |
| `session_id` | no | Empty: start a new conversation here. Set: continue exactly that conversation. |
| `mode` | no | `read-only` (default) or `edit`. |
| `timeout_sec` | no | Wall clock for this task; `0` or absent uses `defaultTimeoutSec`. |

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

`status` is `done`, `error`, or `timeout`. `error` and `timeout` also carry an `error` field
with the reason. `session_id` is the conversation that ran the task: pass it back on the next
task to continue that conversation, which keeps the worker's context warm.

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

| kind | what comes back |
| --- | --- |
| `status` | Watched directory, the running task, the queued task ids, the last result. |
| `task` | `unknown`, `queued`, `running`, or `finished` for one task id — with the published result's fields and body when there is one. |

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

## Configuration

```yaml
- insert:
    - id: task-inbox
      name: 'dsh-task-inbox'
      config:
        inboxDir: ''            # absolute; empty means "wait for /inbox on"
        defaultTimeoutSec: 300
        maxResultChars: 20000   # model output kept in a result file
        sweepIntervalMs: 1000   # fallback scan; fs.watch is the fast path
```

`inboxDir` non-empty starts the watcher at load. All four fields are editable at runtime
without remounting the plugin.

## Known limitations

- **`mode` is a prompt directive, not a sandbox.** It tells the model what it may do; the
  file policy that actually refuses writes is the session's own sandbox mode. A `read-only`
  task still runs in a conversation whose policy permits edits.
- **Task ids must be unique per dispatch.** A second task with the same id after the first
  result was archived is ignored until the Harness process restarts. The same holds for query
  ids: a query that reuses an id whose answer still exists is not answered again, so the answer
  read is the earlier one.
- **Queries are only answered while watching.** There is nothing to answer them from when
  `/inbox off`, so a query written then waits for the next `/inbox on` — past `worst_case_ms`,
  which is what that bound exists to tell you.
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
