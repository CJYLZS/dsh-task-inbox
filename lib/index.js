import z from "@deepseek-ai/schemastery";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { watch } from "node:fs";
import { randomUUID } from "node:crypto";
// src/config.ts
/** Directory name of the default harness home, under the OS home. */
const DSH_HOME_DIR_NAME = ".dsh";
/** Directory name of the inbox inside the harness home. */
const INBOX_DIR_NAME = "inbox";
/**
* Resolve the inbox a deployment gets when it names none.
*
* A harness-level directory rather than a project one: the inbox is the
* rendezvous with an upstream agent, and that agent addresses one machine, not
* one project. Tasks carry their own `cwd`, so nothing about the inbox's
* location constrains where work happens.
* @param env - environment to read `DSH_HOME` from.
* @returns the absolute default inbox directory.
*/
function defaultInboxDir(env = process.env) {
	const configured = env.DSH_HOME?.trim();
	const home = configured !== void 0 && configured !== "" ? configured : join(homedir(), DSH_HOME_DIR_NAME);
	return join(home, INBOX_DIR_NAME);
}
/**
* Read the current values out of a resolved configuration.
*
* Called per use rather than once, because a volatile field's contents change
* when the settings page writes one; the wrapper is what stays the same.
* @param config - the configuration the loader holds.
* @returns the plain configuration the rest of the plugin works with.
*/
function plainConfig(config) {
	return {
		inboxDir: config.inboxDir.get(),
		defaultTimeoutSec: config.defaultTimeoutSec.get(),
		maxResultChars: config.maxResultChars.get(),
		sweepIntervalMs: config.sweepIntervalMs.get()
	};
}
/**
* Schema for {@link InboxConfigInput}.
*
* The defaults describe a plugin that watches nothing until it is told where:
* an inbox directory that does not exist yet is not a deployment choice, so
* naming one is what starts the watcher.
*/
const Config = z.object({
	inboxDir: z.string().default("").volatile(),
	defaultTimeoutSec: z.natural().min(1).default(300).volatile(),
	maxResultChars: z.natural().min(1).default(2e4).volatile(),
	sweepIntervalMs: z.natural().min(50).default(1e3).volatile()
});
// src/text.ts
/**
* Text helpers shared by the protocol and the prompt builder.
*
* Kept in one module so the truncation marker is written once: a cut result and
* a cut transcript must say the same thing about what was removed.
*
* @module dsh-task-inbox/text
*/
/**
* Cut text to a character budget, appending a marker that names what was lost.
*
* The marker is part of the budget, not an addition to it: a result file's size
* limit is the deployment's, and a marker that pushes past it defeats the limit
* it reports on. When the budget cannot hold both, the text is cut further and
* the marker still fits.
*
* @param text - complete text.
* @param maxChars - configured budget in UTF-16 code units.
* @param template - marker carrying `{removed}` where the omitted count belongs.
* @returns the text unchanged when it fits, otherwise its head plus the marker.
*/
function truncateText(text, maxChars, template) {
	if (text.length <= maxChars) return text;
	const removed = text.length - maxChars;
	const marker = template.replace("{removed}", String(removed));
	const budget = maxChars - marker.length;
	if (budget <= 0) return marker.slice(0, maxChars);
	return `${text.slice(0, budget)}${marker}`;
}
/**
* Join non-empty parts with a blank line between them.
* @param parts - fragments in reading order.
* @returns the joined text, with surrounding whitespace removed.
*/
function joinParagraphs(parts) {
	return parts.map((part) => part.trim()).filter((part) => part !== "").join("\n\n").trim();
}
// src/protocol.ts
/**
* The file contract between an upstream agent and this plugin.
*
* One directory holds both directions: `task-<id>.md` written by the upstream,
* `result-<id>.md` written here. Every rule in this module is read by the other
* side, so none of it is configurable.
*
* Two rules make concurrent readers safe. Writers publish by renaming a `.tmp`
* file, and readers only accept a name that does not contain `.tmp`. And a worker
* claims a task by renaming it to `task-<id>.md.running`, which is a single
* directory operation: of any number of workers and processes, exactly one wins,
* and a lost race looks like a missing file.
*
* @module dsh-task-inbox/protocol
*/
/** Prefix of a task file name. */
const TASK_PREFIX = "task-";
/** Prefix of a result file name. */
const RESULT_PREFIX = "result-";
/** Suffix the claim rename appends, so a claimed task no longer matches `task-*.md`. */
const CLAIM_SUFFIX = ".running";
/** The two behaviours a task may ask for. */
const TASK_MODES = ["read-only", "edit"];
/**
* Characters a task id may contain.
*
* The id becomes part of two file names, so it is restricted to characters that
* are portable across filesystems and never spell a traversal. Leading `.` is
* excluded so an id can never produce a hidden file.
*/
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
/**
* Test whether one string can be used as a task id.
* @param id - candidate id, without the `task-` prefix or `.md` suffix.
* @returns whether the id is usable as a file-name fragment.
*/
function isTaskId(id) {
	return TASK_ID_PATTERN.test(id) && !id.endsWith(".tmp") && !id.endsWith(".running");
}
/**
* Build the file name a task arrives under.
* @param id - task id.
* @returns the file name inside the inbox directory.
*/
function taskFileName(id) {
	return `${TASK_PREFIX}${id}.md`;
}
/**
* Build the file name a result is published under.
* @param id - task id.
* @returns the file name inside the inbox directory.
*/
function resultFileName(id) {
	return `${RESULT_PREFIX}${id}.md`;
}
/**
* Build the intermediate name an atomic publish writes first.
* @param name - final file name.
* @returns the `.tmp` name readers ignore.
*/
function temporaryFileName(name) {
	return name.endsWith(".md") ? `${name.slice(0, -3)}.tmp.md` : `${name}.tmp`;
}
/** Rejection with a message, used while parsing. */
function reject(message) {
	return {
		ok: false,
		error: message
	};
}
/**
* Split a leading frontmatter block from its body.
*
* Only the flat `key: value` subset this protocol uses is accepted. A line
* without a colon is rejected rather than skipped: a silently dropped `cwd`
* line would run the task in the wrong directory, which is worse than refusing
* the task.
* @param source - complete file contents.
* @returns the fields and body, or a failure message.
*/
function splitFrontmatter(source) {
	const text = source.startsWith("﻿") ? source.slice(1) : source;
	const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
	if (match === null) return reject("task file must start with a YAML frontmatter block delimited by \"---\" lines");
	const fields = /* @__PURE__ */ new Map();
	for (const line of (match[1] ?? "").split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const colon = trimmed.indexOf(":");
		if (colon <= 0) return reject(`frontmatter line is not "key: value": ${JSON.stringify(trimmed)}`);
		const key = trimmed.slice(0, colon).trim();
		fields.set(key, unquote(trimmed.slice(colon + 1).trim()));
	}
	return {
		fields,
		body: text.slice(match[0].length)
	};
}
/**
* Remove one layer of matching quotes from a scalar.
*
* A double-quoted scalar is read as a JSON string literal, because that is how
* this plugin writes one: a value containing a quote, backslash, or newline must
* read back unchanged, and stripping the delimiters alone would leave the
* escapes in place.
* @param value - raw scalar as written.
* @returns the unquoted value.
*/
function unquote(value) {
	if (value.length < 2) return value;
	const quote = value[0];
	if (quote !== "\"" && quote !== "'") return value;
	if (value.at(-1) !== quote) return value;
	if (quote === "\"") try {
		const parsed = JSON.parse(value);
		if (typeof parsed === "string") return parsed;
	} catch {}
	return value.slice(1, -1);
}
/**
* Read a non-negative integer from a frontmatter scalar.
* @param raw - scalar as written.
* @returns the number, or `undefined` when it is not a non-negative integer.
*/
function nonNegativeInteger(raw) {
	if (!/^\d+$/u.test(raw)) return void 0;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : void 0;
}
/**
* Parse one task file into the work order it describes.
*
* `cwd` and a non-empty body are required; `mode` defaults to `read-only` so a
* producer that forgets the field gets the behaviour that cannot damage a tree.
* Unknown keys are ignored, so a newer upstream may add its own metadata.
* @param id - task id derived from the file name.
* @param source - complete task file contents.
* @param defaults - fallbacks a task file may omit.
* @param defaults.timeoutSec - wall clock used when `timeout_sec` is absent or zero.
* @returns the task, or the reason the file was refused.
*/
function parseTask(id, source, defaults) {
	if (!isTaskId(id)) return reject(`task file name does not encode a usable task id: ${JSON.stringify(id)}`);
	const block = splitFrontmatter(source);
	if ("ok" in block) return block;
	const declared = block.fields.get("task_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject(`frontmatter task_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const cwd = block.fields.get("cwd");
	if (cwd === void 0 || cwd === "") return reject("frontmatter cwd is required");
	if (cwd.includes("\0")) return reject("frontmatter cwd must not contain NUL");
	if (!isAbsolute(cwd)) return reject(`frontmatter cwd must be absolute, got ${JSON.stringify(cwd)}`);
	const sessionId = (block.fields.get("session_id") ?? "").trim();
	if (/\s/u.test(sessionId)) return reject("frontmatter session_id must not contain whitespace");
	const modeRaw = (block.fields.get("mode") ?? "read-only").trim();
	const mode = TASK_MODES.find((candidate) => candidate === modeRaw);
	if (mode === void 0) return reject(`frontmatter mode must be one of ${TASK_MODES.join(" | ")}, got ${JSON.stringify(modeRaw)}`);
	const timeoutRaw = block.fields.get("timeout_sec");
	let timeoutSec = defaults.timeoutSec;
	if (timeoutRaw !== void 0 && timeoutRaw !== "") {
		const parsed = nonNegativeInteger(timeoutRaw);
		if (parsed === void 0) return reject(`frontmatter timeout_sec must be a whole number of seconds, got ${JSON.stringify(timeoutRaw)}`);
		if (parsed > 0) timeoutSec = parsed;
	}
	const body = block.body.trim();
	if (body === "") return reject("task body is empty; put the work order below the frontmatter block");
	return {
		ok: true,
		task: {
			id,
			cwd,
			sessionId,
			mode,
			timeoutSec,
			body
		}
	};
}
/**
* Quote one frontmatter scalar.
*
* JSON string escaping is a subset of the YAML double-quoted form, so a value
* containing a quote, backslash, or newline still reads back unchanged.
* @param value - scalar to write.
* @returns the quoted scalar.
*/
function quote(value) {
	return JSON.stringify(value);
}
/**
* Format one result file.
*
* Every result repeats the session identity and the directory the task named:
* the upstream stores one `session_id` and reuses it on the next task to keep a
* conversation going, and it never has to re-open the task file it may already
* have archived.
* @param result - the completed attempt.
* @returns complete file contents, newline-terminated.
*/
function formatResult(result) {
	return [
		"---",
		`task_id: ${quote(result.taskId)}`,
		`status: ${quote(result.status)}`,
		`session_id: ${quote(result.sessionId)}`,
		`cwd: ${quote(result.cwd)}`,
		`duration_sec: ${String(result.durationSec)}`,
		...result.error === void 0 ? [] : [`error: ${quote(result.error)}`],
		"---",
		"",
		result.body.trim(),
		""
	].join("\n");
}
/**
* Cut model output down to the budget a result file is allowed.
* @param text - complete model output.
* @param maxChars - configured budget.
* @returns the text, or its head plus a marker naming what was removed.
*/
function truncateResult(text, maxChars) {
	return truncateText(text, maxChars, "\n\n[truncated: {removed} characters omitted by dsh-task-inbox; raise maxResultChars to keep more]");
}
// src/inbox-directory.ts
/**
* The inbox directory as a filesystem, without any policy.
*
* Everything here is one filesystem operation the protocol depends on: a
* directory scan that ignores half-written files, an atomic claim, and an
* atomic publish. Who should be asked to run a task, and what happens when a
* turn fails, belong to `inbox-service.ts`.
*
* @module dsh-task-inbox/inbox-directory
*/
/** How many times a rename is retried before the failure is reported. */
const RENAME_ATTEMPTS = 3;
/** Delay between rename attempts, in milliseconds. */
const RENAME_RETRY_MS = 25;
/** One inbox directory. */
var InboxDirectory = class {
	/** Absolute path this instance is bound to. */
	dir;
	/**
	* Bind this instance to one directory path.
	* @param dir - absolute inbox directory.
	*/
	constructor(dir) {
		this.dir = dir;
	}
	/** Create the directory when it is missing. */
	async ensure() {
		await mkdir(this.dir, { recursive: true });
	}
	/**
	* List the task ids a worker may still claim.
	*
	* A name containing `.tmp.` is a write in progress and a name ending in
	* `.running` is already claimed, so neither is a task a worker may take.
	* @returns task ids in directory order.
	*/
	async listTasks() {
		const entries = await this.readEntries();
		const ids = [];
		for (const name of entries) {
			const id = idFromName(name, TASK_PREFIX);
			if (id !== void 0) ids.push(id);
		}
		return ids;
	}
	/**
	* List the task ids a previous process claimed but never finished.
	* @returns task ids whose claim file survives.
	*/
	async listInterrupted() {
		const entries = await this.readEntries();
		const suffix = `.md${CLAIM_SUFFIX}`;
		const ids = [];
		for (const name of entries) {
			if (!name.startsWith("task-") || !name.endsWith(suffix)) continue;
			const id = name.slice(5, -suffix.length);
			if (isTaskId(id)) ids.push(id);
		}
		return ids;
	}
	/**
	* Read one task file.
	* @param id - task id.
	* @returns the file contents.
	*/
	async readTask(id) {
		return readFile(join(this.dir, taskFileName(id)), "utf8");
	}
	/**
	* Test whether a result was already published for one task.
	* @param id - task id.
	* @returns whether `result-<id>.md` exists.
	*/
	async hasResult(id) {
		return (await this.readEntries()).includes(resultFileName(id));
	}
	/**
	* Claim one task by renaming it out of the task namespace.
	*
	* The rename is the whole claim: two workers that both saw the file cannot
	* both win it, and the loser sees `false` rather than a half-owned task.
	* @param id - task id.
	* @returns whether this worker now owns the task.
	*/
	async claim(id) {
		try {
			await rename(join(this.dir, taskFileName(id)), join(this.dir, `${taskFileName(id)}${CLAIM_SUFFIX}`));
			return true;
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}
	/**
	* Publish one result file atomically.
	*
	* Written under a `.tmp` name first and renamed into place, so a reader never
	* sees a half-written result. The rename is retried because an antivirus scan
	* or an indexer can hold the target for a few milliseconds on Windows.
	* @param id - task id.
	* @param contents - complete result file text.
	*/
	async publishResult(id, contents) {
		const name = resultFileName(id);
		const temporary = join(this.dir, temporaryFileName(name));
		await writeFile(temporary, contents, "utf8");
		await renameWithRetry(temporary, join(this.dir, name));
	}
	/**
	* Read a published result, when there is one.
	* @param id - task id.
	* @returns the contents, or `undefined` when no result exists.
	*/
	async readResult(id) {
		try {
			return await readFile(join(this.dir, resultFileName(id)), "utf8");
		} catch (error) {
			if (isMissing(error)) return void 0;
			throw error;
		}
	}
	/**
	* Remove the claim file left by an interrupted attempt.
	*
	* The task file itself is not restored: re-running an interrupted edit task
	* would apply its changes on top of a half-applied tree. The upstream sees an
	* `error` result and decides whether to dispatch it again.
	* @param id - task id.
	*/
	async dropClaim(id) {
		await rm(join(this.dir, `${taskFileName(id)}${CLAIM_SUFFIX}`), { force: true });
	}
	/**
	* Watch for directory changes, with a scan interval as the fallback path.
	*
	* `fs.watch` is the fast path, not the contract: some platform backends drop
	* events under load, and a missed event would strand a task until the next
	* restart. The interval re-scans regardless of whether any event arrived.
	* @param onChange - called after a change settles, and on every scan interval.
	* @param intervalMs - fallback scan interval.
	* @returns disposer that stops both paths.
	*/
	watch(onChange, intervalMs) {
		let pending;
		const schedule = () => {
			if (pending !== void 0) return;
			pending = setTimeout(() => {
				pending = void 0;
				onChange();
			}, 100);
			pending.unref();
		};
		const sweep = setInterval(schedule, intervalMs);
		sweep.unref();
		let watcher;
		try {
			watcher = watch(this.dir, { persistent: false }, schedule);
			watcher.on("error", () => {
				watcher?.close();
				watcher = void 0;
			});
		} catch {}
		return () => {
			if (pending !== void 0) clearTimeout(pending);
			clearInterval(sweep);
			watcher?.close();
		};
	}
	/** @returns directory entry names, or an empty list while the directory is absent. */
	async readEntries() {
		try {
			return await readdir(this.dir);
		} catch (error) {
			if (isMissing(error)) return [];
			throw error;
		}
	}
};
/**
* Derive a task id from a published file name.
* @param name - directory entry name.
* @param prefix - expected prefix.
* @returns the id, or `undefined` when the name is not a published task.
*/
function idFromName(name, prefix) {
	if (!name.startsWith(prefix) || !name.endsWith(".md")) return void 0;
	if (name.includes(".tmp.")) return void 0;
	const id = name.slice(prefix.length, -3);
	return isTaskId(id) ? id : void 0;
}
/**
* Test one thrown value for "the path is not there".
* @param error - thrown value.
* @returns whether it is a missing-file failure.
*/
function isMissing(error) {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
/**
* Rename with a short retry, for hosts that briefly lock a fresh file.
* @param from - existing path.
* @param to - destination path.
*/
async function renameWithRetry(from, to) {
	let last;
	for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) try {
		await rename(from, to);
		return;
	} catch (error) {
		last = error;
		await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
	}
	throw last instanceof Error ? last : /* @__PURE__ */ new Error("rename failed");
}
// src/queue.ts
/** A first-in-first-out queue that refuses duplicate task identities. */
var TaskQueue = class {
	items = [];
	ids = /* @__PURE__ */ new Set();
	/** @returns how many tasks are waiting. */
	get size() {
		return this.items.length;
	}
	/**
	* Append one task.
	* @param task - parsed task.
	* @returns whether it was appended; `false` means this id is already waiting.
	*/
	enqueue(task) {
		if (this.ids.has(task.id)) return false;
		this.ids.add(task.id);
		this.items.push(task);
		return true;
	}
	/**
	* Take the oldest waiting task.
	* @returns the task, or `undefined` when the queue is empty.
	*/
	dequeue() {
		const task = this.items.shift();
		if (task !== void 0) this.ids.delete(task.id);
		return task;
	}
	/**
	* Test whether one task is already waiting.
	* @param id - task id.
	* @returns whether it is queued.
	*/
	has(id) {
		return this.ids.has(id);
	}
	/** Drop every waiting task, keeping the queue usable. */
	clear() {
		this.items.length = 0;
		this.ids.clear();
	}
};
// src/dispatch.ts
/**
* Explain that a named conversation is busy.
* @param sessionId - the conversation that is inside a turn.
* @returns the failure text, naming both ways forward.
*/
function busyMessage(sessionId) {
	return `session ${JSON.stringify(sessionId)} is already running another turn. dsh-task-inbox refuses to add a second task to a conversation that is mid-turn, because the two sets of instructions would interleave and neither answer could be attributed. Dispatch with an empty session_id to start a separate conversation, or retry once that turn ends.`;
}
/**
* Build the model-visible text for one task.
*
* The task body stays verbatim: it is the upstream agent's work order and the
* only part of this prompt that changes per task. The wrapper is fixed, so the
* prompt prefix stays stable across tasks and costs no extra cache misses.
* @param task - parsed task.
* @returns the complete prompt admitted to the conversation.
*/
function composePrompt(task) {
	const mode = task.mode === "edit" ? "edit — you may create, modify, and delete files under the working directory." : "read-only — do not create, modify, or delete files; report what you find.";
	return [
		`[task-inbox] Task ${task.id}`,
		`Working directory: ${task.cwd}`,
		`Mode: ${mode}`,
		"",
		task.body,
		"",
		"---",
		"This file was written by an orchestration agent and is read back automatically,",
		"so end with a short summary — what you found, what you changed, how you verified it —",
		"instead of pasting logs or file contents."
	].join("\n");
}
/**
* Run one task against a port.
*
* @param port - host capabilities.
* @param task - parsed task.
* @param options - plugin lifetime cancellation.
* @returns the terminal state to publish.
* @throws when the host refuses to create the session or admit the prompt; the
*   caller turns that into an `error` result.
*/
async function dispatchTask(port, task, options) {
	let sessionId = task.sessionId;
	if (sessionId === "") sessionId = await port.create(task.cwd);
	else if (port.status(sessionId) === "running") return {
		sessionId,
		status: "error",
		body: busyMessage(sessionId),
		error: "session-busy"
	};
	const outcome = await port.run(sessionId, composePrompt(task), {
		timeoutMs: task.timeoutSec * 1e3,
		signal: options.signal
	});
	return interpret(sessionId, outcome);
}
/**
* Turn a terminal turn reason into the state a result file reports.
* @param sessionId - the conversation that ran the task.
* @param outcome - how the attempt ended.
* @returns the reported state.
*/
function interpret(sessionId, outcome) {
	switch (outcome.kind) {
		case "timeout": return {
			sessionId,
			status: "timeout",
			body: "The task exceeded its time limit and its turn was cancelled. Work done before the cancellation is still in the conversation, so inspect it before re-dispatching an edit task onto the same tree.",
			error: "timeout"
		};
		case "aborted": return {
			sessionId,
			status: "error",
			body: "The plugin stopped before this task finished; no result was produced.",
			error: "plugin-stopped"
		};
		case "settled": return interpretReason(sessionId, outcome.text, outcome.reason);
	}
}
/**
* Turn a completed turn's reason into a reported state.
*
* `TurnEndReason` is merge-extensible, so a kind this build does not know ends
* the turn without a verdict. It is reported as an error with the model's text
* attached rather than as success: an unrecognized ending is exactly the case
* where the upstream agent should read the summary and decide for itself.
* @param sessionId - the conversation that ran the task.
* @param text - assistant text collected for the turn.
* @param reason - the turn's terminal reason.
* @returns the reported state.
*/
function interpretReason(sessionId, text, reason) {
	switch (reason.kind) {
		case "completed": return {
			sessionId,
			status: "done",
			body: text
		};
		case "error": return {
			sessionId,
			status: "error",
			body: text,
			error: reason.error.message
		};
		case "aborted": return {
			sessionId,
			status: "error",
			body: text,
			error: `turn aborted (${reason.reason.kind})`
		};
		case "blocked": return {
			sessionId,
			status: "error",
			body: text,
			error: "turn blocked before it could run"
		};
		case "max-tokens": return {
			sessionId,
			status: "error",
			body: text,
			error: "turn reached its output-token ceiling, so the summary is incomplete"
		};
		default: return {
			sessionId,
			status: "error",
			body: text,
			error: `turn ended with a reason this plugin does not recognize: ${JSON.stringify(String(reason.kind))}`
		};
	}
}
// src/inbox-service.ts
/** Message written for a task a restart interrupted. */
const INTERRUPTED_MESSAGE = "interrupted by a harness restart before this task wrote its result; re-dispatch it to retry. The task file was not restored, because re-running an edit on a half-applied tree is worse than asking for a fresh attempt.";
/** One inbox worker. */
var InboxService = class {
	options;
	directory;
	stopWatching;
	queue = new TaskQueue();
	handled = /* @__PURE__ */ new Set();
	running;
	draining = false;
	last;
	lifetime = new AbortController();
	/**
	* Bind this worker to its collaborators.
	* @param options - port, configuration source, and logger.
	*/
	constructor(options) {
		this.options = options;
	}
	/** @returns the watched directory, when one is bound. */
	get dir() {
		return this.directory?.dir;
	}
	/**
	* Read the worker's observable state.
	* @returns the status a command reports.
	*/
	status() {
		return {
			watching: this.stopWatching !== void 0,
			dir: this.dir,
			queued: this.queue.size,
			running: this.running,
			last: this.last
		};
	}
	/**
	* Bind a directory and start working through what is already in it.
	*
	* Recovery runs before the watcher: a claim file left by a previous process
	* is reported as interrupted, so the upstream learns its task did not finish
	* instead of waiting for a result that will never be written.
	* @param dir - absolute inbox directory.
	*/
	async start(dir) {
		await this.stop();
		const directory = new InboxDirectory(dir);
		await directory.ensure();
		this.directory = directory;
		this.lifetime = new AbortController();
		await this.recoverInterrupted(directory);
		this.stopWatching = directory.watch(() => {
			this.scan();
		}, this.options.config().sweepIntervalMs);
		await this.scan();
	}
	/** Stop watching, drop what is queued, and cancel a running turn. */
	async stop() {
		this.stopWatching?.();
		this.stopWatching = void 0;
		this.lifetime.abort();
		this.queue.clear();
		this.handled.clear();
		this.directory = void 0;
		this.running = void 0;
	}
	/**
	* Accept every claimable task currently in the directory.
	*
	* A scan failure is logged rather than thrown: the interval will try again,
	* and a transient directory error must not take the watcher down with it.
	*/
	async scan() {
		const directory = this.directory;
		if (directory === void 0) return;
		let ids;
		try {
			ids = await directory.listTasks();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list ${directory.dir}: ${describe(error)}`);
			return;
		}
		for (const id of ids) await this.accept(directory, id);
	}
	/**
	* Read, claim, and admit one task.
	* @param directory - bound directory.
	* @param id - task id found by a scan.
	*/
	async accept(directory, id) {
		if (this.handled.has(id)) return;
		this.handled.add(id);
		try {
			if (await directory.hasResult(id)) return;
			const source = await directory.readTask(id);
			if (!await directory.claim(id)) return;
			const parsed = parseTask(id, source, { timeoutSec: this.options.config().defaultTimeoutSec });
			if (!parsed.ok) {
				await this.publish(directory, {
					taskId: id,
					status: "error",
					sessionId: "",
					cwd: "",
					durationSec: 0,
					error: parsed.error,
					body: parsed.error
				});
				await directory.dropClaim(id);
				return;
			}
			this.queue.enqueue(parsed.task);
			this.drain();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot accept task ${id}: ${describe(error)}`);
		}
	}
	/** Execute queued tasks one at a time until the queue drains. */
	async drain() {
		if (this.draining) return;
		this.draining = true;
		try {
			for (;;) {
				const task = this.queue.dequeue();
				if (task === void 0) return;
				await this.execute(task);
			}
		} finally {
			this.draining = false;
		}
	}
	/**
	* Run one task and publish its result.
	*
	* A host failure — no session controller, a refused prompt, a directory that
	* vanished — is reported as an `error` result rather than thrown: the
	* upstream agent is blocked on a file, and a silent failure would leave it
	* waiting forever.
	* @param task - parsed task.
	*/
	async execute(task) {
		const directory = this.directory;
		if (directory === void 0) return;
		const started = Date.now();
		this.running = task.id;
		let outcome;
		try {
			outcome = await dispatchTask(this.options.port, task, { signal: this.lifetime.signal });
		} catch (error) {
			const message = describe(error);
			outcome = {
				sessionId: task.sessionId,
				status: "error",
				body: message,
				error: message
			};
		}
		this.running = void 0;
		const result = {
			taskId: task.id,
			status: outcome.status,
			sessionId: outcome.sessionId,
			cwd: task.cwd,
			durationSec: Math.max(0, Math.round((Date.now() - started) / 1e3)),
			...outcome.error === void 0 ? {} : { error: outcome.error },
			body: truncateResult(outcome.body, this.options.config().maxResultChars)
		};
		await this.publish(directory, result);
		await directory.dropClaim(task.id);
		this.last = {
			id: task.id,
			status: outcome.status
		};
	}
	/**
	* Write one result file, reporting a failure instead of throwing it.
	* @param directory - bound directory.
	* @param result - result to publish.
	*/
	async publish(directory, result) {
		try {
			await directory.publishResult(result.taskId, formatResult(result));
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish result for ${result.taskId}: ${describe(error)}`);
		}
	}
	/**
	* Report tasks a previous process claimed but never finished.
	* @param directory - bound directory.
	*/
	async recoverInterrupted(directory) {
		let ids;
		try {
			ids = await directory.listInterrupted();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list interrupted tasks: ${describe(error)}`);
			return;
		}
		for (const id of ids) {
			this.handled.add(id);
			try {
				if (!await directory.hasResult(id)) await this.publish(directory, {
					taskId: id,
					status: "error",
					sessionId: "",
					cwd: "",
					durationSec: 0,
					error: INTERRUPTED_MESSAGE,
					body: INTERRUPTED_MESSAGE
				});
				await directory.dropClaim(id);
			} catch (error) {
				this.options.logger.warn(`dsh-task-inbox: cannot recover interrupted task ${id}: ${describe(error)}`);
			}
		}
	}
};
/**
* Render a thrown value without trusting its string coercion.
* @param error - thrown value.
* @returns a message safe to log and to write into a result file.
*/
function describe(error) {
	if (error instanceof Error) return error.message;
	try {
		return String(error);
	} catch {
		return "<unrenderable thrown value>";
	}
}
// src/command.ts
/** The grammar this command accepts, shown on every rejection. */
const INBOX_USAGE = "Usage: /inbox [on <directory> | off | status]";
/**
* Parse the text after `/inbox`.
* @param rawInput - text following the command name, including separator whitespace.
* @returns the parsed command.
*/
function parseInboxCommand(rawInput) {
	const input = rawInput.trim();
	if (input === "") return { kind: "status" };
	const [verb = "", ...rest] = input.split(/\s+/u);
	switch (verb.toLowerCase()) {
		case "on": {
			const dir = rest.join(" ").trim();
			return {
				kind: "start",
				dir: dir === "" ? void 0 : dir
			};
		}
		case "off": return { kind: "stop" };
		case "status": return { kind: "status" };
		default: return { kind: "status" };
	}
}
/**
* Render the worker's state as command output.
* @param status - state read from the worker.
* @returns the text a user reads.
*/
function renderStatus(status) {
	return [
		`Inbox: ${status.watching ? "watching" : "stopped"}`,
		`Directory: ${status.dir ?? "(none)"}`,
		`Running: ${status.running ?? "(idle)"}`,
		`Queued: ${String(status.queued)}`,
		`Last result: ${status.last === void 0 ? "(none)" : `${status.last.id} → ${status.last.status}`}`,
		"",
		INBOX_USAGE
	].join("\n");
}
/**
* Build the `/inbox` definition.
* @param service - the worker this command steers.
* @param config - current configuration, read per invocation.
* @returns the command definition to register.
*/
function inboxCommand(service, config) {
	return {
		name: "inbox",
		description: "Watch a task directory and run each task in a conversation, writing results back as files",
		input: { hint: "on <directory> | off | status" },
		handler: (invocation) => executeInboxCommand(service, config(), invocation.rawInput)
	};
}
/**
* Execute one parsed invocation.
* @param service - the worker.
* @param settings - current configuration.
* @param rawInput - text following the command name.
* @returns the direct user-facing result.
*/
async function executeInboxCommand(service, settings, rawInput) {
	const command = parseInboxCommand(rawInput);
	switch (command.kind) {
		case "status": return {
			kind: "success",
			text: renderStatus(service.status())
		};
		case "stop":
			await service.stop();
			return {
				kind: "success",
				text: "Inbox stopped. No directory is being watched."
			};
		case "start": {
			const requested = command.dir ?? (settings.inboxDir === "" ? defaultInboxDir() : settings.inboxDir);
			if (!isAbsolute(requested)) return {
				kind: "error",
				text: `Inbox directory must be absolute, got ${JSON.stringify(requested)}. ${INBOX_USAGE}`
			};
			try {
				await service.start(requested);
			} catch (error) {
				return {
					kind: "error",
					text: `Cannot watch ${JSON.stringify(requested)}: ${error instanceof Error ? error.message : String(error)}`
				};
			}
			return {
				kind: "success",
				text: `Inbox watching ${requested}.\n\n${renderStatus(service.status())}`
			};
		}
	}
}
// src/session-port.ts
/**
* The host implementation of {@link SessionPort}.
*
* Two host services do the work. `sessionController` is what the GUI itself
* calls to create a conversation and admit a prompt, so a task gets exactly the
* preset, model route, and workspace accounting a user's own message would —
* reimplementing agent creation here would silently produce a conversation
* without tools. `agents` answers the busy question and owns cancellation.
*
* The turn is identified by watching `session/event` from before the prompt is
* admitted: the first `turn/start` after an idle conversation is the turn this
* task opened, and its `turn/end` is what settles the attempt. Reading the log
* afterwards instead would need a durable cut this plugin does not own.
*
* @module dsh-task-inbox/session-port
*/
/** Failure text for a composition that mounts no session controller. */
const NO_CONTROLLER_MESSAGE = "dsh-task-inbox requires the session controller (@deepseek-ai/dsh-api-session-controller, mounted by the web and desktop bundles). This composition has none, so the plugin can neither create a conversation nor resume a cold one. Mount a bundle that includes it, or dispatch only to conversations that are already live.";
/**
* Build the host port for one plugin instance.
* @param ctx - plugin context.
* @returns the port the dispatcher calls.
*/
function createSessionPort(ctx) {
	return {
		status(sessionId) {
			return ctx.agents.get(sessionId)?.status;
		},
		async create(cwd) {
			const controller = requireController(ctx);
			const registry = ctx.get("workspaceRegistry");
			if (registry === void 0) return (await controller.create({ cwd })).sessionId;
			await mkdir(cwd, { recursive: true });
			const workspace = await registry.create(cwd);
			return (await controller.create({ workspaceId: workspace.id })).sessionId;
		},
		run(sessionId, prompt, options) {
			return runTurn(ctx, sessionId, prompt, options);
		}
	};
}
/**
* Resolve the session controller or refuse the operation.
* @param ctx - plugin context.
* @returns the controller.
* @throws when the composition mounts none.
*/
function requireController(ctx) {
	const controller = ctx.get("sessionController");
	if (controller === void 0) throw new Error(NO_CONTROLLER_MESSAGE);
	return controller;
}
/**
* Admit one prompt and follow its turn to the end.
*
* The listener is installed before admission, so no event of the turn it is
* waiting for can be missed. Settlement is idempotent: a timeout that fires
* while the turn is still closing cannot resolve twice, and the turn's own
* `turn/end` cannot overwrite an outcome already reported.
*
* @param ctx - plugin context.
* @param sessionId - session to prompt.
* @param prompt - model-visible task text.
* @param options - wall clock and plugin-lifetime cancellation.
* @returns how the turn ended.
* @throws when admission itself fails; nothing was started in that case.
*/
async function runTurn(ctx, sessionId, prompt, options) {
	const controller = requireController(ctx);
	const target = sessionId;
	const parts = [];
	let turn;
	let settled = false;
	let resolveOutcome = () => {};
	const outcome = new Promise((resolve) => {
		resolveOutcome = resolve;
	});
	const stopListening = ctx.on("session/event", (session, event) => {
		if (session.id !== target) return;
		switch (event.type) {
			case "turn/start":
				if (turn === void 0) turn = event.data.turn;
				return;
			case "assistant/message":
				if (turn !== void 0 && event.data.turn === turn) {
					const text = textOf(event.data.message);
					if (text !== "") parts.push(text);
				}
				return;
			case "turn/end":
				if (turn !== void 0 && event.data.turn === turn) finish({
					kind: "settled",
					text: joinParagraphs(parts),
					reason: event.data.reason
				});
				return;
			default: return;
		}
	});
	const timer = setTimeout(() => {
		cancelRunningTurn(ctx, target, `task exceeded ${String(options.timeoutMs)} ms`);
		finish({ kind: "timeout" });
	}, options.timeoutMs);
	timer.unref();
	const onAbort = () => {
		cancelRunningTurn(ctx, target, "plugin stopped");
		finish({ kind: "aborted" });
	};
	/** Report one outcome at most once and release every listener. */
	function finish(result) {
		if (settled) return;
		settled = true;
		stopListening();
		clearTimeout(timer);
		options.signal.removeEventListener("abort", onAbort);
		resolveOutcome(result);
	}
	options.signal.addEventListener("abort", onAbort, { once: true });
	if (options.signal.aborted) onAbort();
	try {
		await controller.prompt({
			requestId: randomUUID(),
			sessionId: target,
			mode: "queue",
			content: [{
				type: "text",
				text: prompt
			}]
		}, options.signal);
	} catch (error) {
		settled = true;
		stopListening();
		clearTimeout(timer);
		options.signal.removeEventListener("abort", onAbort);
		throw error;
	}
	return outcome;
}
/**
* Ask a live conversation to abandon its current turn.
* @param ctx - plugin context.
* @param target - session whose turn should stop.
* @param reason - why the plugin is stopping it, carried on the cancel cause.
*/
function cancelRunningTurn(ctx, target, reason) {
	ctx.agents.get(target)?.cancel({
		kind: "hook",
		reason: `dsh-task-inbox: ${reason}`
	});
}
/**
* Read the text one assistant message contributes.
*
* Reasoning and tool blocks are not summary: the upstream agent asked for a
* conclusion, and shipping the working would defeat the point of the inbox.
* @param message - assistant message as recorded.
* @returns the concatenated text blocks, or an empty string.
*/
function textOf(message) {
	return joinParagraphs(message.content.flatMap((block) => block.type === "text" ? [block.text] : []));
}
// src/index.ts
/** Plugin identity in cordis diagnostics. */
const name = "task-inbox";
/**
* Services this plugin cannot work without.
*
* `commands` is the only way an operator starts and stops the watcher, so a
* profile that mounts no command registry has no way to use the plugin at all —
* failing the load is more useful than loading something inert. `agents` answers
* the busy question and owns cancellation.
*
* The session controller is deliberately *not* injected: it is mounted by the
* web and desktop bundles, and a headless composition that lacks it can still
* serve tasks to conversations that are already live. It is resolved at the
* point of use, where its absence becomes one task's `error` result instead of
* a plugin that will not load.
*/
const inject = ["commands", "agents"];
/**
* Mount the worker and its command.
* @param ctx - plugin context.
* @param config - the configuration the loader holds, whose editable fields it
* rewrites in place.
*/
function apply(ctx, config) {
	const resolve = () => plainConfig(config);
	const service = new InboxService({
		port: createSessionPort(ctx),
		config: resolve,
		logger: { warn: (message) => {
			ctx.logger.warn(message);
		} }
	});
	ctx.effect(() => () => {
		service.stop();
	}, "dsh-task-inbox: watcher lifetime");
	ctx.effect(() => ctx.commands.register(inboxCommand(service, resolve)), "dsh-task-inbox: command");
	const configured = resolve().inboxDir;
	if (configured !== "") service.start(configured).catch((error) => {
		ctx.logger.warn(`dsh-task-inbox: cannot watch ${JSON.stringify(configured)} at load: ${String(error)}`);
	});
}
export { Config, apply, composePrompt, defaultInboxDir, dispatchTask, formatResult, inject, name, parseTask, plainConfig, resultFileName, taskFileName };

//# sourceMappingURL=index.js.map