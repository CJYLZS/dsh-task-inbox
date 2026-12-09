# dsh-task-inbox

[English](README.md) | 中文

## 摘要

把 DeepSeek Harness 变成一个**文件驱动的自主 Worker**，供其他 AI Agent（Antigravity、Claude Code、Codex）或脚本编排调用。

上游编排器只需往收件箱目录写入任务文件并零 token 挂起等待。大范围检索、多文件编辑、反复跑测修复全部在 Harness 对话内完成，最终只回传一份精简摘要——**无论 Worker 干了多少活，主 Agent 的上下文和额度都不会膨胀**；同时每个任务都落在 DSH 对应工作区的真实会话里，你随时可以在界面里围观进度、打断或亲自接管。

<a id="核心特性"></a>
## 核心特性

- **保护主控上下文与额度。** 执行与编排通过文件解耦，等待过程 0 token；重度工具流量留在 Harness 会话中，只把结论和变更摘要带回主对话。
- **可视化、可随时接管。** 新建会话自动归入任务目录对应的工作区，不再是看不见的黑盒后台；你可以实时查看 Worker 的思考与工具调用，随时切入接管。
- **开箱即用的跨 Agent Skill。** 仓库内置 `skills/dsh-worker/`（含 `SKILL.md` 与零依赖 Node 22+ 客户端 `dsh-inbox.mjs`），复制或软链即可让 Antigravity、Claude Code、Codex 直接派单。
- **完备的异步控制面。** 支持**跨会话并发 + 单会话排队**、只读实时进度采样、无硬超时的检查点巡检、**权限审批与模型提问转发**（沙箱弹窗或 `ask_user_question` 自动转给上游 Agent 决策，无需人守在 DSH 窗口前），以及带原因取消。

## 目录

- [核心特性](#核心特性)
- [安装](#安装)
- [快速开始](#快速开始)
- [上游 Agent 接入（Skill）](#上游-agent-接入skill)
- [兼容性](#兼容性)
- [工作原理与调度规则](#工作原理与调度规则)
- [文件契约](#文件契约)
- [配置与归档](#配置与归档)
- [已知限制](#已知限制)
- [开发说明](#开发说明)

-----

<a id="安装"></a>
## 安装

### Desktop（推荐）

直接打开 DeepSeek Harness Desktop 的插件管理界面，粘贴本仓库的 GitHub 链接即可安装：

```text
https://github.com/CJYLZS/dsh-task-inbox
```

安装完成后**重启应用**生效。仓库已随源码提交构建产物 `lib/`，安装过程无需本机构建。

### Web / CLI（备选）

如果你使用独立 CLI / Web profile，也可以通过命令安装或更新：

```sh
dsh plugin --profile web add github:CJYLZS/dsh-task-inbox
```

更新到默认分支最新提交或移除：

```sh
dsh plugin --profile web update dsh-task-inbox
dsh plugin --profile web remove dsh-task-inbox
```

安装或更新后重启 Harness 即可生效。

-----

<a id="快速开始"></a>
## 快速开始

只需三步即可跑通第一单：

### 1. 开启收件箱监听

`autoWatch` 默认为 `true`，Harness 每次启动都会自动监听默认收件箱，重启后无需命令即可无缝衔接。需要调整时使用斜杠命令：

```text
/inbox on                   # 监听默认目录（按配置 / 环境变量解析）
/inbox on D:\work\inbox     # 或显式指定一个绝对目录
/inbox status               # 查看当前监听目录、运行中/排队中的任务
/inbox off                  # 停止监听（正在执行的任务会被中止）
```

> 设置 `autoWatch: false`（或配置 `inboxDir` / 导出环境变量 `DSH_INBOX_DIR`）可改变起点；若设为 `false` 且两处都未指定，则保持惰性，直到执行 `/inbox on`。

### 2. 为上游 Agent 安装自带 Skill

将本仓库中的 `skills/dsh-worker/` 复制或软链接到上游工具的 skills 目录：

- **Antigravity**：`~/.gemini/config/skills/dsh-worker`（或项目内 `.agents/skills/dsh-worker`）
- **Claude Code**：`~/.claude/skills/dsh-worker`
- **Codex / 其他支持 Skill 的工具**：对应的 skills 目录

### 3. 探活并派发第一单

```sh
# 1) 确认 Worker 正在监听
node skills/dsh-worker/scripts/dsh-inbox.mjs status

# 2) 派发一个只读调研任务
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/your-repo" \
  --mode read-only \
  --checkpoint 300 \
  --body "梳理 auth token 刷新流程，列出关键文件路径与潜在并发风险。"
```

任务派发后，DSH 会在对应工作区自动开启会话执行，完成后将精简摘要和 `session_id` 输出给上游。后续传入 `--session <session_id>` 即可在同一热上下文中继续迭代。

-----

<a id="上游-agent-接入skill"></a>
## 上游 Agent 接入（Skill）

`skills/dsh-worker/scripts/dsh-inbox.mjs` 是零依赖的 Node 22+ 客户端，封装了原子写、活性探针、检查点巡检、权限审批和取消等全部操作：

```sh
# 查收件箱状态（监听目录、运行中与排队中任务、查询响应上限）
node skills/dsh-worker/scripts/dsh-inbox.mjs status

# 派单（支持 --body / --body-file / stdin，--mode read-only|edit|full-access）
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode edit \
  --checkpoint 300 \
  --body-file task.txt

# 挂起等待已有任务（用于 --no-wait 或检查点返回后继续等待）
node skills/dsh-worker/scripts/dsh-inbox.mjs wait <task-id> --checkpoint 300

# 只读查询某任务的当前状态与实时进度
node skills/dsh-worker/scripts/dsh-inbox.mjs task <task-id> [--limit 5] [--window-sec 0]

# 响应 Worker 转发上来的权限审批请求（--wait 表示答复后立刻继续等结果）
node skills/dsh-worker/scripts/dsh-inbox.mjs approve <approval-id> --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs reject <approval-id> --wait --reason "超出任务范围"

# 回答 Worker 转发上来的模型提问 / 计划评审（--wait 表示答复后立刻继续等结果）
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --select "仅工具包" --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --answers-file answers.json --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --cancel --reason "计划已变更"

# 取消排队中或正在运行的任务
node skills/dsh-worker/scripts/dsh-inbox.mjs cancel <task-id> --reason "需求变更"
```

目录解析顺序与插件保持一致：`--dir` > `$DSH_INBOX_DIR` > `$DSH_HOME/inbox` > `~/.dsh/inbox`。

### 退出码速查

| 退出码 | `dispatch` / `wait` / `* --wait` | `approve` / `reject` / `answer`（无 `--wait`） | `cancel` |
| --- | --- | --- | --- |
| `0` | 任务完成（`done`） | 已接受 | 取消已确认 |
| `1` | 任务失败（`error`，如 `session-busy`） | 被拒绝或已过期 | 取消请求被拒绝 |
| `2` | Worker 未监听或参数错误 | Worker 未监听或参数错误 | Worker 未监听或参数错误 |
| `3` | **检查点到期**（仍在运行，已打印 `progress`） | 等待回执超时 | 等待回执超时 |
| `4` | **需要权限审批**（已打印详情与 `progress`） | — | — |
| `5` | **需要回答问题**（`ask_user_question` / 计划评审，已打印题目与 `progress`） | — | — |

-----

<a id="兼容性"></a>
## 兼容性

- **DeepSeek Harness**：`>= 0.2.2-rc.1`（按 `0.2.2-rc.5` 开发与实测）。
- **Node.js**：`>= 22.19`（同时也是自带客户端 `dsh-inbox.mjs` 的运行要求）。
- **插件共存**：本插件仅注册 `/inbox` 命令和一个目录监听器，不接管任何官方服务行，也不向模型注入新工具，可与 `dsh-remote-development` 等其他插件同时安装使用。

-----

<a id="工作原理与调度规则"></a>
## 工作原理与调度规则

```text
上游 Agent                              inbox/                         本插件
   |                                      |                              |
   |-- 1. 写 task-<id>.tmp.md             |                              |
   |-- 2. rename -> task-<id>.md -------> | -- 3. 原子认领 (.running) --> |
   |                                      |                              |-- 4. 执行回合
   | [可选] query/cancel/approval/question | <======== 即时交互 =========> |
   |-- 5. 挂起等待（0 token）             | <-- 6. result-<id>.md -------|
   |<-- 7. 读取精简摘要                   |                              |
```

- **跨会话并发，同会话排队。** 调度按会话分道（lane）：不传 `session_id` 的任务各自独占一条新会话通道并立即并发执行；指名同一 `session_id` 的多个任务严格按 FIFO 依次排队执行。
- **外部占用立即拒绝。** 若指名的 `session_id` 正在被收件箱之外（例如用户在 GUI 里手动对话）的回合占用，插件会立刻返回 `error`（`session-busy`），绝不往别人的对话里插队。
- **工作区自动挂载。** 新建会话会挂载到任务 `cwd` 对应的工作区（不存在则自动创建），确保会话在 GUI 中可见、可接管。
- **`mode` 同时约束提示词与沙箱。** `read-only` → `read-only`（只读）、`edit` → `workspace-write`（仅限 `cwd` 内写）、`full-access` → `danger-full-access`（整机无目录边界，仅在用户明确授权时使用）。
- **无硬超时，以检查点代替盲杀。** 插件不设任何按时间强制中断的定时器。客户端 `--checkpoint`（默认 300 秒）到期时只做一次 `task` 查询、打印进度并以退出码 `3` 返回，由上游 Agent 决定继续 `wait` 还是 `cancel`。
- **审批与提问转发。** 插件仅拦截**本插件任务会话**的 `approval/request`（写出 `approval-<id>.md`）与 `user-questions/request`（写出 `question-<id>.md`，覆盖 `ask_user_question`、计划评审与审批式意图），其他 GUI 会话不受影响。带前台时限的提问在等待上游决策期间会自动通过 `userQuestions.attachWait` 暂停倒计时。
- **扫描优先级与可靠性。** 单次扫描严格按 `cancel → approval decision → question answer → query → task` 顺序处理，查询与取消不排在耗时任务后面；认领靠跨进程原子 `rename`，结果/回答/回执全部先写 `.tmp` 再原子重命名；进程重启后残留的 `.running` 任务会结算为 `error` 而不会在半改完的工作树上偷偷重跑。

-----

<a id="文件契约"></a>
## 文件契约

所有上游写入都应遵循原子发布原则：先写 `<prefix>-<id>.tmp.md`，再重命名为 `<prefix>-<id>.md`（插件忽略任何包含 `.tmp.` 的文件名）。

ID 必须以字母或数字开头，不得包含路径分隔符或空白，不得以 `.tmp` / `.running` 结尾；此外 `cancel_id` 不能以 `ack-` 开头，`approval_id` 保留 `decision-` / `ack-` 前缀，`question_id` 保留 `answer-` / `ack-` 前缀。

### 1. 任务通道：`task-<id>.md` → `result-<id>.md`

**任务文件（上游写）：**

```markdown
---
task_id: "20261201-152001"
cwd: "d:/code/my-project"
session_id: ""
mode: "edit"
---

请定位 src/auth/ 下的并发刷新问题并修复，最后运行 auth 单测。
只汇报：根因、改动文件、测试结果。
```

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `task_id` | 否 | 出现时必须与文件名一致。 |
| `cwd` | **是** | 绝对路径，既是工作目录，也是 `read-only`/`edit` 的沙箱边界。 |
| `session_id` | 否 | 留空则新开会话；填写已有 id 则在热上下文中继续。 |
| `mode` | 否 | `read-only`（默认）、`edit` 或 `full-access`。 |

**结果文件（插件写）：**

```markdown
---
task_id: "20261201-152001"
status: "done"
session_id: "session-3f2a91c4"
cwd: "d:/code/my-project"
duration_sec: 42
---

根因：两个调用方在请求落地前就清掉了 in-flight promise。
改动 `src/auth/refresh.ts`。`npm test auth` 12/12 通过。
```

`status` 为 `done` 或 `error`；`error` 时附带 `error` 字段说明原因。

### 2. 查询通道：`query-<id>.md` → `answer-<id>.md`

查询由插件直接用内存状态回答，不进对话、不消耗模型 token，且在 `worst_case_ms`（默认约 `1150 ms`）内响应。

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `query_id` | 否 | 出现时必须与文件名一致。 |
| `kind` | **是** | `status`（整体状态）或 `task`（查询指定任务）。 |
| `target` | `task` 必填 | 要查询的任务 id。 |
| `progress_limit` | 否 | `running` 时最多带几条进度采样（默认 5，上限 20）。 |
| `progress_window_sec` | 否 | 仅取最近多少秒内的采样（`0` 或省略表示整回合）。 |

回答正文恒为一个 JSON 对象：
- `kind: "status"` 返回监听目录、最早仍在跑的 `running`（多任务并发时额外带 `running_ids`）、各队列汇总的 `queued` 及 `last`。
- `kind: "task"` 返回 `state`（`unknown` / `queued` / `running` / `finished`）。
  - `finished` 时附带结果字段与正文。
  - `running` 时附带 `progress`：`session_id`、`elapsed_sec`、`last_activity_sec_ago`、`phase`（`waiting_api` / `reasoning` / `responding` / `tool_args_streaming` / `tool_running` / `retrying_api`）、`last_stream_chunk_sec_ago`（尚未收到流式分片时为 `null`）、`tool_calls`、`last_tool`、`recent_tools`（最近 5 次工具调用，每次附 ≤40 字符的 `hint`——文件基名或命令前几个词，绝不含参数）、`turn_reasoning_tokens` / `turn_output_tokens`（提供方给出计数时取精确值，否则按流式字符估算）、`window_sec`、`omitted_entries`、`recent`（仅采助手文本，每条最多 300 字符，不采推理或工具输出）；若任务正阻塞在权限审批上，还会包含 `pending_approval: { approval_id, tool_name, reason }`；若阻塞在模型提问上，则包含 `pending_question: { question_id, question_count, first_question, intent }`。

读不懂的查询也会写回答（`ok: "false"` + `error`）；超过 `worst_case_ms` 未见回答文件说明插件未加载或未监听该目录。

### 3. 权限审批通道：`approval-<id>.md` → `approval-decision-<id>.md` → `approval-ack-<id>.md`

当 `forwardApprovals: true`（默认）且任务触发权限检查时：

1. **插件写出 `approval-<id>.md`**（`<id>` 形如 `<task_id>-<6位hex>`）：frontmatter 含 `approval_id`、`task_id`、`session_id`、`tool_name`（及可选 `call_id`、`reason`）；正文 JSON 含 `display_reason`、`tool_arguments`（最多 2000 字符）和当前回合 `progress` 快照。
2. **上游写出 `approval-decision-<id>.md`**：frontmatter 必填 `decision: "allow" | "reject"`，可选 `approval_id`、`task_id`、`reason`。
3. **插件写出 `approval-ack-<id>.md`**：回执 `ok` 与 `outcome`（`allowed` / `rejected` / `expired` / `unknown`）。`allow` 是一次性放行（`allowed-once`），`reject` 后任务回合继续运行并自行调整方案。

### 4. 取消通道：`cancel-<id>.md` → `cancel-ack-<id>.md`

取消请求包含必填 `target` 与可选 `cancel_id`、`reason`。插件会在同一次扫描内写出回执，返回 `outcome`：
- `cancelled_queued`：已从排队队列移除，并立即写出 `error` / `cancelled` 结果。
- `cancelling_running`：已中止当前回合，结果随后按普通路径落盘（`error: "cancelled"`）。
- `already_finished`：结果已存在，原样保留不覆盖。
- `unknown`：未找到该任务。

若请求带了 `reason`，取消结果正文会追加一行 `Reason: <reason>`。

`cancelling_running` 且该回合**工具调用数为 0** 时，结果正文还会追加一段说明：该会话中留下了一个未完成的取消回合（提示词仍在会话历史里），复用前建议新开会话或传入 `--compact`（任务字段 `compact: true`）。若已有工具调用，正文则提示上游先检查工作树。

### 5. 模型提问通道：`question-<id>.md` → `question-answer-<id>.md` → `question-ack-<id>.md`

当 `forwardQuestions: true`（默认）且任务触发 `user-questions/request` 时：

1. **插件写出 `question-<id>.md`**（`<id>` 形如 `<task_id>-<6位hex>`）：frontmatter 含 `question_id`、`task_id`、`session_id`、`question_count`（及可选 `intent`、`call_id`、`timed: "true"`）；正文 JSON 含完整 `questions` 数组与 `progress` 快照。
2. **上游写出 `question-answer-<id>.md`**：frontmatter 必填 `action: "answer" | "cancel"`（可选 `question_id`、`task_id`、`reason`）。`answer` 时正文为 `{ "answers": [{ "id", "selected": [...], "custom"?: "..." }] }`，每个问题 ID 必须恰好回答一次。
3. **插件写出 `question-ack-<id>.md`**：回执 `ok` 与 `outcome`（`answered` / `cancelled` / `expired` / `unknown`）。回答先经校验再交给宿主——非法批次返回 `ok: "false"` 并**保留未决 `question-<id>.md`**，允许上游修正后以同一 ID 重答；`cancel` 以 `ASK_CANCELLED` 撤销提问。

-----

<a id="配置与归档"></a>
## 配置与归档

所有配置项均可在 DSH 插件设置页或 `cordis.patch.yml` 中配置（均为可选）：

| 字段 | 默认值 | 运行时生效时机 | 含义 |
| --- | --- | --- | --- |
| `inboxDir` | `""` | 加载时或下一次 `/inbox on` | 指定监听的绝对目录；为空时回退至默认目录解析逻辑。 |
| `autoWatch` | `true` | 仅加载时 | 插件加载即自动监听默认收件箱；设为 `false` 且未指定目录时保持惰性，等待 `/inbox on`。 |
| `archiveAfterHours` | `0` | 即时生效 | `> 0` 时按年龄将过期成品文件移入 `archive/YYYY-MM/`；`0` 关闭。 |
| `forwardApprovals` | `true` | 即时生效 | 拦截本插件任务会话的权限审批并转发给上游；`false` 则交回宿主 GUI。 |
| `forwardQuestions` | `true` | 即时生效 | 拦截本插件任务会话的 `ask_user_question` / 计划评审 / 审批式意图并转发给上游；`false` 则交回宿主 GUI。 |
| `maxResultChars` | `20000` | 即时生效 | 结果文件保留的模型输出字符上限，超出后截断。 |
| `maxProgressChars` | `2000` | 即时生效 | `task` 查询进度采样 `recent` 的总字符预算，超限淘汰最早条目。 |
| `sweepIntervalMs` | `1000` | 启动 watcher 时 | 兜底目录扫描间隔（毫秒，最小 `50`）；`fs.watch` 为快路径。 |

### 归档

提供两种互不依赖的清理方式：
- **消费方归档（推荐）**：`dsh-inbox.mjs` 支持 `--archive`（或 `DSH_INBOX_ARCHIVE=1`），读完结果/回答/回执后立刻移入 `<inboxDir>/archive/`。
- **插件按年龄归档**：开启 `archiveAfterHours` 后，插件会定期将过期的成品文件（`result-*`、`answer-*`、`cancel-ack-*`、`approval-ack-*`、`question-ack-*`）移入 `archive/YYYY-MM/`。待处理的请求（`task-*`、`query-*`、`cancel-*`、`approval-*`、`approval-decision-*`、`question-*`、`question-answer-*`）、`.running` 认领与 `.tmp` 文件永不被归档。

> 注意：结果文件被归档后，针对该任务 id 的 `task` 查询会返回 `unknown`。

-----

<a id="已知限制"></a>
## 已知限制

- **`full-access` 没有目录边界。** 该模式将沙箱设为 `danger-full-access`，仅在用户明确允许整机写权限时使用。
- **请求 ID 必须全局唯一。** 复用已有结果/回答/回执的 `task_id`、`query_id`、`cancel_id`、`approval_id` 或 `question_id` 不会重新触发执行。
- **审批与提问语义边界。** 审批的 `allow` 仅对单次调用生效（`reject` 允许回合继续调整）。两条通道在内存中均只保留最近 200 个已结 ID 用于区分 `expired` 与 `unknown`，停止监听或重启时会撤下所有未决请求文件；带时限提问的倒计时暂停依赖宿主挂载 `userQuestions.attachWait`。
- **进度仅存在于内存。** 仅在任务 `running` 期间可见；进程重启后历史进度清零。
- **未监听时不响应请求。** `/inbox off` 期间写入的各类控制请求不会被处理，直到重新 `/inbox on`。
- **新建/恢复会话依赖 `sessionController`。** 随 Web / Desktop bundle 提供；缺少该服务的精简组成下，新建或恢复冷会话会返回 `error`。
- **暂无独立状态面板 UI。** 参数可通过 DSH 插件设置页配置，运行状态通过 `/inbox status` 或上游 `status` 命令查看。

-----

<a id="开发说明"></a>
## 开发说明

```sh
pnpm install
pnpm run typecheck
pnpm test          # 使用 Node 24 原生类型剥离（node --test），请勿引入 tsx 或 enum/参数属性
pnpm run build     # 产物输出到 lib/，需随仓库一起提交
```

-----

*本项目遵循 MIT 许可证开源，授权 [DSH Plugin (https://dsh-plugin.org/)](https://dsh-plugin.org/) 收录与展示本仓库。*
