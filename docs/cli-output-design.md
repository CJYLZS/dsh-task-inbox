# CLI 高密度输出优化设计（`dsh-inbox.mjs`）

## 目标与原则

优化 `skills/dsh-worker/scripts/dsh-inbox.mjs` 的输出表示效率，降低上游编排 Agent 消费工具输出时的 token 开销（目标减少 60%–75%），同时保持脚本兼容与信息无损可恢复。

借鉴 [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman) 的三项核心原则：
1. **按数据形态做结构化压缩**：状态/控制回执用紧凑 `k=v` 行，列表用单表头表格（消灭重复键名），正文直接原文输出（消灭 `\n` / `\"` / `\\\\` 双重转义）。
2. **只保留决策信号，消灭重复与零值噪音**：去掉重复的 `progress`、`displayReason` / `justification` 回声、内部 `callId` 以及空数组 / 零值默认字段。
3. **有损压缩但原始数据无损可恢复（Recoverable）**：HTTP API 保持完整标准 JSON 不变；CLI 默认输出高密度文本，任何需要完整原始字段的场景均可加 `--json`（或通过 `task <id> --json`）无损取回。

## 改动边界

- **不改 HTTP 协议与插件服务端**：`src/http-server.ts`、`src/worker-engine.ts` 与 `/v1/*` 契约保持不变。
- **只改三处**：
  1. `skills/dsh-worker/scripts/dsh-inbox.mjs`（默认文本格式化 + `--json` 紧凑化与去重）
  2. `test/skill-cli.test.ts`（适配并覆盖新输出格式）
  3. `skills/dsh-worker/SKILL.md`（指导上游 Agent 默认使用文本输出，仅在需要机器解析或查看完整原始字段时传 `--json`）
- **退出码 `0`–`5` 保持不变**；PowerShell 5.1 吞非零退出码的问题通过默认输出**首行固定阶段前缀**解决，无需强迫模型加 `--json`。

---

## 一、默认输出格式规范（面向 LLM）

### 通用约定
- **首行固定阶段词**：`ok` / `done` / `error` / `checkpoint` / `approval` / `question` / `queued` / `running` / `unknown`（便于模型与 PowerShell 5.1 直接判状态）。
- **省略空值与默认值**：`runningIds` / `queuedIds` 为空、`omitted_entries === 0`、`window_sec === 0`、`last` 不存在时不打印对应字段。
- **上下文简写**：`context_tokens` 按 `k` 取整，附百分比，如 `ctx=38k(4%)`（无 ratio 时仅 `ctx=38k`）。
- **进度行统一格式（`prog:`）**：
  ```text
  prog: 125s tool_running chunk=0s calls=17 ctx=38k(4%) r_tok=1244 o_tok=3793
  ```
  - 仅在有工具调用时追加 `tools: read(a.py) -> edit(a.py) x2 -> pwsh(pnpm test)`（连续重复折叠为 `xN`）。
  - 仅在 `recent` 非空时追加 `recent: [5s] ...`（每条一行，超长截断）。

### 1. `status`
```text
ok http://127.0.0.1:5177 pid=42024 stats=1/1/0
running=t-xxx queued=2 last=t-mxg487tr-5bee0f3a:done
```
（`running` / `queued` / `last` 均为空时省略第二行。）

### 2. `sessions`（表格压缩，零重复键名）
```text
id | state | ctx | cwd
session-c7e289ac-4e57-4fc5-8e3d-7a0e3a667c22 | idle | 0 | D:\code\chordlens-cloud
session-30ab046f-a530-4a17-be1a-f4061c060442 | idle | 338k(34%) | D:\code\deepseek-harness\lib\dsh-task-inbox
```
（无会话时仅输出 `sessions: (none)`。）

### 3. `session <id>`
```text
session id=session-b2717839-86e8-44fe-86a9-0c110fccb48e state=idle ctx=234k(23%)
```

### 4. `dispatch` / `wait` 完成（退出码 `0` / `1`）
```text
done task=t-mxg487tr-5bee0f3a sid=session-01229af1-bf23-4377-803d-205e6f1a3c57 5s ctx=21k(2%)
---
PONG
```
- 失败时首行：`error task=<id> sid=<sid> err=<error> <dur>s [ctx=...]`。
- 若启用了 `--compact` 且 `compacted` 有值，在首行追加 `compacted=true|false`。
- `---` 之后直接原文打印 `body`，不做任何 JSON 转义。

### 5. `checkpoint`（退出码 `3`）
```text
checkpoint task=t-xxx elapsed=240s phase=reasoning chunk=1s calls=49 ctx=140k(14%) r_tok=9234 o_tok=17323
tools: edit(worker-engine.test.ts) -> edit(http-server.test.ts) x4
recent: [5s] I'll start by exploring the current state of the project...
```

### 6. `approval`（退出码 `4`）
```text
approval id=ap-8ef84aa87cf6 task=t-mxg4fuc5-8ba0a4c3 tool=pwsh
reason: escalate danger-full-access: Pushing to origin requires network access
cmd: git push origin master --follow-tags
prog: 125s tool_running calls=17 ctx=38k(4%) r_tok=1244 o_tok=3793
tools: git status -> git add x2 -> git tag -> git push
```
- **去重**：只输出精简后的 `reason`（不再重复打印 `displayReason` 或 `toolArguments.justification`）；`progress` 只输出一次。
- **`toolArguments` 提取**：若为 JSON 对象且包含 `command`（shell 工具），直接打印 `cmd: <command>`（无双重转义）；若含 `path` / `file_path`，打印 `target: <path>`；其余情况紧凑序列化并限长 400 字符，截断时附 `...(use --json for full args)`。

### 7. `question`（退出码 `5`）
```text
question id=q-xxx task=t-xxx intent=plan-review timed=true
[scope] Choose target scope: (1) Tool only | (2) Full plugin | custom
prog: 82s tool_running calls=9 ctx=45k(5%)
```
- 每题一行：`[<id>] <question>: (1) <opt1> | (2) <opt2> [| multi] [| custom]`；若有 `detail`，缩进一行展示（限长 300 字符，截断提示可用 `--json`）。
- `progress` 只输出一次。

### 8. `task <id>` / `cancel` / `approve|reject|answer`（无 `--wait`）
- `task <id>`：按状态复用上述 `unknown` / `queued` / `running`（同 `checkpoint` 进度格式） / `finished`（同 `done`/`error` 格式）。
- `cancel <id>`：`cancel task=<id> outcome=<outcome>`
- `approve|reject`（无 `--wait`）：`approval id=<id> task=<taskId> decision=<allow|reject> outcome=<outcome>`
- `answer`（无 `--wait`）：`question id=<id> task=<taskId> action=<answer|cancel> outcome=<outcome>`

---

## 二、`--json` 输出规范（面向脚本与无损恢复）

1. **紧凑单行输出**：所有 `JSON.stringify(obj, null, 2)` 改为 `JSON.stringify(obj)`，消除 30%–40% 的缩进空白；仍 100% 兼容 `JSON.parse` / `jq`。
2. **去除重复嵌套**：
   - `approval`（退出码 `4`）：移除 `approval.progress`，仅保留顶层 `progress`（或反之，统一只保留一份）。
   - `question`（退出码 `5`）：同样只保留一份 `progress`。
   - `status`：不再同时输出 `endpoint` 和 `endpointFile` 两个相同路径字段（保留 `endpoint` 即可）。

---

## 实施清单

- [x] 修改 `skills/dsh-worker/scripts/dsh-inbox.mjs`：实现紧凑默认文本格式与紧凑去重 `--json`。
- [x] 更新 `test/skill-cli.test.ts`：覆盖所有子命令的新文本输出、紧凑 JSON（单行、无重复 `progress`）以及退出码 `0`–`5`。
- [x] 运行 `pnpm run typecheck && pnpm test && pnpm run build`。
- [x] 更新 `skills/dsh-worker/SKILL.md`：说明默认文本模式已含首行 `stage` 标记，编排 Agent 默认无需加 `--json`，需要完整原始字段时用 `--json` 恢复。
