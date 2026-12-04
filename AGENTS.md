# AGENTS.md — dsh-task-inbox

本目录是 harness 仓库之外的外部 dsh 插件：harness 的 `.gitignore` 忽略 `lib/`，所以本目录**自己是一个 git 仓库**，构建产物 `lib/` 随仓库提交（安装时无需构建）。本文件只约束在 `lib/dsh-task-inbox/` 里的工作。

## 改动之后的最小集合

`pnpm run typecheck && pnpm test && pnpm run build`——最后一步不能省，`lib/` 是提交进仓库的产物，不重新构建就会让仓库里的产物与源码不一致。

## 目标版本与依赖纪律

- 按 **0.2.2-rc.5** 开发与实测（`C:\Users\<user>\.dsh\dsh-runtimes\dsh-primary-runtime\runtime.json` 的 `desktopVersion` 就是这个值）；peer 只写地板 `>=0.2.2-rc.1`，dev 依赖精确钉版本。
- **不要用 WSL 里的 `~/.dsh` 判断宿主版本。** WSL 的 `~` 是 `/home/<user>`，那里可能躺着一套更旧的 dsh；Windows 宿主的 profile 与运行时在 `C:\Users\<user>\.dsh`。判版本读 `dsh-runtimes/*/runtime.json`，不要读 `~/.dsh/profiles/node_modules`。
- **运行时只允许 import 一个 `@deepseek-ai/*` 包：`@deepseek-ai/schemastery`**（`Config` schema）。其余一律 type-only：`dsh-agent` / `dsh-commands` / `dsh-session` / `dsh-api-session-controller` 都带进程级模块状态，第二份副本是首次调用才炸的静默故障。构建后 `lib/index.js` 的 import 列表只有 `@deepseek-ai/schemastery` 和 `node:*`，改动后对一眼。

## 协议纪律（上游也读这些）

- **文件协议不是可配置项。** 文件名、frontmatter 键、原子写规则写在 `src/protocol.ts`，上游 agent 按它读；`Config` 只放部署选择（目录、归档、结果上限、进展预算、扫描间隔）。
- **`cwd` 必填且必须是绝对路径。** 它同时是路由键和沙箱边界：会话的 `workspace-write` 范围是创建时的 `header.cwd`，改 `working-directory` 不会移动这条边界，所以把任务派给 cwd 不匹配的会话必然写到一半失败。
- **认领靠一次 rename**（`task-<id>.md` → `task-<id>.md.running`），这是跨进程唯一的互斥点。不要改成"读文件 + 内存标记"，那会让两个 DSH 进程同时跑一个任务。
- **结果必须原子发布**：先写 `.tmp` 再 rename，rename 带 1~3 次短重试（Windows 上杀毒/索引器会短暂占用目标）。
- **重启不重跑。** 残留的 `.running` 写成 `error` 结果并删除认领文件，不恢复成 `task-*.md`：在半改完的树上重跑 edit 任务，比要求上游重新派单更糟。
- **`mode` 同时是提示词约定和会话沙箱。** 派单时 `session-port` 会在 `controller.prompt()` 之前往目标会话追加 `sandbox/mode`（`read-only`→`read-only`、`edit`→`workspace-write`、`full-access`→`danger-full-access`），宿主在检查每次能力调用时从这个事件折叠出策略。`edit` 的写边界仍是会话创建时的 `header.cwd`；`full-access` 没有目录边界。不要加 `allowFullAccess` 之类的开关——任务写什么模式就得到什么沙箱。
- **查询不进任务队列，答案是插件自己的状态。** 任何"等这个任务跑完再说"的实现都是错的：一条查询的期限是 `worst_case_ms`（毫秒级），一个回合可以是分钟级。答案在 `scan()` 里先于收任务生成。
- **读不懂的查询也要写回答。** `ok: "false"` + `error` 是唯一可接受的失败形态；沉默等于上游永远阻塞。`answerFor()` 用 try/catch 把内部异常也变成一次 `ok:false` 回答。
- **答案落盘之后才释放认领。** 写失败就留着 `query-*.md.running` 给下一次扫描重试——这一点与任务相反（任务重启不重跑），因为查询是只读的，重答永远安全。
- **`worst_case_ms` 必须由 `answerBoundMs()` 算**，不要把 1150 写死：它由 `sweepIntervalMs` + watcher 去抖 + rename 重试预算组成，是上游的放弃期限。
- **取消自成一条通道，不要做成第三种查询。** 查询向外的承诺是"只读、重复回答永远安全"；取消会改变行为，混进去那条承诺就废了。文件是 `cancel-<id>.md` → `cancel-ack-<id>.md`。
- **取消回执无论接受还是拒绝都要写。** 接受时 `ok: "true"` + `outcome`（`cancelled_queued` / `cancelling_running` / `already_finished` / `unknown`），拒绝时 `ok: "false"` + `error`。不写等于上游永远阻塞，和查询一个道理。
- **取消的分支各有归属。** 在队列里：`queue.remove()` + 立刻发布 `error` / `cancelled` 结果并释放认领；正在跑：`runningAbort.abort(CANCELLED_ABORT)`，结果由 `execute()` 自己写（回执不等回合收敛）；已有结果：**不许覆盖**，回 `already_finished`；已发布但还没被认领：先赢下那次 claim rename 再删掉（赢了它就进不了队列），同样回 `cancelled_queued`；其余一律 `unknown`，不要猜。判断顺序必须是 队列 → 在跑 → 有结果 → 已发布 → unknown，否则"上游重投一个已完成的任务 id"会被当成可取消而覆盖掉旧结果。
- **取消 id 不能以 `ack-` 开头**，否则它的请求文件名就是别人的回执名；列 `cancel-` 通道时也要把 `cancel-ack-` 滤掉。
- **取消的 `reason` 必须落进结果正文。** 两条取消路径（排队中被移除、回合被中止）写的都是固定文案，`reason` 非空时追加一行 `Reason: <reason>`，否则上游写了等于没写。运行中的那条靠 `runningCancelReason` 暂存、`execute()` 结算时读取，结算后随 `runningProgress` 一起清空——不清就会串到下一单。
- **模型提问是转发通道，和审批一样自成一套文件。** `question-<id>.md` 带完整问题批次与 `progress`，回答是 `question-answer-<id>.md`，回执是 `question-ack-<id>.md`；id 保留 `answer-` / `ack-` 前缀。回答在交给宿主前必须用 `validateQuestionAnswers()` 校验（每个问题恰好一次、`selected` 为字符串数组、`custom` 为字符串）；校验失败只写 `ok: "false"` + `outcome: "unknown"` + `error`，**不撤下未决 `question-<id>.md`**，让上游修正后以同一 id 重投。带时限的 `wait.timed` 只在 `userQuestions.attachWait` 可用时挂 claim，并在 delegate 之前释放；上游取消或宿主中止一律抛 duck-typed `UserQuestionError`（`ASK_CANCELLED` / `ASK_ABORTED`），绝不运行时 import `@deepseek-ai/dsh-user-questions`。
- **进度只采助手文本，且只存在内存里。** `session-port` 把 `assistant/message` 的文本和 `tool/call` 的工具名同步给 `InboxService` 的 `ProgressBuffer`（容量 50），绝不采 reasoning、工具入参或工具输出：要回答的是"方向对不对"，而工具流量既最占篇幅又最不可信。空文本不算活动，否则只会调工具的回合看起来像在说话。
- **进度的预算是两道，且从最旧的开始淘汰。** 单条 300 字符，总量由 `maxProgressChars`（默认 2000）约束；`omitted_entries` = 窗口内的条数 − 回答带上的条数，调用方据此知道少看了多少。`progress_limit` 超过 20 按 20 算（夹紧而不是拒绝），`progress_window_sec` 为 0 表示不限窗口。
- **`progress` 只在 `state === "running"` 时出现**，其余状态连字段都不写：已完成的任务有结果可读，省略字段让旧消费方读到的答案一字不差。
- **进度缓冲属于一次尝试，不属于 worker。** `execute()` 开头新建、`finally` 里连同 `runningCancelReason` 一起清空；留着它就会让下一单的 `task` 查询看到上一单的采样。
- **每个任务一个 `AbortController`，不要直接传 lifetime。** 端口要靠 abort reason 区分"插件停了"（`plugin-stopped`）和"上游取消了"（`cancelled`），两者对上游的含义相反。也不要图省事用 `AbortSignal.any`：它留不下原因，而且每跑一个任务就在 lifetime 上挂一个监听器。
- **归档只动成品文件。** 只有 `result-*`、`answer-*`、`cancel-ack-*`、`approval-ack-*`、`question-ack-*` 会被按年龄移进 `archive/YYYY-MM/`；`task-*`、`query-*`、`cancel-*`、`approval-*`、`approval-decision-*`、`question-*`、`question-answer-*`、`.running` 认领、`.tmp` 写入一律不动——没被读过的请求是还没做完的活。`archiveAfterHours` 默认 0（关闭）。
- **归档会让 `task` 查询答 `unknown`**，因为查询读的是结果文件。这是有意的取舍，文档里必须写着。

## 调度纪律

- **扫描顺序是 cancel → approval decision → question answer → query → task**，并且 `scan()` 有重入守卫：两次并发扫描会把同一条查询答两遍、抢同一个认领。取消排在最前，是为了不出现"取消已经读到了，它指名的任务却还是开跑了"。审批决定与提问回答都排在新任务之前，因为它们各自阻塞着一个正在等待的回合。
- **串行是设计，不是限制。** 一个对话不能同时跑两个回合；队列严格 FIFO 且拒绝重复 id。
- **忙就拒绝，不排队。** 指名会话 `status === 'running'` 时立刻回 `error`：两个上游往同一会话塞指令会互相插队，回答无法归属。这是用户明确要的语义，不要改成"等它空闲再塞"。
- **回合归属靠"订阅在投递之前"。** `session/event` 的监听必须在 `prompt()` 之前装上，然后取之后的第一个 `turn/start` 作为本次回合；事后读日志需要一条本插件不拥有的 durable cut。
- **结算幂等。** 取消和 `turn/end` 两条路径都可能先到，`finish()` 只允许结算一次，并且要同时摘掉监听与 abort 回调。
- **未知的 `TurnEndReason` 按 `error` 报**，不按 `done`：`TurnEndReasonMap` 是 merge-extensible 的，认不出的终止原因正是上游应该自己看一眼摘要的时候。
- **任务没有硬超时，是否中断由上游决定。** 回合只由 `turn/end` 或 `options.signal`（上游 `cancel`、插件停止 `plugin-stopped`）结束，插件不设任何按时间触发的取消；`timeout_sec` 已不是协议字段，旧上游发来按未知键忽略。客户端（`dsh-inbox.mjs`）的检查点到期只自动发一次 `task` 查询、把 `progress` 交回主 Agent 并以退出码 `3` 返回，绝不取消任务——继续 `wait` 还是 `cancel` 由主 Agent 判断。

## 宿主能力

- **建会话/投提示一律走 `ctx.sessionController`**（`create` / `prompt`），那是 GUI 自己在用的路径，会带上 preset、模型路由与工作区记账；自己拼 `ctx.agents.create` 会造出没有工具的会话。它随 web/desktop bundle 安装，因此**不做硬注入**：`ctx.get('sessionController')` 取不到时，把这一单写成 `error` 结果，而不是让插件加载失败。
- **新会话必须挂到任务 cwd 对应的工作区**（`ctx.get('workspaceRegistry').create(cwd)` 是"创建或复用"，先 `mkdir` 满足它要求目录已存在）。不挂的会话落在 GUI 的「未分组」里，用户看不到也接管不了——那正好抹掉"DSH 作为 Worker 可被观察"的全部意义。没有 workspaceRegistry 的组成才退回 `create({ cwd })`。
- **`commands` 与 `agents` 是硬注入。** 没有命令注册表就没人能开关监听器，加载一个惰性插件比加载失败更糟。
- **加载即监听由 `startupInboxDir()` 决定**：`inboxDir` 非空 → 用它；否则 `autoWatch` 或非空的 `DSH_INBOX_DIR` → `defaultInboxDir()`；都没有就保持惰性。`defaultInboxDir()` 的优先级（`DSH_INBOX_DIR` > `$DSH_HOME/inbox` > `~/.dsh/inbox`）必须和 `skills/dsh-worker/scripts/dsh-inbox.mjs` 一致，改一边就得改另一边。
- **注册一律进 `ctx.effect`。** `ctx.commands.register(...)` 的 disposer 与 watcher 的停止函数都必须挂在 effect 上，否则第二次 `apply()`（HMR、重载、`replace`）会现形。

## 测试

- `pnpm test` 就是 `node --test "test/**/*.test.ts"`：Node 24 原生剥离类型，**不要引入 tsx**；插件代码里不要用 `enum`、参数属性（`constructor(readonly x)`）这类不可擦除语法——它们会让测试以 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` 直接挂掉，而 `tsc` 完全看不出来。
- 决策（路由、忙拒绝、终止原因映射、截断）用假 `SessionPort` 覆盖；目录行为（认领、扫描过滤、原子发布）用真实临时目录覆盖。只有"宿主真的这样装配"（命令出现在 UI 里、prompt 真的进了会话、回合真的收敛）才留给真机验证。
- 测试文件结束后必须 `service.stop()`，否则 watcher 与定时器会留在事件循环里。

## 真机验证（隔离在 `D:\dsh-verify\`）

- **不要动 `C:\Users\<user>\.dsh`**（用户的 desktop profile 与全部会话都在里面）。每次验证用独立 `DSH_HOME`，起服务前先断言它落在 `D:\dsh-verify\` 之下。
- 隔离 Web profile 必须自带 provider patch（只复制凭据不够，模型目录会是空的），并且用高位端口；服务是常驻进程，`run_in_background` + 重定向日志，不要对启动它的 job 用 `wait: true`。
- 验证清单至少包含：`/inbox on <dir>` 后 watcher 真的起来；`autoWatch: true`（或导出 `DSH_INBOX_DIR`）时不用命令就已经在监听；投一个空 `session_id` 的任务会新开会话并跑完；带上一单的 `session_id` 能接着同一对话；指名一个正在跑的会话会立刻拿到 `error` 结果；结果文件的 `session_id` / `duration_sec` / 摘要都对；投一个 `kind: "status"` 查询能在任务跑着的时候拿到 `answer-*.md`，并且 `worst_case_ms` 与实际耗时相符；对正在跑的任务投 `kind: "task"` 查询能拿到 `progress`（`recent` 里有这一回合说过的话、`tool_calls` 与 `last_tool` 对得上、`session_id` 是那一单），且结果出来之后再查就没有 `progress` 了；投一个带 `reason` 的 `cancel-*.md`，结果正文里出现 `Reason:`；`archiveAfterHours` 打开后过期的结果落到 `archive/YYYY-MM/` 而输入文件一个没动。

## 搜索

- 搜索一律用 `rg -n`，从**尽可能窄**的路径起步（先包、再子目录、再具体文件），不要从仓库根开始扫。
