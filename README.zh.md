# dsh-task-inbox

把一个 DeepSeek Harness 对话变成**文件驱动的 Worker**，供其他 agent 调用。

上游编排方（Antigravity、脚本、另一个模型）只往一个目录里写 `task-<id>.md`，然后等
`result-<id>.md`。检索、改代码、跑测试全部发生在 Harness 对话内，只有摘要回传。无论 Worker
干了多少活，上游的上下文都不会变大。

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

`/inbox on` 不带路径时用配置里的 `inboxDir`，再缺省则退到 `<DSH_HOME>/inbox`。

同一时间只监听一个目录，开关是**进程级**而非会话级：收件箱是信箱，每个任务自己说明该由哪个
会话执行。

## 文件契约

### 任务文件（上游写）

```markdown
---
task_id: "20261201-152001"
cwd: "d:/code/my-project"
session_id: ""
mode: "edit"
timeout_sec: 300
---

请检查 src/auth/ 下的并发刷新逻辑，定位重复刷新原因并修复，最后跑 auth 单测。
只回报：根因、改动文件、测试结果。
```

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `task_id` | 否 | 出现时必须与文件名一致。 |
| `cwd` | **是** | 绝对路径，工作发生的目录。 |
| `session_id` | 否 | 空：在该目录新开对话；有值：接着这个对话干。 |
| `mode` | 否 | `read-only`（默认）或 `edit`。 |
| `timeout_sec` | 否 | 本任务墙钟；`0` 或缺省用 `defaultTimeoutSec`。 |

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

`status` 为 `done`、`error`、`timeout`；后两者带 `error` 字段说明原因。`session_id` 是实际
执行任务的对话——把它写进下一个任务就能接着同一个对话干，Worker 的上下文因此保持热的。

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
  里恰好一个赢。
- **重启不会偷偷重跑。** 有 `.running` 但没结果的，会被写成 `error` 结果说明被重启打断——在
  半改完的树上重跑 edit 任务，比要求上游重新派单更糟。

## 配置

```yaml
- insert:
    - id: task-inbox
      name: 'dsh-task-inbox'
      config:
        inboxDir: ''            # 绝对路径；空 = 等 /inbox on
        defaultTimeoutSec: 300
        maxResultChars: 20000   # 结果文件里保留的模型输出上限
        sweepIntervalMs: 1000   # 兜底扫描间隔；fs.watch 是快路径
```

`inboxDir` 非空就在加载时开始监听。四个字段都能在运行时改，不需要重挂插件。

## 已知限制

- **`mode` 是提示词约定，不是沙箱。** 它告诉模型可以做什么；真正拦写的是会话自己的沙箱模式。
  `read-only` 任务仍然跑在一个允许编辑的会话里。
- **任务 id 必须每次派单唯一。** 上一批结果被归档后，同 id 的新任务会被忽略，直到 Harness
  进程重启。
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
