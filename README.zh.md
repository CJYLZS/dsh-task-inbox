# dsh-task-inbox

[English](README.md) | 中文

## 摘要

把 DeepSeek Harness 变成一个**本地 HTTP + SSE 驱动的自主 Worker**，供其他 AI Agent（Antigravity、Claude Code、Codex）或脚本编排调用。

上游编排器通过本机回环 HTTP 提交任务，并在 SSE 事件流上以 0 token 成本挂起等待。大范围代码检索、多文件编辑、反复跑测修复全部在 Harness 对话内完成，最终只回传一份精简摘要——**主 Agent 的上下文和额度不会因 Worker 的重度操作而膨胀**；同时每个任务都运行在 DSH 对应工作区的真实会话里，随时可在界面里围观、介入或接管。

<a id="核心特性"></a>
## 核心特性

- **保护主控上下文与额度。** 执行留在 Harness 会话中，上游通过 SSE 零 token 等待，只收回精简结论。
- **零依赖本地 HTTP + SSE。** 服务端基于 Node 内置 `node:http`，客户端基于 Node 22+ 原生 `fetch`。默认绑定 `127.0.0.1` 随机端口（`port: 0`），并将地址与随机 Bearer Token 原子写入固定发现文件 `server.json`。
- **可视化、可随时接管。** 新建会话自动挂载到任务 `cwd` 对应的工作区，在 DSH GUI 中完全可见、随时可接管。
- **开箱即用的跨 Agent Skill。** 内置 `skills/dsh-worker/`（`SKILL.md` + 零依赖客户端 `dsh-inbox.mjs`），复制或软链即可接入 Antigravity、Claude Code、Codex。
- **完备的异步控制面。** 支持跨会话并发 + 单会话 FIFO 排队、只读状态/会话/进度查询（`status` / `sessions` / `session` / `task`）、无硬超时检查点巡检、**权限审批与模型提问转发**，以及带原因取消。

## 目录

- [核心特性](#核心特性)
- [安装](#安装)
- [快速开始](#快速开始)
- [上游 Agent 接入（Skill）](#上游-agent-接入skill)
- [兼容性](#兼容性)
- [架构与调度规则](#架构与调度规则)
- [HTTP + SSE 协议](#http--sse-协议)
- [配置](#配置)
- [已知限制](#已知限制)
- [开发说明](#开发说明)

-----

<a id="安装"></a>
## 安装

### Desktop（推荐）

打开 DeepSeek Harness Desktop 的插件管理界面，粘贴本仓库的 GitHub 链接安装：

```text
https://github.com/CJYLZS/dsh-task-inbox
```

安装完成后**重启应用**生效。构建产物 `lib/` 已随仓库提交，无需本机构建。

### Web / CLI（备选）

```sh
dsh plugin --profile web add github:CJYLZS/dsh-task-inbox
```

更新或移除：

```sh
dsh plugin --profile web update dsh-task-inbox
dsh plugin --profile web remove dsh-task-inbox
```

安装或更新后重启 Harness 生效。

-----

<a id="快速开始"></a>
## 快速开始

### 1. 启动本地 Worker 服务

`autoStart` 默认为 `true`，Harness 启动即自动监听 `127.0.0.1:0` 并写出发现文件（默认 `~/.dsh/inbox/server.json`），重启无缝衔接。运行时可通过 `/inbox` 控制：

```text
/inbox status          # 查看监听地址、发现文件路径、运行中与排队中任务
/inbox on              # 按配置端口启动（默认 0 = 随机端口）
/inbox on 18765        # 或显式指定一个本机回环端口
/inbox off             # 停止服务（中止运行中任务并清理发现文件）
```

> 若某个 Harness 实例不需要对外服务，将 `autoStart` 设为 `false` 即可保持惰性，直到执行 `/inbox on`。

### 2. 为上游 Agent 安装自带 Skill

将 `skills/dsh-worker/` 复制或软链到上游工具的 skills 目录：

- **Antigravity**：`~/.gemini/config/skills/dsh-worker`（或项目内 `.agents/skills/dsh-worker`）
- **Claude Code**：`~/.claude/skills/dsh-worker`
- **Codex / 其他支持 Skill 的工具**：对应的 skills 目录

### 3. 探活并派发第一单

```sh
# 1) 确认 Worker 服务可达
node skills/dsh-worker/scripts/dsh-inbox.mjs status

# 2) 派发一个只读调研任务
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/your-repo" \
  --mode read-only \
  --checkpoint 300 \
  --body "梳理 auth token 刷新流程，列出关键文件路径与潜在并发风险。"
```

DSH 会在对应工作区开启会话执行，完成后返回精简摘要与 `session_id`。后续传 `--session <session_id>` 可复用热上下文（上下文偏高时可加 `--compact` 先压缩）。

-----

<a id="上游-agent-接入skill"></a>
## 上游 Agent 接入（Skill）

`skills/dsh-worker/scripts/dsh-inbox.mjs` 是基于 Node 22+ 原生 `fetch` + SSE 的零依赖客户端：

```sh
# 查看 Worker 状态、运行中与排队中任务
node skills/dsh-worker/scripts/dsh-inbox.mjs status

# 列出已配置的 SSH 机器、自动发现的 WSL 发行版与锚点（需配合 dsh-remote-development）
node skills/dsh-worker/scripts/dsh-inbox.mjs remotes

# 列出活跃/已知会话，或探测单个会话的实时状态与上下文占用
node skills/dsh-worker/scripts/dsh-inbox.mjs sessions
node skills/dsh-worker/scripts/dsh-inbox.mjs session <session-id>

# 派单（--cwd 或 --remote <machine>:<remotePath> 二选一；--mode read-only|edit|full-access）
node skills/dsh-worker/scripts/dsh-inbox.mjs dispatch \
  --cwd "/abs/path/to/repo" \
  --mode edit \
  --checkpoint 300 \
  --body-file task.txt

# 不经 LLM 直通执行验收命令（通过 stdin 或 --command-file 传参；支持 --cwd / --remote 与 --max-chars）
node skills/dsh-worker/scripts/dsh-inbox.mjs exec --remote "build-box:/srv/app" <<'EOF'
git status -s
git diff --stat
EOF

# 不经 LLM 直通读写/精确编辑文件（走 ctx.fs，本地或远端 SFTP，零 shell 转义）
node skills/dsh-worker/scripts/dsh-inbox.mjs read --remote "build-box:/srv/app" config.yaml --start 1 --end 100
node skills/dsh-worker/scripts/dsh-inbox.mjs edit --remote "build-box:/srv/app" config.yaml --file edits.json
node skills/dsh-worker/scripts/dsh-inbox.mjs write --remote "build-box:/srv/app" new.sh --create-only --file new.sh

# 通过 SSE 挂起等待已有任务（用于 --no-wait 或检查点返回后继续等待）
node skills/dsh-worker/scripts/dsh-inbox.mjs wait <task-id> --checkpoint 300

# 只读查询单个任务的状态与实时进度
node skills/dsh-worker/scripts/dsh-inbox.mjs task <task-id> [--limit 5] [--window-sec 0]

# 响应权限审批（--wait 表示答复后立刻续接该任务的 SSE 流）
node skills/dsh-worker/scripts/dsh-inbox.mjs approve <approval-id> --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs reject <approval-id> --wait --reason "超出任务范围"

# 回答模型提问 / 计划评审（--wait 表示答复后立刻续接该任务的 SSE 流）
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --select "仅工具包" --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --answers-file answers.json --wait
node skills/dsh-worker/scripts/dsh-inbox.mjs answer <question-id> --cancel --reason "计划已变更"

# 取消排队中或运行中的任务
node skills/dsh-worker/scripts/dsh-inbox.mjs cancel <task-id> --reason "需求变更"
```

发现文件解析顺序与插件完全一致：`--endpoint` > `$DSH_INBOX_ENDPOINT` > `--dir/server.json` > `$DSH_INBOX_DIR/server.json` > `$DSH_HOME/inbox/server.json` > `~/.dsh/inbox/server.json`。

### 退出码速查

| 退出码 | `dispatch` / `wait` / `* --wait` | `approve` / `reject` / `answer`（无 `--wait`） | `cancel` |
| --- | --- | --- | --- |
| `0` | 任务完成（`done`） | 已接受 | 取消已确认 |
| `1` | 任务失败（`error`，如 `session-busy`） | 被拒绝 / 参数非法 / 不存在 | 取消被拒绝 |
| `2` | Worker 不可达或参数错误 | Worker 不可达或参数错误 | Worker 不可达或参数错误 |
| `3` | **检查点到期**（仍在运行，已打印 `progress`） | — | — |
| `4` | **需要权限审批**（已打印详情与 `progress`） | — | — |
| `5` | **需要回答问题**（`ask_user_question` / 计划评审，已打印题目与 `progress`） | — | — |

-----

<a id="兼容性"></a>
## 兼容性

- **DeepSeek Harness**：`>= 0.2.2-rc.1`（按 `0.2.2-rc.5` 开发与实测）。
- **Node.js**：`>= 22.19`（自带客户端 `dsh-inbox.mjs` 依赖原生 `fetch`）。
- **插件共存**：仅注册 `/inbox` 命令与一个本机回环 HTTP 服务，不接管任何官方服务行，也不向模型注入工具。

-----

<a id="架构与调度规则"></a>
## 架构与调度规则

```text
上游 Agent (dsh-inbox.mjs)             127.0.0.1:<port> (本插件)
   |                                           |
   |-- 0. 读 server.json (url + token)         |
   |-- 1. POST /v1/tasks --------------------> |-- 2. 入队 / 在 DSH 会话中执行回合
   |-- 3. GET  /v1/tasks/:id/events (SSE) ---> |
   |<===== snapshot / progress / ping =========|
   |<===== approval_required / question_req ===| (可选实时控制交互)
   |-- 4. POST /v1/approvals/:id | questions ->|
   |<===== finished (done | error + 摘要) =====|
```

- **跨会话并发，同会话 FIFO 排队。** 不传 `sessionId` 的任务各自独占临时通道并发执行；指名同一 `sessionId` 的任务按 FIFO 依次执行。
- **外部占用立即拒绝。** 若目标 `sessionId` 正在被插件之外（如 GUI 手动对话）占用，立即结算为 `error`（`session-busy`），绝不插队。
- **工作区自动挂载。** 新建会话挂载到任务 `cwd` 对应的工作区（不存在则创建），在 DSH GUI 中完全可见、可接管。
- **`mode` 同时约束提示词与沙箱。** `read-only` → `read-only`、`edit` → `workspace-write`（仅限 `cwd` 内写）、`full-access` → `danger-full-access`（无目录边界，仅在用户明确授权时使用）。
- **无硬超时，以检查点代替盲杀。** 插件不设按时间中断任务的定时器；客户端 `--checkpoint`（默认 300 秒）到期只查询进度并以退出码 `3` 返回，由上游决定继续 `wait` 还是 `cancel`。
- **纯内存状态。** 已完成任务结果保存在内存 LRU 缓存中（`maxFinishedTasks`，默认 200），不往磁盘写任务/结果文件；完整对话历史由 DSH 自身持久化。
- **审批与提问转发。** 仅拦截本插件派发会话的 `approval/request` 与 `user-questions/request`，其他 GUI 会话不受影响；带前台时限的提问通过 `userQuestions.attachWait` 暂停倒计时。

-----

<a id="http--sse-协议"></a>
## HTTP + SSE 协议

### 服务发现与安全

启动后原子写出 `server.json`（POSIX 上权限 `0600`）：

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

安全约束：
- 仅监听 `127.0.0.1`，不暴露局域网/公网。
- 校验 `Host` 头仅允许 `127.0.0.1` 或 `localhost`（可带端口），否则 `403`（防 DNS rebinding）。
- 所有 `/v1/*` 路由必须携带 `Authorization: Bearer <token>`（`timingSafeEqual` 常量时间比对），否则 `401`。
- JSON 请求体上限 2 MiB，超限返回 `413`。
- `stop()` 仅在发现文件中的 `pid` 和 `token` 与自身一致时才删除，避免误删新进程刚写出的文件。

### 接口列表

| 方法与路径 | 用途 |
| --- | --- |
| `GET /v1/status` | 服务活性、监听地址、`running`、`runningIds`、`queuedIds`、`last` 与统计计数。 |
| `GET /v1/remotes` | 列出 `dsh-remote-development` 已配置的远程机器与锚点（未安装时 `available: false`）。 |
| `POST /v1/tasks` | 提交任务（`202`）。Body：`{ cwd \| remote: { machine, path }, body, taskId?, sessionId?, mode?, compact? }`。 |
| `POST /v1/exec` | 不经 LLM 直通 `ctx.shell` 执行命令（默认 `read-only`）。Body：`{ cwd \| remote, command, mode?, timeoutMs? }`；宿主无 `shell` 时返回 `503`，SSH/运行时错误返回 `502`（`exec_failed`）。 |
| `POST /v1/fs/read` | 不经 LLM 通过 `ctx.fs` 按行分页读取文件（本地或远端 SFTP）。Body：`{ cwd \| remote, path, startLine?, endLine?, maxChars? }`。 |
| `POST /v1/fs/edit` | 通过 `ctx.fs` 原子应用精确替换并返回紧凑 unified diff。Body：`{ cwd \| remote, path, edits: [{ target, replacement, replaceAll? }], mode?, expectedVersion? }`。 |
| `POST /v1/fs/write` | 通过 `ctx.fs` 创建或覆写 UTF-8 文本文件。Body：`{ cwd \| remote, path, content, mode?, createOnly?, expectedVersion? }`。 |
| `GET /v1/tasks/:id` | 查询任务状态（`unknown` / `queued` / `running` 含 `progress` / `finished` 含结果）。支持 `?progress_limit=&progress_window_sec=`。 |
| `GET /v1/tasks/:id/events` | SSE 事件流。连接建立立即推送 `snapshot`（若已结束则推 `finished` 并关闭），后续推送 `progress`、`approval_required`、`question_required`、`finished`，每 15 秒发 `: ping` 心跳。 |
| `POST /v1/tasks/:id/cancel` | 取消任务。Body：`{ reason? }`。返回 `outcome`：`cancelled_queued` / `cancelling_running` / `already_finished` / `unknown`。 |
| `GET /v1/approvals/:id` | 获取未决权限审批详情（非未决返回 `404`）。 |
| `POST /v1/approvals/:id` | 答复权限审批（`{ decision: "allow" \| "reject", reason? }`），返回 `{ outcome, taskId }`。 |
| `GET /v1/questions/:id` | 获取未决模型提问批次详情（非未决返回 `404`）。 |
| `POST /v1/questions/:id` | 回答或撤销提问（`{ action: "answer" \| "cancel", answers?, reason? }`）。非法回答返回 `400` 且保留未决提问以便修正重投。 |
| `GET /v1/sessions` | 列出活跃/已知会话（`id`、`cwd`、`status` 与上下文占用）。 |
| `GET /v1/sessions/:id` | 探测单个会话状态（`idle` / `running` / `cold` 与上下文占用），不唤醒冷会话。 |

### 实时进度遥测（`progress`）

任务处于 `running` 时，`progress` 包含：
- `session_id`、`elapsed_sec`、`last_activity_sec_ago`
- `phase`（`waiting_api` / `reasoning` / `responding` / `tool_args_streaming` / `tool_running` / `retrying_api`）与 `last_stream_chunk_sec_ago`
- `turn_reasoning_tokens`、`turn_output_tokens` 与实时 `context_tokens` / `context_window` / `context_ratio`
- `tool_calls`、`last_tool` 与 `recent_tools`（最近 5 次调用，每条附 ≤40 字符的 `hint`——文件基名或命令前几个词，绝不含参数）
- `window_sec`、`omitted_entries`、`recent`（仅采助手文本，每条 ≤300 字符，不采推理或工具输出）
- 阻塞在审批或提问时分别附带 `pending_approval` / `pending_question`

-----

<a id="配置"></a>
## 配置

所有配置项均可在 DSH 插件设置页或 `cordis.patch.yml` 中配置：

| 字段 | 默认值 | 运行时生效时机 | 含义 |
| --- | --- | --- | --- |
| `port` | `0` | 服务启动时 | 监听的回环端口（`0` 表示由系统分配随机端口）。 |
| `autoStart` | `true` | 加载时 | 插件加载即自动启动本地服务；设为 `false` 时保持惰性，等待 `/inbox on`。 |
| `endpointFile` | `""` | 服务启动时 | 显式指定发现文件路径；留空时按环境变量与默认路径解析。 |
| `forwardApprovals` | `true` | 即时生效 | 转发本插件任务会话的权限审批给上游；`false` 交回宿主 GUI。 |
| `forwardQuestions` | `true` | 即时生效 | 转发本插件任务会话的模型提问 / 计划评审给上游；`false` 交回宿主 GUI。 |
| `maxResultChars` | `20000` | 即时生效 | 已完成任务结果保留的模型输出字符上限，超出后截断。 |
| `maxProgressChars` | `2000` | 即时生效 | `progress.recent` 总字符预算，超限淘汰最早条目。 |
| `maxFinishedTasks` | `200` | 即时生效 | 内存中保留的已完成任务结果条数上限（LRU 淘汰）。 |

-----

<a id="已知限制"></a>
## 已知限制

- **`full-access` 没有目录边界。** 会将沙箱设为 `danger-full-access`，仅在用户明确允许整机写权限时使用。
- **结果仅保留在内存中。** 停止服务或重启 DSH 后，内存中的任务结果与进度清零（完整会话记录仍由 DSH 持久化）。
- **审批与提问边界。** 审批的 `allow` 仅对单次调用生效（`reject` 允许回合继续调整）；两条通道各保留最近 200 个已结 ID 用于区分 `expired` 与 `unknown`，服务停止时会中止所有未决等待；带时限提问的倒计时暂停依赖宿主挂载 `userQuestions.attachWait`。
- **新建/恢复冷会话依赖 `sessionController`。** 随 Web / Desktop bundle 提供；缺少该服务的精简组成下会返回 `error`。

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
