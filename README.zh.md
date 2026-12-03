# dsh-task-inbox

把一个 DeepSeek Harness 对话变成**文件驱动的 Worker**，供其他 agent 调用。

上游编排方（Antigravity、脚本、另一个模型）只往一个目录里写 `task-<id>.md`，然后等
`result-<id>.md`。检索、改代码、跑测试全部发生在 Harness 对话内，只有摘要回传。无论 Worker
干了多少活，上游的上下文都不会变大。

它还可以查已派出的单子怎么样了：`query-<id>.md` 由插件用自己的状态直接回答成
`answer-<id>.md`，既不等任务、也不碰对话。任务还在跑时，这个回答会带上那一回合正在干什么——
最近的助手文本和调用过的工具——所以上游能分清"在忙"和"卡住了"。

```
上游 agent                              .dsh-inbox/                     本插件
   |                                        |                              |
   |-- 1. 写 task-<id>.tmp.md               |                              |
   |-- 2. 重命名为 task-<id>.md ----------> | -- 3. 原子认领（rename） ---> |
   |                                        |                              |-- 4. 执行回合
   |-- 5. 等文件（0 token 挂起）            | <-- 6. result-<id>.md --------|
   |<-- 7. 读摘要                           |                              |
```

## 安装

就是一个普通的 Harness bundle patch：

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

装完**必须重启应用**。仓库已提交构建产物 `lib/`，安装时不需要在本机构建。

## 用法

```
/inbox on D:\work\inbox     # 开始监听某个目录
/inbox status               # 正在监听什么、在跑什么、排了几个
/inbox off                  # 停止；正在跑的回合会被取消
```

`/inbox on` 不带路径时依次取配置里的 `inboxDir`、`$DSH_INBOX_DIR`、`$DSH_HOME/inbox`、
`~/.dsh/inbox`。

同一时间只监听一个目录，开关是**进程级**而非会话级：收件箱是信箱，每个任务自己说明该由哪个
会话执行。

固定当 Worker 用的部署不该需要这条命令：`autoWatch: true` 或导出 `DSH_INBOX_DIR` 之后，watcher
跟着插件一起起来，Harness 重启就是从断开处继续，上游根本感知不到进程换了一个。

## 上游 Agent 接入（Skill）

仓库自带一个跨 Agent 通用的 Skill 目录 `skills/dsh-worker/`（包含 `SKILL.md` 与零依赖 Node 22+
客户端 `scripts/dsh-inbox.mjs`），让 Antigravity、Claude Code、Codex 等上游编排器无需手拼文件
或循环轮询即可派单。

将 `skills/dsh-worker/` 复制或软链接到对应工具的 skills 目录（例如 Antigravity 的
`~/.gemini/config/skills/dsh-worker` 或项目内 `.agents/skills/dsh-worker`，Claude Code 的
`~/.claude/skills/dsh-worker`），即可使用：

```sh
node skills/dsh-worker/scripts/dsh-inbox.mjs status
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode read-only \
  --checkpoint 300 \
  --body "梳理 auth token 刷新流程并汇报关键文件路径。"
node skills/dsh-worker/scripts/dsh-inbox.mjs wait <task-id>
node skills/dsh-worker/scripts/dsh-inbox.mjs task <task-id>
```

`dsh-inbox.mjs` 按 `--dir` > `$DSH_INBOX_DIR` > `$DSH_HOME/inbox` > `~/.dsh/inbox` 解析收件箱目录。
`dispatch` 默认先做一次 `status` 探活，未监听时立即失败（退出码 `2`）；退出码 `0` 表示任务
`done`，`1` 表示 Worker 返回 `error`。

任务没有硬超时。`--checkpoint <sec>`（默认 300，`--wait-sec` 是它的别名）是 `dispatch` 与
`wait` 阻塞多久之后向 Worker 索要这个窗口内进展的时长。到期时命令打印进展并以退出码 `3`
返回，**不会**动任务本身；继续等待还是中断纠偏，由上游 Agent 自己决定。

## 文件契约

### 任务文件（上游写）

```markdown
---
task_id: "20261201-152001"
cwd: "d:/code/my-project"
session_id: ""
mode: "edit"
---

请检查 src/auth/ 下的并发刷新逻辑，定位重复刷新原因并修复，最后跑 auth 单测。
只回报：根因、改动文件、测试结果。
```

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `task_id` | 否 | 出现时必须与文件名一致。 |
| `cwd` | **是** | 绝对路径，工作发生的目录。 |
| `session_id` | 否 | 空：在该目录新开对话；有值：接着这个对话干。 |
| `mode` | 否 | `read-only`（默认）、`edit` 或 `full-access`。它既是给模型的指令，也会设置会话的沙箱模式（`read-only` / `workspace-write` / `danger-full-access`）。 |

任务没有超时字段。旧上游仍可能发来的 `timeout_sec` 会像其他未知键一样被忽略：回合跑到自己
结束，或被一条 `cancel` 请求叫停为止。"这个长回合还值不值得等"由上游 Agent 根据 `task` 查询
返回的进展决定。

写入必须原子：先写 `task-<id>.tmp.md`，写完再重命名为 `task-<id>.md`。插件忽略任何含
`.tmp.` 的文件名。

### 结果文件（本插件写）

```markdown
---
task_id: "20261201-152001"
status: "done"
session_id: "session-3f2a91c4"
cwd: "d:/code/my-project"
duration_sec: 42
---

根因：两个调用方在请求落地前就清掉了 in-flight promise，于是各自发起刷新。
改动 `src/auth/refresh.ts`。`npm test auth` 12/12 通过。
```

`status` 为 `done` 或 `error`；`error` 结果额外带 `error` 字段说明原因。`session_id` 是实际
执行任务的对话——把它写进下一个任务就能接着同一个对话干，Worker 的上下文因此保持热的。

### 查询文件（上游写）

结果文件只在任务跑完时才出现，所以一个被丢掉的派单会让上游一直等一个永远不会写出来的文件。
查询问的就是"这个插件知道什么"，答案来自插件自己的状态：不进对话、不过模型、也不排在正在跑
的任务后面。

```markdown
---
query_id: "q-20261201-160000"
kind: "task"
target: "20261201-152001"
---
```

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `query_id` | 否 | 出现时必须与文件名一致。 |
| `kind` | **是** | `status` 或 `task`。 |
| `target` | `task` 必填 | 要问的任务 id。 |
| `progress_limit` | 否 | `running` 的回答最多带几条进度采样：默认 5，上限 20。 |
| `progress_window_sec` | 否 | 只取这一回合最近这么多秒的采样；`0` 或省略表示整回合。 |

| kind | 回什么 |
| --- | --- |
| `status` | 正在监听的目录、正在跑的任务、排队的任务 id、上一条结果。 |
| `task` | 某个任务 id 处于 `unknown`、`queued`、`running`、`finished` 中的哪一态；已完成时附上结果文件的字段与正文，正在跑时附上这一回合最近的进展。 |

`unknown` 才是真正有用的那个答案：插件从没见过这个任务 id，说明派单丢了、或者结果压根没写出来。
重新派一次。查询文件的正文是自由文本，插件不读，上游可以拿它写备注。

### 回答文件（本插件写）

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
  "body": "根因：两个调用方在请求落地前就清掉了 in-flight promise ……"
}
```

正文永远是**一个 JSON 对象**，上游是解析它而不是读它。查询文件本身读不懂时——没写 `kind`、
写了不认识的值、`task` 查询没给 `target`——`ok` 为 `"false"`，`error` 说明原因。读不懂的查询
也会被回答：沉默对上游毫无信息量。

**超过 `worst_case_ms` 就当查询失败。** 这个数是插件给出答案的最差耗时：一次扫描间隔 + watcher
去抖 + 发布重试预算，默认配置下是 1150 ms。到点还没有 `answer-<id>.md`，就是查询失败了——插件
没加载，或者没在监听这个目录——再等也不会有。`/inbox status` 里的 `Query answer bound` 打印的
是同一个数。

#### 任务在跑时的进度

任务正处于这一回合里时，`task` 查询的回答会多一个 `progress` 对象。它取自本进程**已经在收**的
会话事件，只存在内存里：不落盘、不重放、也不问模型任何东西。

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
    "recent": [{ "at_sec": 210, "text": "可疑的是重试循环。" }]
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `session_id` | 正在跑这一单的对话；新对话刚建出来之前那一刻是 `null`。 |
| `elapsed_sec` | 任务开始到现在多少秒。 |
| `last_activity_sec_ago` | 距离最近一次采样（消息或工具调用）多少秒。 |
| `tool_calls`、`last_tool` | 这一回合调了几次工具，最近一次是哪个。 |
| `window_sec` | 这次回答实际用的时间窗口；`0` 表示整个回合。 |
| `omitted_entries` | 窗口里有、回答没带上的条数，所以 `recent.length + omitted_entries` 才是窗口里的总数。 |
| `recent` | 按时间正序；`at_sec` 是从任务开始算的秒数。 |

把 `last_activity_sec_ago` 和 `tool_calls` 放在一起看：间隔在涨而计数也在涨，是在闷头干活；
两个都不动，就是卡住了。只采助手文本——不采推理、不采工具入参、不采工具输出——因为要判断的
是"方向对不对"，而工具流量既最占篇幅又最不可信。

单条采样最多 300 字符，整个 `recent` 受 `maxProgressChars`（默认 2000）约束；超预算时先淘汰最早
的，所以最新的进展一定留得下，淘汰了多少写在 `omitted_entries` 里。`queued`、`finished`、
`unknown` 的回答里没有 `progress` 字段，所以在这之前写好的消费方照样能解析。

### 取消文件（上游写）

```markdown
---
cancel_id: "c-20261201-160500"
target: "20261201-152001"
reason: "计划变了"
---

不要了。
```

| 键 | 必填 | 含义 |
| --- | --- | --- |
| `cancel_id` | 否 | 存在时必须与文件名一致。 |
| `target` | **是** | 要放弃的任务 id，排队中或正在跑都行。 |
| `reason` | 否 | 为什么不要了；会以 `Reason: …` 的形式重复写进结果正文。 |

正文被忽略。和其它请求一样原子写（先写 `cancel-<id>.tmp.md` 再 rename）；回执在一次扫描内
写出，期限与查询相同。取消是**唯一会改变 Worker 行为**的请求，所以它自成一条通道而不是第三种
查询——查询"重复回答永远安全"这个承诺，只有在回答不带副作用时才成立。

### 取消回执（本插件写）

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

| `outcome` | 发生了什么 |
| --- | --- |
| `cancelled_queued` | 还没开始，也不会开始了。`result-<target>.md` 已经是 `error` / `cancelled`。 |
| `cancelling_running` | 已经让它的回合停下。摘要随后走普通结果路径，写进 `result-<target>.md`，`error` 为 `"cancelled"`。 |
| `already_finished` | 结果已经存在，原样未动——覆盖一份上游可能已经读过的结果，比什么都不做更糟。 |
| `unknown` | 该 id 既没在排队、没在跑，也没有结果。重新派单，不要等。 |

`ok` 为 `"false"` 表示**请求本身**被拒绝（frontmatter 读不懂、没写 `target`、id 不能当文件名），
原因在 `error` 里。无论接受还是拒绝，请求都会得到回执：沉默等于让上游一直等一个永远不出现的
文件。

## 路由规则

- **任务新开的会话会挂到对应工作区。** GUI 按工作区分组会话，所以为 `D:\work\api` 开的对话会成为
  该目录对应工作区里的一个会话（没有这个工作区就现建一个）。这样 Worker 是**能看、能接管**的，
  而不是一个看不见的回合。
- **指名的会话正在跑别的回合时，立即拒绝。** 两个上游往同一个会话里塞指令会互相插队，谁也
  说不清回答属于谁，所以结果是 `error` 说明会话忙。要么把 `session_id` 留空另起对话，要么等
  那一轮结束再投。
- **`cwd` 就是沙箱边界。** 对话的文件策略由它创建时的目录决定，所以任务只可能被路由到"有权
  写那个目录"的会话。这就是 `cwd` 必填、且插件绝不悄悄把任务改派到别处的原因。
- **任务串行执行**，按到达顺序，因为一个对话不能同时跑两个回合。
- **认领是原子的。** Worker 把任务重命名为 `task-<id>.md.running`，任意多个 worker、多个进程
  里恰好一个赢。查询用同样的方式认领。
- **查询不排在任务后面。** 它和收任务的是同一次扫描，所以哪怕一个回合要跑几分钟，答案照样在
  `worst_case_ms` 内到达。
- **回答是"最终一定写出来"，不是尽力而为。** 只有回答文件落盘之后才释放认领，所以写失败会被
  下一次扫描重试；崩溃留下的已认领查询会在下次启动时被回答，而不是报成"被打断"。
- **重启不会偷偷重跑。** 有 `.running` 但没结果的，会被写成 `error` 结果说明被重启打断——在
  半改完的树上重跑 edit 任务，比要求上游重新派单更糟。
- **取消不排在任务后面。** 它在同一次扫描收新任务之前就被处理，所以不会出现"取消已经读到了，
  它指名的任务却还是开跑了"。
- **任务没有硬超时。** 回合跑到自己结束，或被一条取消请求叫停为止；插件侧的计时器只能靠猜，
  猜错就会杀掉一个健康的长任务。要不要继续等，是上游 Agent 根据 `task` 查询返回的进展做的判断。
  自带客户端把这件事变成零 token 的动作：检查点（`--checkpoint`，默认 300 秒）到期时打印进展
  并以退出码 `3` 返回，任务本身原样不动。
- **被取消的回合也是正常结果。** 停一个正在跑的任务会中止它的回合，所以结果是
  `status: "error"` + `error: "cancelled"`，附上该回合已经产出的摘要；它已经改动过的文件保持
  原样，不会回滚。请求里的 `reason` 会以 `Reason:` 一行重复写在正文里——还没开跑就被取消的任务
  同样如此。

## 配置

```yaml
- insert:
    - id: task-inbox
      name: 'dsh-task-inbox'
      config:
        inboxDir: ''            # 绝对路径；空 = 没指定目录
        autoWatch: false        # true = 加载时直接监听默认收件箱
        archiveAfterHours: 0    # > 0 = 过期的成品文件移进 archive/YYYY-MM/
        maxResultChars: 20000   # 结果文件里保留的模型输出上限
        maxProgressChars: 2000  # task 查询用于实时进度的字符预算
        sweepIntervalMs: 1000   # 兜底扫描间隔；fs.watch 是快路径
```

`inboxDir` 非空就在加载时开始监听；留空时改由 `autoWatch: true` 或导出的 `DSH_INBOX_DIR` 触发，
且用的就是 `dsh-inbox.mjs` 解析出的那个目录——一个变量，协议两端。所有字段都能在运行时改，
不需要重挂插件；只有 `autoWatch` 是加载时读一次：运行中把它改开并不会启动 watcher，启停归
`/inbox on` 与 `/inbox off` 管。

## 归档

只有收件箱的两端能判断一个成品文件"用完了"，所以两边各给一个手段，互不依赖：

- **消费方归档自己读过的。** `dsh-inbox.mjs` 支持 `--archive`（或 `DSH_INBOX_ARCHIVE=1`），打印完
  结果/回答/回执后把它 rename 进 `<inboxDir>/archive/`。更推荐这一条：只有读的人知道文件被完整
  消费了，不存在"刚写完就被收走"的窗口。
- **插件按年龄归档。** `archiveAfterHours: 24` 会把超过 24 小时的 `result-*.md`、`answer-*.md`、
  `cancel-ack-*.md` 移进 `<inboxDir>/archive/YYYY-MM/`，最多每十分钟扫一次，加载时先扫一次。
  `task-*`、`query-*`、`cancel-*`、`.running` 认领文件和 `.tmp` 写入一律不动——没被读过的请求是
  还没做完的活。

两种目录布局并存：客户端平铺、按年龄的清理按月分桶，而这两处都没人再去读，觉得别扭就只用一种。
归档有一个可见后果：结果被归档之后，针对它的 `task` 查询会答 `unknown`——查询读的是结果文件，
文件已经搬走了。

## 已知限制

- **`full-access` 的边界是整台机器，不是工作目录。** 该模式把会话沙箱设为 `danger-full-access`，
  worker 可以写到 Harness 进程能写的任何位置。它只用于用户明确批准了这种范围的派单；
  `read-only` 与 `edit` 分别仍然只能读、只能写会话的 `cwd`。
- **任务 id 必须每次派单唯一。** 上一批结果被归档后，同 id 的新任务会被忽略，直到 Harness
  进程重启。查询 id 同理：复用一个已有答案的 id 不会再被回答，读到的是上一份答案。
- **取消 id 必须每次请求唯一。** 回执已存在的请求不会被再次执行，复用 id 读到的是上一份回执。
- **只有监听时才会回答查询。** `/inbox off` 之后没有状态可答，此时写下的查询要等下一次
  `/inbox on`——已经超过 `worst_case_ms` 了，那个上限就是用来告诉你这一点的。
- **进度只存在内存里，而且只属于正在跑的那一回合。** 回合开始前和结束后 `task` 查询都看不到它；
  重启之后采样从空开始，因为喂它的那些事件属于一个已经不在的进程。
- **新建或唤醒冷会话需要 sessionController。** 它随 web / desktop bundle 安装。没有它的组成仍
  然能给"已经在跑"的会话派活；新建或恢复会返回 `error` 结果。
- **暂时没有 UI 表面。** `/inbox status` 就是状态条，没有客户端半边，也没有设置页。

## 开发

```sh
pnpm install
pnpm run typecheck
pnpm test          # node --test，不要引入 tsx；不要用 enum 与参数属性
pnpm run build     # 产出 lib/，该目录随仓库提交
```

`lib/` 是提交进仓库的产物：重新构建是改动的一部分，不是发布步骤。
