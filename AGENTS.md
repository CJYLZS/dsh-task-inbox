# AGENTS.md — dsh-task-inbox

本目录是 harness 仓库之外的外部 dsh 插件：harness 的 `.gitignore` 忽略 `lib/`，所以本目录**自己是一个 git 仓库**，构建产物 `lib/` 随仓库提交（安装时无需构建）。本文件只约束在 `lib/dsh-task-inbox/` 里的工作。

## 改动之后的最小集合

`pnpm run typecheck && pnpm test && pnpm run build`——最后一步不能省，`lib/` 是提交进仓库的产物，不重新构建就会让仓库里的产物与源码不一致。

## 目标版本与依赖纪律

- 按 **0.2.2-rc.5** 开发与实测（`C:\Users\<user>\.dsh\dsh-runtimes\dsh-primary-runtime\runtime.json` 的 `desktopVersion`）；peer 只写地板 `>=0.2.2-rc.1`，dev 依赖精确钉版本。
- **不要用 WSL 里的 `~/.dsh` 判断宿主版本。** Windows 宿主的 profile 与运行时在 `C:\Users\<user>\.dsh`。判版本读 `dsh-runtimes/*/runtime.json`，不要读 `~/.dsh/profiles/node_modules`。
- **零外部网络框架依赖。** HTTP/SSE 服务端只使用 Node 内置 `node:http`，客户端 `skills/dsh-worker/scripts/dsh-inbox.mjs` 只使用 Node 22+ 原生 `fetch`。
- **运行时只允许 import 一个 `@deepseek-ai/*` 包：`@deepseek-ai/schemastery`**（`Config` schema）。其余一律 type-only：`dsh-agent` / `dsh-commands` / `dsh-session` / `dsh-api-session-controller` / `dsh-user-questions` 都带进程级模块状态，第二份副本是首次调用才炸的静默故障。构建后 `lib/index.js` 的 import 列表只有 `@deepseek-ai/schemastery` 和 `node:*`，改动后对一眼。

## 架构与协议纪律

- **纯内存编排 + 本地回环 HTTP/SSE。** 业务编排全在 `src/worker-engine.ts`（无 HTTP/文件系统耦合），传输层在 `src/http-server.ts`（`node:http`）。任务结果**不落盘**（DSH 自身已持久化所有会话），只在内存中保留最近 `maxFinishedTasks` 条（默认 200）LRU 缓存。
- **HTTP 契约不是可配置项。** 路由、状态码、Bearer 认证与 SSE 事件名固定写在 `src/http-server.ts`，上游客户端按它消费；`Config` 只放部署选择（`port`、`autoStart`、`endpointFile`、`forwardApprovals`、`forwardQuestions`、`maxResultChars`、`maxProgressChars`、`maxFinishedTasks`）。
- **发现文件（`server.json`）原子写与安全清理。** 服务监听 `127.0.0.1`（默认 `port: 0` 随机端口），启动后先写 `.tmp` 再原子 `rename` 到发现文件（POSIX 上 `chmod 0o600`），内容为 `{ version, url, port, pid, token, startedAt }`。`stop()` 清理发现文件前**必须校验文件中的 `pid` 和 `token` 与自身一致**，绝不误删新启动实例刚写出的文件。
- **回环安全三道防线**：
  1. 只绑 `127.0.0.1`，不暴露外网接口；
  2. 校验 `Host` 头仅允许 `127.0.0.1` / `localhost`（可带端口），其余一律 `403`（防 DNS rebinding）；
  3. 所有 `/v1/*` 请求校验 `Authorization: Bearer <token>`（32 字节随机 hex，`timingSafeEqual` 常量时间比较，失败返回 `401`）；请求体默认上限 2 MiB，超限返回 `413`。
- **`cwd` 必填且必须是绝对路径。** 它同时是路由键和沙箱边界：会话的 `workspace-write` 范围是创建时的 `header.cwd`，把任务派给 cwd 不匹配的会话必然写到一半失败。
- **`mode` 同时是提示词约定和会话沙箱。** `session-port` 在 `controller.prompt()` 之前往目标会话追加 `sandbox/mode`（`read-only`→`read-only`、`edit`→`workspace-write`、`full-access`→`danger-full-access`）。不要加 `allowFullAccess` 之类的开关——任务写什么模式就得到什么沙箱。
- **SSE 订阅必须同步推送初始快照。** `subscribeTask(id)` 建立连接后立刻发一次 `snapshot` 事件（若任务已终结则发 `finished` 并关闭流），消除 `POST /v1/tasks` 与 `GET /v1/tasks/:id/events` 之间的竞态；空闲连接每 15 秒发一次 `: ping` 注释行（定时器必须 `.unref()`），`stop()` 时主动关闭所有活跃流。
- **取消的四个分支与判断顺序固定。** `cancelTask()` 判断顺序必须是：排队中（`cancelled_queued`，立即写 `error`/`cancelled` 结果）→ 运行中（`cancelling_running`，中止该任务的 `AbortController`，由 `execute()` 结算结果）→ 已完成（`already_finished`，绝不覆盖旧结果）→ `unknown`。`reason` 非空时追加 `Reason: <reason>` 到结果正文；运行中取消且工具调用数为 0 时追加会话污染提示。
- **审批与提问转发。** 仅拦截本插件派发会话的 `approval/request` 和 `user-questions/request`，其他 GUI 会话不受影响。提问回答交付前必须经 `validateQuestionAnswers()` 校验；校验失败返回 `400` 且**保留未决提问**，让上游修正后以同一 id 重投。带时限的 `wait.timed` 仅在 `userQuestions.attachWait` 可用时挂 claim 并在 delegate 前释放；取消/中止一律抛 duck-typed `UserQuestionError`（`ASK_CANCELLED` / `ASK_ABORTED`），绝不运行时 import `@deepseek-ai/dsh-user-questions`。`GET /v1/approvals/:id` 和 `GET /v1/questions/:id` 返回未决详情（非未决返回 `404`），`POST` 成功响应必须带 `taskId` 供客户端 `--wait` 无缝续接 SSE。
- **进度采样只在内存里，且属于单次尝试。** `ProgressBuffer`（容量 50）采助手文本（每条 300 字符，总预算 `maxProgressChars` 默认 2000，超限淘汰最旧）、`phase`、`last_stream_chunk_sec_ago`、`turn_reasoning_tokens`、`turn_output_tokens` 与 `recent_tools`（最近 5 次，每条 hint ≤40 字符，绝不采工具参数/输出或 reasoning 原文）。`progress` 只在 `state === "running"` 时出现；`execute()` 开头新建、`finally` 里连同 `runningCancelReason` 一起清空。
- **每个任务一个 `AbortController`，不要直接传 lifetime。** 端口靠 abort reason 区分 `plugin-stopped` 和 `cancelled`；不要用 `AbortSignal.any`（丢 reason 且容易泄漏监听）。

## 调度纪律

- **跨会话并发，同会话串行 FIFO。** 无 `sessionId` 的任务各自独占临时 lane 并发执行；同一 `sessionId` 的任务在同 lane 严格 FIFO 排队。
- **外部占用忙就拒绝，不排队。** 指名会话在收件箱之外正处于 `running` 时立刻结算为 `error`（`session-busy`），绝不往别人的对话插队。
- **回合归属靠"订阅在投递之前"。** `session/event` 监听必须在 `prompt()` 之前装上，取之后的第一个 `turn/start` 作为本次回合。
- **结算幂等，未知 `TurnEndReason` 按 `error` 报。**
- **任务没有硬超时，是否中断由上游决定。** 插件不设按时间触发的任务取消；客户端 `--checkpoint` 到期只查询进度并以退出码 `3` 返回，绝不取消任务。

## 宿主能力

- **建会话/投提示一律走 `ctx.sessionController`**（`create` / `prompt`），不做硬注入：`ctx.get('sessionController')` 缺失时该任务报 `error`，不阻塞插件加载。
- **远程开发按需懒解析**：`ctx.get('remoteDevelopment')`（由 `dsh-remote-development` 提供，仅用于 `GET /v1/remotes`、`dispatch --remote` 锚点解析与会话远端标注）在每次调用时懒读取，使用 duck-typed 接口，不引入 `@deepseek-ai/*` 运行时依赖，也不受插件加载顺序影响。直通非 LLM 远程命令/文件操作已交由 `dsh-remote-development` 的 Remote Gateway（`dsh-remote`）承担，本插件不再提供 `exec` / `fs` 路由。
- **新会话必须挂到任务 `cwd` 对应的工作区**（`ctx.get('workspaceRegistry').create(cwd)`，先 `mkdir`）；没有 `workspaceRegistry` 时退回 `create({ cwd })`。
- **`commands` 与 `agents` 是硬注入。** `listSessions()` 通过 `ctx.agents.list()` 汇总会话列表。
- **发现文件路径解析顺序固定**：插件 `endpointFile` 非空 → 直接使用；否则 `DSH_INBOX_ENDPOINT` > `$DSH_INBOX_DIR/server.json` > `$DSH_HOME/inbox/server.json` > `~/.dsh/inbox/server.json`。该顺序必须与 `skills/dsh-worker/scripts/dsh-inbox.mjs` 保持一致。
- **注册一律进 `ctx.effect`。** `/inbox` 命令 disposer 与 HTTP server 的 `stop()` 都挂在 effect 上，保证重载/卸载无残留监听与句柄。

## 测试

- `pnpm test` 即 `node --test "test/**/*.test.ts"`：Node 24 原生剥离类型，**不要引入 tsx**；源码里不要用 `enum`、参数属性（`constructor(readonly x)`）等不可擦除语法。
- 编排与路由用假 `SessionPort` 覆盖；HTTP/SSE 与 CLI 端到端测试起真实 `127.0.0.1:0` 回环 `InboxHttpServer`（不写默认用户目录）。
- 每个测试结束后必须 `await server.stop()` / `engine.stop()`，否则打开的 socket 与定时器会挂死事件循环。

## 真机验证（隔离在 `D:\dsh-verify\`）

- **不要动 `C:\Users\<user>\.dsh`**。真机验证用独立 `DSH_HOME`（断言在 `D:\dsh-verify\` 下）。
- 验证清单：插件加载即自动监听并写出 `server.json`；`/inbox status` / `/inbox off` / `/inbox on [port]` 正常切换与清理发现文件；`dsh-inbox.mjs status`、`sessions`、`session <id>`、`dispatch`、`wait`（含 checkpoint）、`approve`/`reject`、`answer`、`cancel` 端到端跑通。

## 搜索

- 搜索从尽可能窄的路径起步（先包、再子目录、再具体文件），不要从大仓库根开始扫。
