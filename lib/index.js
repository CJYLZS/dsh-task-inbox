import z from "@deepseek-ai/schemastery";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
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
*
* The order — `DSH_INBOX_DIR`, then `$DSH_HOME/inbox`, then `~/.dsh/inbox` — is
* the one `skills/dsh-worker/scripts/dsh-inbox.mjs` resolves, so an operator who
* exports a variable once gets both sides of the protocol pointing at the same
* directory. A bare variable is used verbatim, like the client's `--dir`: this
* side never rewrites a path the other side composed.
* @param env - environment to read `DSH_INBOX_DIR` and `DSH_HOME` from.
* @returns the default inbox directory.
*/
function defaultInboxDir(env = process.env) {
	const named = env.DSH_INBOX_DIR?.trim();
	if (named !== void 0 && named !== "") return named;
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
		autoWatch: config.autoWatch.get(),
		archiveAfterHours: config.archiveAfterHours.get(),
		defaultTimeoutSec: config.defaultTimeoutSec.get(),
		maxResultChars: config.maxResultChars.get(),
		maxProgressChars: config.maxProgressChars.get(),
		sweepIntervalMs: config.sweepIntervalMs.get()
	};
}
/**
* Decide what to watch when the plugin loads.
*
* Three ways to ask for watching from the start: name a directory in
* `inboxDir`, set `autoWatch`, or export `DSH_INBOX_DIR`. All three resolve
* through {@link defaultInboxDir}, so the directory this side watches and the
* directory the client script writes into are the same by construction rather
* than by a second setting an operator has to keep in sync. A deployment that
* says none of them stays inert until `/inbox on`, which is what a harness that
* is not serving an upstream agent should do.
* @param settings - resolved configuration.
* @param env - environment to read `DSH_INBOX_DIR` from.
* @returns the directory to watch at load, or `undefined` to wait for a command.
*/
function startupInboxDir(settings, env = process.env) {
	if (settings.inboxDir !== "") return settings.inboxDir;
	const named = env.DSH_INBOX_DIR?.trim();
	if (settings.autoWatch || named !== void 0 && named !== "") return defaultInboxDir(env);
}
/**
* Schema for {@link InboxConfigInput}.
*
* The defaults describe a plugin that watches nothing until it is told where:
* an inbox directory that does not exist yet is not a deployment choice, so
* naming one — or setting `autoWatch` or `DSH_INBOX_DIR` — is what starts the
* watcher. Archiving is off by default too: moving a file the upstream has not
* read yet is worse than a directory that grows.
*/
const Config = z.object({
	inboxDir: z.string().default("").volatile(),
	autoWatch: z.boolean().default(false).volatile(),
	archiveAfterHours: z.natural().default(0).volatile(),
	defaultTimeoutSec: z.natural().min(1).default(300).volatile(),
	maxResultChars: z.natural().min(1).default(2e4).volatile(),
	maxProgressChars: z.natural().min(1).default(2e3).volatile(),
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
* One directory holds both directions and three channels: `task-<id>.md`
* written by the upstream with `result-<id>.md` written here, `query-<id>.md`
* written by the upstream with `answer-<id>.md` written here, and
* `cancel-<id>.md` written by the upstream with `cancel-ack-<id>.md` written
* here. This module owns every name and the task document; `query.ts` owns the
* query and answer documents, `cancel.ts` the cancel and acknowledgement
* documents. Every rule here is read by the other side, so none of it is
* configurable.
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
/** Prefix of a query file name. */
const QUERY_PREFIX = "query-";
/** Prefix of an answer file name. */
const ANSWER_PREFIX = "answer-";
/** Prefix of a cancel request file name. */
const CANCEL_PREFIX = "cancel-";
/** Prefix of a cancel acknowledgement file name. */
const CANCEL_ACK_PREFIX = "cancel-ack-";
/**
* Prefix a cancel id may not use.
*
* A cancel id becomes `cancel-<id>.md`, so an id starting with `ack-` would
* produce exactly the name of another request's acknowledgement. Refusing the
* id is cheaper than teaching every reader to disambiguate the two names, and
* listing the cancel channel filters the same fragment out.
*/
const RESERVED_CANCEL_ID_PREFIX = "ack-";
/**
* Subdirectory finished files are moved into.
*
* On the protocol side because both sides write it: the consumer archives what
* it has read, and this plugin archives what nobody has read by the configured
* age. Neither side may pick its own name for the same directory.
*/
const ARCHIVE_DIR_NAME = "archive";
/** Suffix the claim rename appends, so a claimed file no longer matches its published name. */
const CLAIM_SUFFIX = ".running";
/**
* The behaviours a task may ask for.
*
* A mode is not only a prompt directive: it also sets the sandbox mode of the
* session that runs the task, so the permission the model is told about and the
* permission the host enforces are the same fact. `read-only` is confined to
* reading, `edit` writes inside the session's workspace, and `full-access` may
* write anywhere the harness process itself can.
*/
const TASK_MODES = [
	"read-only",
	"edit",
	"full-access"
];
/** The three states a completed task reports. */
const RESULT_STATUSES = [
	"done",
	"error",
	"timeout"
];
/**
* Characters an id may contain.
*
* An id becomes part of a file name on both channels, so it is restricted to
* characters that are portable across filesystems and never spell a traversal.
* Leading `.` is excluded so an id can never produce a hidden file.
*/
const FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
/**
* Test whether one string can be used as a file-id fragment.
*
* Tasks, results, queries, and answers each interpolate an id into a file name,
* so they share one rule. A query id and a task id may be equal: the prefixes
* keep the four namespaces apart.
* @param id - candidate id, without a prefix or `.md` suffix.
* @returns whether the id is usable as a file-name fragment.
*/
function isFileId(id) {
	return FILE_ID_PATTERN.test(id) && !id.endsWith(".tmp") && !id.endsWith(".running");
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
* Build the file name a query arrives under.
* @param id - query id.
* @returns the file name inside the inbox directory.
*/
function queryFileName(id) {
	return `${QUERY_PREFIX}${id}.md`;
}
/**
* Build the file name an answer is published under.
* @param id - query id.
* @returns the file name inside the inbox directory.
*/
function answerFileName(id) {
	return `${ANSWER_PREFIX}${id}.md`;
}
/**
* Build the file name a cancel request arrives under.
* @param id - cancel id.
* @returns the file name inside the inbox directory.
*/
function cancelFileName(id) {
	return `${CANCEL_PREFIX}${id}.md`;
}
/**
* Build the file name a cancel acknowledgement is published under.
* @param id - cancel id.
* @returns the file name inside the inbox directory.
*/
function cancelAckFileName(id) {
	return `${CANCEL_ACK_PREFIX}${id}.md`;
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
function reject$2(message) {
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
* @param subject - noun used in the failure message, so a rejected query does
*   not blame a task file.
* @returns the fields and body, or a failure message.
*/
function splitFrontmatter(source, subject = "task") {
	const text = source.startsWith("﻿") ? source.slice(1) : source;
	const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
	if (match === null) return reject$2(`${subject} file must start with a YAML frontmatter block delimited by "---" lines`);
	const fields = /* @__PURE__ */ new Map();
	for (const line of (match[1] ?? "").split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const colon = trimmed.indexOf(":");
		if (colon <= 0) return reject$2(`frontmatter line is not "key: value": ${JSON.stringify(trimmed)}`);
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
*
* Shared by every document that counts something — a timeout, a duration, a
* number of progress samples — so one rule decides what counts as a number in
* this protocol.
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
	if (!isFileId(id)) return reject$2(`task file name does not encode a usable task id: ${JSON.stringify(id)}`);
	const block = splitFrontmatter(source);
	if ("ok" in block) return block;
	const declared = block.fields.get("task_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject$2(`frontmatter task_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const cwd = block.fields.get("cwd");
	if (cwd === void 0 || cwd === "") return reject$2("frontmatter cwd is required");
	if (cwd.includes("\0")) return reject$2("frontmatter cwd must not contain NUL");
	if (!isAbsolute(cwd)) return reject$2(`frontmatter cwd must be absolute, got ${JSON.stringify(cwd)}`);
	const sessionId = (block.fields.get("session_id") ?? "").trim();
	if (/\s/u.test(sessionId)) return reject$2("frontmatter session_id must not contain whitespace");
	const modeRaw = (block.fields.get("mode") ?? "read-only").trim();
	const mode = TASK_MODES.find((candidate) => candidate === modeRaw);
	if (mode === void 0) return reject$2(`frontmatter mode must be one of ${TASK_MODES.join(" | ")}, got ${JSON.stringify(modeRaw)}`);
	const timeoutRaw = block.fields.get("timeout_sec");
	let timeoutSec = defaults.timeoutSec;
	if (timeoutRaw !== void 0 && timeoutRaw !== "") {
		const parsed = nonNegativeInteger(timeoutRaw);
		if (parsed === void 0) return reject$2(`frontmatter timeout_sec must be a whole number of seconds, got ${JSON.stringify(timeoutRaw)}`);
		if (parsed > 0) timeoutSec = parsed;
	}
	const body = block.body.trim();
	if (body === "") return reject$2("task body is empty; put the work order below the frontmatter block");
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
function quoteScalar(value) {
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
		`task_id: ${quoteScalar(result.taskId)}`,
		`status: ${quoteScalar(result.status)}`,
		`session_id: ${quoteScalar(result.sessionId)}`,
		`cwd: ${quoteScalar(result.cwd)}`,
		`duration_sec: ${String(result.durationSec)}`,
		...result.error === void 0 ? [] : [`error: ${quoteScalar(result.error)}`],
		"---",
		"",
		result.body.trim(),
		""
	].join("\n");
}
/**
* Read one published result back into the facts it reported.
*
* A field this plugin always writes is required, and an unrecognized `status`
* refuses the file: a query that guessed would report a state the result never
* claimed. A file that fails here is still reported as published; only its
* fields are withheld.
* @param source - complete result file contents.
* @returns the reported facts, or `undefined` when the file is not a usable result.
*/
function parseResult(source) {
	const block = splitFrontmatter(source, "result");
	if ("ok" in block) return void 0;
	const status = RESULT_STATUSES.find((candidate) => candidate === block.fields.get("status"));
	if (status === void 0) return void 0;
	const sessionId = block.fields.get("session_id");
	const cwd = block.fields.get("cwd");
	const durationRaw = block.fields.get("duration_sec");
	if (sessionId === void 0 || cwd === void 0 || durationRaw === void 0) return void 0;
	const durationSec = nonNegativeInteger(durationRaw);
	if (durationSec === void 0) return void 0;
	const error = block.fields.get("error");
	return {
		status,
		sessionId,
		cwd,
		durationSec,
		...error === void 0 || error === "" ? {} : { error },
		body: block.body.trim()
	};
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
		return this.publishedIds(TASK_PREFIX);
	}
	/**
	* List the query ids waiting to be answered.
	* @returns query ids in directory order.
	*/
	async listQueries() {
		return this.publishedIds(QUERY_PREFIX);
	}
	/**
	* List the task ids a previous process claimed but never finished.
	* @returns task ids whose claim file survives.
	*/
	async listInterrupted() {
		return this.claimedIds(TASK_PREFIX);
	}
	/**
	* List the query ids a previous process claimed but never answered.
	* @returns query ids whose claim file survives.
	*/
	async listClaimedQueries() {
		return this.claimedIds(QUERY_PREFIX);
	}
	/**
	* List the cancel ids waiting to be acted on.
	*
	* A cancel acknowledgement shares the `cancel-` prefix, so its ids are
	* filtered out: without that, an acknowledgement would be read as a request
	* to cancel a task named `ack-…`.
	* @returns cancel ids in directory order.
	*/
	async listCancels() {
		return (await this.publishedIds(CANCEL_PREFIX)).filter((id) => !id.startsWith(RESERVED_CANCEL_ID_PREFIX));
	}
	/**
	* List the cancel ids a previous process claimed but never acknowledged.
	* @returns cancel ids whose claim file survives.
	*/
	async listClaimedCancels() {
		return (await this.claimedIds(CANCEL_PREFIX)).filter((id) => !id.startsWith(RESERVED_CANCEL_ID_PREFIX));
	}
	/**
	* Read one task file.
	* @param id - task id.
	* @returns the file contents.
	*/
	async readTask(id) {
		return this.readNamed(taskFileName(id));
	}
	/**
	* Read one claimed query file.
	*
	* Recovery reads the claim rather than the published name, because the claim
	* rename is what moved the query here and the upstream may have stopped
	* watching for its own file once it saw it disappear.
	* @param id - query id.
	* @returns the file contents.
	*/
	async readClaimedQuery(id) {
		return this.readNamed(claimedName(queryFileName(id)));
	}
	/**
	* Read one claimed cancel request.
	* @param id - cancel id.
	* @returns the file contents.
	*/
	async readClaimedCancel(id) {
		return this.readNamed(claimedName(cancelFileName(id)));
	}
	/**
	* Test whether a result was already published for one task.
	* @param id - task id.
	* @returns whether `result-<id>.md` exists.
	*/
	async hasResult(id) {
		return this.hasNamed(resultFileName(id));
	}
	/**
	* Test whether an answer was already published for one query.
	* @param id - query id.
	* @returns whether `answer-<id>.md` exists.
	*/
	async hasAnswer(id) {
		return this.hasNamed(answerFileName(id));
	}
	/**
	* Test whether an acknowledgement was already published for one cancel.
	* @param id - cancel id.
	* @returns whether `cancel-ack-<id>.md` exists.
	*/
	async hasCancelAck(id) {
		return this.hasNamed(cancelAckFileName(id));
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
		return this.claimNamed(taskFileName(id));
	}
	/**
	* Claim one query by renaming it out of the query namespace.
	* @param id - query id.
	* @returns whether this worker now owns the query.
	*/
	async claimQuery(id) {
		return this.claimNamed(queryFileName(id));
	}
	/**
	* Claim one cancel request by renaming it out of its namespace.
	* @param id - cancel id.
	* @returns whether this worker now owns the request.
	*/
	async claimCancel(id) {
		return this.claimNamed(cancelFileName(id));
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
		await this.publishNamed(resultFileName(id), contents);
	}
	/**
	* Publish one answer file atomically.
	* @param id - query id.
	* @param contents - complete answer file text.
	*/
	async publishAnswer(id, contents) {
		await this.publishNamed(answerFileName(id), contents);
	}
	/**
	* Publish one cancel acknowledgement atomically.
	* @param id - cancel id.
	* @param contents - complete acknowledgement file text.
	*/
	async publishCancelAck(id, contents) {
		await this.publishNamed(cancelAckFileName(id), contents);
	}
	/**
	* Read a published result, when there is one.
	* @param id - task id.
	* @returns the contents, or `undefined` when no result exists.
	*/
	async readResult(id) {
		try {
			return await this.readNamed(resultFileName(id));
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
		await this.dropClaimNamed(taskFileName(id));
	}
	/**
	* Remove the claim file left by an interrupted answer.
	* @param id - query id.
	*/
	async dropQueryClaim(id) {
		await this.dropClaimNamed(queryFileName(id));
	}
	/**
	* Remove the claim file left by an interrupted cancel acknowledgement.
	* @param id - cancel id.
	*/
	async dropCancelClaim(id) {
		await this.dropClaimNamed(cancelFileName(id));
	}
	/**
	* Move finished files nobody has read into `archive/YYYY-MM/`, by age.
	*
	* Only terminal products move: a result, an answer, an acknowledgement. Every
	* input file stays where the protocol put it, because an unread request is
	* work not yet done, and a `.running` claim belongs to a worker that may still
	* be executing it. The caller decides when this is safe; this method only
	* refuses to move a file younger than `olderThanMs`.
	* @param olderThanMs - age at which a finished file is archived.
	* @param now - clock to compare modification times against.
	* @returns the entry names that moved.
	*/
	async archiveExpired(olderThanMs, now = Date.now()) {
		const entries = await this.readEntries();
		const moved = [];
		for (const name of entries) {
			if (!isArchivable(name)) continue;
			const source = join(this.dir, name);
			let writtenAt;
			try {
				const info = await stat(source);
				if (!info.isFile()) continue;
				writtenAt = info.mtimeMs;
			} catch (error) {
				if (isMissing(error)) continue;
				throw error;
			}
			if (now - writtenAt <= olderThanMs) continue;
			const monthDir = join(this.dir, ARCHIVE_DIR_NAME, monthOf(writtenAt));
			try {
				await mkdir(monthDir, { recursive: true });
				await renameWithRetry(source, join(monthDir, name));
				moved.push(name);
			} catch (error) {
				if (!isMissing(error)) throw error;
			}
		}
		return moved;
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
	/**
	* List the ids of one published channel.
	* @param prefix - channel prefix, such as `task-`.
	* @returns ids in directory order.
	*/
	async publishedIds(prefix) {
		const entries = await this.readEntries();
		const ids = [];
		for (const name of entries) {
			const id = idFromName(name, prefix);
			if (id !== void 0) ids.push(id);
		}
		return ids;
	}
	/**
	* List the ids of one channel whose claim file survives.
	* @param prefix - channel prefix, such as `task-`.
	* @returns ids in directory order.
	*/
	async claimedIds(prefix) {
		const entries = await this.readEntries();
		const suffix = `.md${CLAIM_SUFFIX}`;
		const ids = [];
		for (const name of entries) {
			if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
			const id = name.slice(prefix.length, -suffix.length);
			if (isFileId(id)) ids.push(id);
		}
		return ids;
	}
	/**
	* Read one directory entry.
	* @param name - entry name.
	* @returns the contents.
	*/
	async readNamed(name) {
		return readFile(join(this.dir, name), "utf8");
	}
	/**
	* Test whether one directory entry exists.
	* @param name - entry name.
	* @returns whether it is there.
	*/
	async hasNamed(name) {
		return (await this.readEntries()).includes(name);
	}
	/**
	* Claim one published entry by renaming it out of its namespace.
	* @param name - published entry name.
	* @returns whether this worker won the rename.
	*/
	async claimNamed(name) {
		try {
			await rename(join(this.dir, name), join(this.dir, claimedName(name)));
			return true;
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}
	/**
	* Publish one entry atomically, under a `.tmp` name first.
	* @param name - final entry name.
	* @param contents - complete file text.
	*/
	async publishNamed(name, contents) {
		const temporary = join(this.dir, temporaryFileName(name));
		await writeFile(temporary, contents, "utf8");
		await renameWithRetry(temporary, join(this.dir, name));
	}
	/**
	* Remove one claim file.
	* @param name - claim file name.
	*/
	async dropClaimNamed(name) {
		await rm(join(this.dir, claimedName(name)), { force: true });
	}
};
/**
* Build the claim name of one published entry.
* @param name - published entry name.
* @returns the name the claim rename produces.
*/
function claimedName(name) {
	return `${name}${CLAIM_SUFFIX}`;
}
/**
* Test whether one entry is a finished product this plugin may archive.
* @param name - directory entry name.
* @returns whether it is a published result, answer, or acknowledgement.
*/
function isArchivable(name) {
	if (!name.endsWith(".md") || name.includes(".tmp.")) return false;
	const prefix = [
		RESULT_PREFIX,
		ANSWER_PREFIX,
		CANCEL_ACK_PREFIX
	].find((candidate) => name.startsWith(candidate));
	if (prefix === void 0) return false;
	return isFileId(name.slice(prefix.length, -3));
}
/**
* Build the archive bucket name one timestamp falls in.
* @param ms - modification time, in milliseconds since the epoch.
* @returns `YYYY-MM` in local time, which is what a human browsing the tree expects.
*/
function monthOf(ms) {
	const at = new Date(ms);
	return `${String(at.getFullYear())}-${String(at.getMonth() + 1).padStart(2, "0")}`;
}
/**
* Derive an id from one published file name.
* @param name - directory entry name.
* @param prefix - expected prefix.
* @returns the id, or `undefined` when the name is not a published entry.
*/
function idFromName(name, prefix) {
	if (!name.startsWith(prefix) || !name.endsWith(".md")) return void 0;
	if (name.includes(".tmp.")) return void 0;
	const id = name.slice(prefix.length, -3);
	return isFileId(id) ? id : void 0;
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
	/** @returns the waiting task ids, in arrival order. */
	waitingIds() {
		return this.items.map((task) => task.id);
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
	/**
	* Take one waiting task out of the queue by identity.
	*
	* Used by the cancel channel: a task that has not started cannot be stopped
	* any other way, and removing it here is what keeps it from running after the
	* upstream said it is no longer wanted.
	* @param id - task id.
	* @returns the task that was waiting, or `undefined` when it was not queued.
	*/
	remove(id) {
		const index = this.items.findIndex((task) => task.id === id);
		if (index < 0) return void 0;
		const [removed] = this.items.splice(index, 1);
		this.ids.delete(id);
		return removed;
	}
	/** Drop every waiting task, keeping the queue usable. */
	clear() {
		this.items.length = 0;
		this.ids.clear();
	}
};
// src/dispatch.ts
/**
* Abort reason that marks the plugin stopping.
*
* Every other value — including an `AbortError` from an `abort()` with no
* argument — reads as this one, because a stop the port did not ask for is the
* safe interpretation: it asks the upstream to dispatch again.
*/
const ABORT_PLUGIN_STOPPED = "plugin-stopped";
/**
* Abort reason that marks a cancelled task.
*
* The abort channel carries exactly one datum — the reason — so the port reads
* it to tell "the upstream no longer wants this" from "the plugin is stopping".
*/
const CANCELLED_ABORT = "cancelled";
/**
* Explain that a named conversation is busy.
* @param sessionId - the conversation that is inside a turn.
* @returns the failure text, naming both ways forward.
*/
function busyMessage(sessionId) {
	return `session ${JSON.stringify(sessionId)} is already running another turn. dsh-task-inbox refuses to add a second task to a conversation that is mid-turn, because the two sets of instructions would interleave and neither answer could be attributed. Dispatch with an empty session_id to start a separate conversation, or retry once that turn ends.`;
}
/**
* How each task mode is described to the model.
*
* The sentence states the permission, not a preference: the same mode also sets
* the session's sandbox mode, so a model that ignores it still cannot write
* beyond what the host allows. The wrapper stays fixed across tasks, which is
* what keeps the prompt prefix stable in the provider's cache.
*/
const MODE_INSTRUCTIONS = {
	"read-only": "read-only — do not create, modify, or delete files; report what you find.",
	edit: "edit — you may create, modify, and delete files under the working directory.",
	"full-access": "full-access — you may create, modify, and delete files anywhere this machine allows, including outside the working directory; the user approved this task explicitly."
};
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
	return [
		`[task-inbox] Task ${task.id}`,
		`Working directory: ${task.cwd}`,
		`Mode: ${MODE_INSTRUCTIONS[task.mode]}`,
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
* @param options - plugin lifetime cancellation and the progress sink.
* @param options.signal - cancellation for this attempt.
* @param options.onProgress - sink for live progress facts.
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
	options.onProgress({
		kind: "session",
		sessionId
	});
	const outcome = await port.run(sessionId, composePrompt(task), {
		timeoutMs: task.timeoutSec * 1e3,
		mode: task.mode,
		signal: options.signal,
		onProgress: options.onProgress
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
		case "aborted": return outcome.cause === "cancelled" ? {
			sessionId,
			status: "error",
			body: "The upstream agent cancelled this task while it was running. Its turn was stopped where it stood, and files it had already changed were left as they are, so inspect the tree before re-dispatching an edit task onto it.",
			error: "cancelled"
		} : {
			sessionId,
			status: "error",
			body: "The plugin stopped before this task finished; no result was produced. Dispatch it again once the inbox is watching.",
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
// src/cancel.ts
/**
* The cancel request and its acknowledgement: the control channel.
*
* A query asks a question and is safe to repeat, so a query file that arrives
* twice is answered twice and nobody cares. Cancelling is not that kind of
* operation — it changes what the worker does — so it gets its own channel
* rather than a third query kind: `cancel-<id>.md` in, `cancel-ack-<id>.md`
* back. Keeping the two apart is what lets the query side promise that
* answering it never has a side effect.
*
* The acknowledgement repeats `worst_case_ms` for the same reason an answer
* does: it is the deadline after which the upstream should stop waiting for one.
* The body is JSON with the outcome, because the upstream branches on it.
*
* @module dsh-task-inbox/cancel
*/
/** Outcomes one cancel request can have. */
const CANCEL_OUTCOMES = [
	"cancelled_queued",
	"cancelling_running",
	"already_finished",
	"unknown"
];
/**
* Rejection with a message, used while parsing.
* @param message - actionable explanation.
* @returns the failure this module's callers write into an acknowledgement.
*/
function reject$1(message) {
	return {
		ok: false,
		error: message
	};
}
/**
* Parse one cancel request into the task it targets.
*
* `target` is the only required field: a cancel says which task to abandon, and
* the reason is for the human reading the result afterwards. The body is
* ignored, so an upstream may leave notes in the file it writes.
* @param id - cancel id derived from the file name.
* @param source - complete cancel file contents.
* @returns the request, or the reason the file was refused.
*/
function parseCancel(id, source) {
	if (!isFileId(id)) return reject$1(`cancel file name does not encode a usable cancel id: ${JSON.stringify(id)}`);
	if (id.startsWith("ack-")) return reject$1(`cancel id must not start with ${JSON.stringify(RESERVED_CANCEL_ID_PREFIX)}, because that name belongs to another request's acknowledgement`);
	const block = splitFrontmatter(source, "cancel");
	if ("ok" in block) return block;
	const declared = block.fields.get("cancel_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject$1(`frontmatter cancel_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const target = (block.fields.get("target") ?? "").trim();
	if (target === "") return reject$1("frontmatter target is required: name the task id to cancel");
	if (!isFileId(target)) return reject$1(`frontmatter target must be a task id, got ${JSON.stringify(target)}`);
	return {
		ok: true,
		cancel: {
			id,
			target,
			reason: (block.fields.get("reason") ?? "").trim()
		}
	};
}
/**
* Format one cancel acknowledgement.
*
* The frontmatter carries what a shell reader needs; the body carries the one
* field a program branches on. A refused request is still acknowledged, because
* silence leaves the upstream waiting for a file that will never appear.
* @param ack - the acknowledgement to write.
* @returns complete file contents, newline-terminated.
*/
function formatCancelAck(ack) {
	return [
		"---",
		`cancel_id: ${quoteScalar(ack.cancelId)}`,
		`target: ${quoteScalar(ack.target)}`,
		`ok: ${quoteScalar(ack.ok ? "true" : "false")}`,
		`worst_case_ms: ${String(ack.worstCaseMs)}`,
		...ack.error === void 0 ? [] : [`error: ${quoteScalar(ack.error)}`],
		"---",
		"",
		JSON.stringify({ outcome: ack.outcome }, null, 2),
		""
	].join("\n");
}
// src/progress.ts
/**
* What the running task is doing right now, kept in memory for `task` queries.
*
* A result file answers "what happened" and a `status` query answers "is the
* worker busy", but neither says whether the turn inside is progressing,
* stuck, or off on the wrong file. That is the one question an orchestrator
* cannot answer from the inbox alone, so this module keeps a small sample of
* what the model has said and which tools it has called.
*
* Three rules keep the sample cheap and safe. It never leaves this process's
* memory: nothing is written to disk and nothing is replayed. It records only
* assistant text — never reasoning, never tool arguments, never tool output,
* because a sample exists to show the *direction* of the work and tool traffic
* is both the bulkiest and the least trustworthy thing to forward. And every
* sample is capped twice, per entry and in total, so one long summary cannot
* turn a millisecond-scale query into a transcript dump.
*
* @module dsh-task-inbox/progress
*/
/**
* Samples the buffer keeps.
*
* Fifty is a memory bound, not a budget: the answer is capped separately, and
* an upstream asking for the default five still gets the newest five out of a
* history long enough to cover a turn that has been running for an hour.
*/
const PROGRESS_BUFFER_CAPACITY = 50;
/** Samples a `task` query returns when it asks for none. */
const PROGRESS_DEFAULT_LIMIT = 5;
/** Hard ceiling on `progress_limit`, whatever a query asks for. */
const PROGRESS_MAX_LIMIT = 20;
/**
* Characters one sample keeps.
*
* Sampled real turns: assistant text between tool calls is usually a one-line
* decision of 30–100 characters, while the long messages are end-of-turn
* summaries of 1–6 k characters whose first sentence still carries the verdict.
* Cutting at the head therefore keeps the useful part of both, and 300 covers a
* whole short message without letting a summary through whole.
*/
const PROGRESS_ENTRY_CHARS = 300;
/** Marker appended to a sample cut by the per-entry or total budget. */
const PROGRESS_CUT_MARKER = " …[+{removed} chars]";
/**
* The running task's progress, sampled as it happens.
*
* Owned by one attempt: the worker creates one when it starts a task and drops
* it when the result is published, so a later query can never read the previous
* task's progress as if it belonged to the current one.
*/
var ProgressBuffer = class {
	samples = [];
	startedAt;
	sessionId;
	toolCalls = 0;
	lastTool;
	lastActivityAt;
	/**
	* @param startedAt - when the task started, in epoch milliseconds.
	*/
	constructor(startedAt = Date.now()) {
		this.startedAt = startedAt;
		this.lastActivityAt = startedAt;
	}
	/**
	* Record one reported fact.
	*
	* Text is trimmed and an empty message is dropped: a message carrying only
	* tool calls contributes nothing an upstream could judge the work by, and
	* counting it as activity would make a stuck turn look alive.
	* @param event - what the port saw.
	*/
	record(event) {
		const kind = event.kind;
		switch (event.kind) {
			case "session":
				this.sessionId = event.sessionId;
				return;
			case "tool":
				this.toolCalls += 1;
				this.lastTool = event.name;
				this.touch(event.at);
				return;
			case "text": {
				const text = event.text.trim();
				if (text === "") return;
				this.touch(event.at);
				this.samples.push({
					at: event.at,
					text: truncateText(text, 300, PROGRESS_CUT_MARKER)
				});
				if (this.samples.length > 50) this.samples.shift();
				return;
			}
			default: throw new Error(`progress event kind ${JSON.stringify(kind)} has no handler`);
		}
	}
	/**
	* Read the progress block one answer reports.
	*
	* Newest samples win every budget: the window filters first, then the entry
	* limit and the character budget both drop from the oldest end, because the
	* recent end is what tells an upstream whether the turn is still moving.
	* @param options - entry limit, window, total budget, and observation time.
	* @returns the snapshot to embed in an answer.
	*/
	snapshot(options) {
		const now = options.now ?? Date.now();
		const windowMs = Math.max(0, options.windowSec) * 1e3;
		const eligible = windowMs === 0 ? this.samples : this.samples.filter((sample) => now - sample.at <= windowMs);
		const recent = [];
		let used = 0;
		for (let index = eligible.length - 1; index >= 0 && recent.length < options.limit; index -= 1) {
			const sample = eligible[index];
			if (sample === void 0) break;
			if (used + sample.text.length <= options.maxChars) {
				recent.push({
					at_sec: this.secondsSince(sample.at),
					text: sample.text
				});
				used += sample.text.length;
				continue;
			}
			if (recent.length === 0) {
				const cut = truncateText(sample.text, options.maxChars, PROGRESS_CUT_MARKER);
				recent.push({
					at_sec: this.secondsSince(sample.at),
					text: cut
				});
			}
			break;
		}
		recent.reverse();
		return {
			session_id: this.sessionId ?? null,
			elapsed_sec: this.secondsSince(now),
			last_activity_sec_ago: Math.max(0, Math.round((now - this.lastActivityAt) / 1e3)),
			tool_calls: this.toolCalls,
			last_tool: this.lastTool ?? null,
			window_sec: Math.max(0, options.windowSec),
			omitted_entries: eligible.length - recent.length,
			recent
		};
	}
	/**
	* Mark one observation as the latest sign of life.
	* @param at - observation time in epoch milliseconds.
	*/
	touch(at) {
		if (at > this.lastActivityAt) this.lastActivityAt = at;
	}
	/**
	* Convert an instant to whole seconds from the start of the task.
	* @param at - instant in epoch milliseconds.
	* @returns whole seconds, never negative.
	*/
	secondsSince(at) {
		return Math.max(0, Math.round((at - this.startedAt) / 1e3));
	}
};
// src/query.ts
/**
* The query and answer documents: the read-only half of the inbox.
*
* A task can only be observed by waiting for its result, which tells the
* upstream nothing when no result is ever written. A query closes that gap: the
* upstream writes `query-<id>.md`, and this plugin answers from its own state —
* no model, no conversation, nothing queued behind a running turn — so the
* answer arrives within one scan instead of within one task.
*
* Two consequences shape the format. Answers are JSON in the body, because the
* upstream parses them rather than reads them. And every answer repeats
* `worst_case_ms`: that number is the deadline after which the upstream should
* treat the query as failed, so the contract for giving up travels with the
* answer that is not coming.
*
* @module dsh-task-inbox/query
*/
/** The questions this plugin answers. */
const QUERY_KINDS = ["status", "task"];
/**
* Rejection with a message, used while parsing.
* @param message - actionable explanation.
* @returns the failure this module's callers write into an answer.
*/
function reject(message) {
	return {
		ok: false,
		error: message
	};
}
/**
* Parse one query file into the question it asks.
*
* `kind` is required: the payload differs per kind, and a default here would
* answer a question the upstream did not ask. A free-form body is ignored, so
* an upstream may leave notes in the file it writes.
*
* A `task` query may also narrow the progress block with `progress_limit` and
* `progress_window_sec`; both are optional, and both keep their defaults when a
* file written before they existed omits them.
* @param id - query id derived from the file name.
* @param source - complete query file contents.
* @returns the query, or the reason the file was refused.
*/
function parseQuery(id, source) {
	if (!isFileId(id)) return reject(`query file name does not encode a usable query id: ${JSON.stringify(id)}`);
	const block = splitFrontmatter(source, "query");
	if ("ok" in block) return block;
	const declared = block.fields.get("query_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject(`frontmatter query_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const kindRaw = (block.fields.get("kind") ?? "").trim();
	const kind = QUERY_KINDS.find((candidate) => candidate === kindRaw);
	if (kind === void 0) return reject(`frontmatter kind must be one of ${QUERY_KINDS.join(" | ")}, got ${JSON.stringify(kindRaw)}`);
	const target = (block.fields.get("target") ?? "").trim();
	if (kind === "task") {
		if (target === "") return reject("frontmatter target is required for a \"task\" query");
		if (!isFileId(target)) return reject(`frontmatter target must be a task id, got ${JSON.stringify(target)}`);
	}
	const limitRaw = block.fields.get("progress_limit");
	let progressLimit = 5;
	if (limitRaw !== void 0 && limitRaw !== "") {
		const parsed = nonNegativeInteger(limitRaw);
		if (parsed === void 0 || parsed === 0) return reject(`frontmatter progress_limit must be a positive whole number, got ${JSON.stringify(limitRaw)}`);
		progressLimit = Math.min(parsed, 20);
	}
	const windowRaw = block.fields.get("progress_window_sec");
	let progressWindowSec = 0;
	if (windowRaw !== void 0 && windowRaw !== "") {
		const parsed = nonNegativeInteger(windowRaw);
		if (parsed === void 0) return reject(`frontmatter progress_window_sec must be a whole number of seconds, got ${JSON.stringify(windowRaw)}`);
		progressWindowSec = parsed;
	}
	return {
		ok: true,
		query: {
			id,
			kind,
			target,
			progressLimit,
			progressWindowSec
		}
	};
}
/**
* Format one answer file.
*
* A rejected query still gets an answer carrying its reason: an upstream that
* graded the task wrong should read why, not wait for silence. The body is
* always one JSON object, so a parser needs no special case.
* @param answer - the answer to write.
* @returns complete file contents, newline-terminated.
*/
function formatAnswer(answer) {
	const failed = "error" in answer;
	const body = failed ? JSON.stringify({ error: answer.error }, null, 2) : JSON.stringify(answer.payload, null, 2);
	return [
		"---",
		`query_id: ${quoteScalar(answer.queryId)}`,
		`kind: ${quoteScalar(answer.kind)}`,
		`target: ${quoteScalar(answer.target)}`,
		`ok: ${quoteScalar(failed ? "false" : "true")}`,
		`worst_case_ms: ${String(answer.worstCaseMs)}`,
		...failed ? [`error: ${quoteScalar(answer.error)}`] : [],
		"---",
		"",
		body,
		""
	].join("\n");
}
// src/inbox-service.ts
/**
* Bound one query answer can take, in milliseconds.
*
* A scan is triggered either by `fs.watch` after the debounce or by the fallback
* interval, so a query waits at most one interval plus the debounce. The answer
* is then written under a `.tmp` name and renamed, which may spend the rename
* retry budget. The sum is the deadline an upstream should apply before calling
* a query failed: past it, the plugin is not watching the directory at all.
* @param sweepIntervalMs - configured fallback scan interval.
* @returns the worst case, in milliseconds.
*/
function answerBoundMs(sweepIntervalMs) {
	return sweepIntervalMs + 100 + 50;
}
/** Message written for a task the upstream cancelled before it started. */
const CANCELLED_BEFORE_START = "The upstream agent cancelled this task before it started; nothing ran and no conversation was opened. Dispatch it again if it is wanted after all.";
/** Message written for a task a restart interrupted. */
const INTERRUPTED_MESSAGE = "interrupted by a harness restart before this task wrote its result; re-dispatch it to retry. The task file was not restored, because re-running an edit on a half-applied tree is worse than asking for a fresh attempt.";
/**
* Derive the serial lane key for one task.
*
* Tasks naming the same `session_id` share a lane so they run one after another;
* tasks with an empty `session_id` open a brand new conversation, so each gets
* its own ephemeral lane and starts immediately without waiting on other tasks.
* @param task - parsed task.
* @returns lane key.
*/
function laneKey(task) {
	return task.sessionId === "" ? `ephemeral:${task.id}` : `session:${task.sessionId}`;
}
/** One inbox worker. */
var InboxService = class {
	options;
	directory;
	stopWatching;
	lanes = /* @__PURE__ */ new Map();
	handled = /* @__PURE__ */ new Set();
	runningTasks = /* @__PURE__ */ new Map();
	scanning = false;
	last;
	answeredQueries = 0;
	answeredCancels = 0;
	lastArchiveAt = 0;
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
		const runningIds = [...this.runningTasks.keys()];
		return {
			watching: this.stopWatching !== void 0,
			dir: this.dir,
			queuedIds: this.queuedIds(),
			running: runningIds[0],
			runningIds,
			last: this.last,
			answered: this.answeredQueries,
			cancels: this.answeredCancels,
			answerBoundMs: answerBoundMs(this.options.config().sweepIntervalMs)
		};
	}
	/**
	* Bind a directory and start working through what is already in it.
	*
	* Recovery runs before the watcher: a claim file left by a previous process
	* is reported as interrupted, so the upstream learns its task did not finish
	* instead of waiting for a result that will never be written. Queries left by
	* a previous process are answered by the first scan instead, because their
	* answer is a read that did not go stale.
	* @param dir - absolute inbox directory.
	*/
	async start(dir) {
		await this.stop();
		const directory = new InboxDirectory(dir);
		await directory.ensure();
		this.directory = directory;
		this.lifetime = new AbortController();
		this.lastArchiveAt = 0;
		await this.recoverInterrupted(directory);
		this.stopWatching = directory.watch(() => {
			this.scan();
		}, this.options.config().sweepIntervalMs);
		await this.scan();
		this.maybeArchive();
	}
	/** Stop watching, drop what is queued, and cancel all running turns. */
	async stop() {
		this.stopWatching?.();
		this.stopWatching = void 0;
		this.lifetime.abort();
		for (const lane of this.lanes.values()) lane.queue.clear();
		this.lanes.clear();
		this.handled.clear();
		this.directory = void 0;
		this.runningTasks.clear();
		this.answeredQueries = 0;
		this.answeredCancels = 0;
	}
	/**
	* Act on every cancel, answer every query, then accept every claimable task.
	*
	* The order is the order of urgency. A cancel decides what *not* to do, so it
	* runs before this scan can start a task the upstream just abandoned, and
	* before a query that would report a state about to change. Queries come next
	* so an answer never waits for a task that arrived in the same scan. A scan
	* failure is logged rather than thrown: the interval will try again, and a
	* transient directory error must not take the watcher down with it.
	*/
	async scan() {
		if (this.scanning) return;
		this.scanning = true;
		try {
			const directory = this.directory;
			if (directory === void 0) return;
			await this.answerCancels(directory);
			await this.answerQueries(directory);
			await this.acceptTasks(directory);
			this.maybeArchive();
		} finally {
			this.scanning = false;
		}
	}
	/**
	* Move finished files nobody has read into `archive/YYYY-MM/`.
	*
	* Runs on its own schedule rather than inline with every scan, and only when
	* `archiveAfterHours` is set. A file that moves here stops answering a `task`
	* query, because that query reads the result file: archiving trades a stale
	* answer for a directory that does not grow without bound.
	* @returns how many files moved.
	*/
	async archiveExpired() {
		const directory = this.directory;
		const hours = this.options.config().archiveAfterHours;
		if (directory === void 0 || hours <= 0) return 0;
		try {
			return (await directory.archiveExpired(hours * 36e5)).length;
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot archive finished files in ${directory.dir}: ${describe(error)}`);
			return 0;
		}
	}
	/** Run an archive sweep when the configured age and the sweep interval allow one. */
	maybeArchive() {
		if (this.options.config().archiveAfterHours <= 0) return;
		const now = Date.now();
		if (now - this.lastArchiveAt < 6e5) return;
		this.lastArchiveAt = now;
		this.archiveExpired();
	}
	/**
	* Accept every published task file.
	* @param directory - bound directory.
	*/
	async acceptTasks(directory) {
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
	* Act on every cancel request the directory holds.
	*
	* Claimed requests come first for the same reason as queries: a claim file is
	* this worker's own leftover from an acknowledgement that did not finish, and
	* acting on a cancel twice is harmless — the second look finds the task gone.
	* @param directory - bound directory.
	*/
	async answerCancels(directory) {
		let claimed = [];
		try {
			claimed = await directory.listClaimedCancels();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list claimed cancels in ${directory.dir}: ${describe(error)}`);
		}
		for (const id of claimed) await this.cancelClaimed(directory, id);
		let published = [];
		try {
			published = await directory.listCancels();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list cancels in ${directory.dir}: ${describe(error)}`);
			return;
		}
		for (const id of published) {
			try {
				if (await directory.hasCancelAck(id)) continue;
				if (!await directory.claimCancel(id)) continue;
			} catch (error) {
				this.options.logger.warn(`dsh-task-inbox: cannot take cancel ${id}: ${describe(error)}`);
				continue;
			}
			await this.cancelClaimed(directory, id);
		}
	}
	/**
	* Act on one claimed cancel request and release its claim.
	*
	* The claim is released only once the acknowledgement is on disk, so a failed
	* write is retried by the next scan. Until then the upstream keeps waiting for
	* a file it has a deadline for — which is the failure mode it can act on.
	* @param directory - bound directory.
	* @param id - cancel id.
	*/
	async cancelClaimed(directory, id) {
		let source;
		try {
			source = await directory.readClaimedCancel(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot read cancel ${id}: ${describe(error)}`);
			return;
		}
		const ack = await this.cancelFor(directory, id, source);
		try {
			await directory.publishCancelAck(id, formatCancelAck(ack));
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish the acknowledgement for ${id}: ${describe(error)}`);
			return;
		}
		this.answeredCancels += 1;
		try {
			await directory.dropCancelClaim(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`);
		}
	}
	/**
	* Build one acknowledgement, turning an internal failure into a refusal the
	* upstream can read instead of a file that never arrives.
	* @param directory - bound directory.
	* @param id - cancel id.
	* @param source - complete request file contents.
	* @returns the acknowledgement to write.
	*/
	async cancelFor(directory, id, source) {
		const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs);
		const parsed = parseCancel(id, source);
		if (!parsed.ok) return {
			cancelId: id,
			target: "",
			ok: false,
			outcome: "unknown",
			worstCaseMs,
			error: parsed.error
		};
		try {
			return await this.applyCancel(directory, parsed.cancel, worstCaseMs);
		} catch (error) {
			return {
				cancelId: id,
				target: parsed.cancel.target,
				ok: false,
				outcome: "unknown",
				worstCaseMs,
				error: `cannot cancel this task: ${describe(error)}`
			};
		}
	}
	/**
	* Stop one task, or report that there is nothing to stop.
	*
	* The three real cases are mutually exclusive and each leaves the upstream
	* with something different to do: a queued task becomes a published result
	* immediately, a running one gets its turn cancelled and reports through the
	* ordinary result path, and a finished one is left alone because overwriting a
	* result the upstream may already have read would be worse than doing nothing.
	* @param directory - bound directory.
	* @param cancel - the request.
	* @param worstCaseMs - deadline to repeat in the acknowledgement.
	* @returns the acknowledgement to write.
	*/
	async applyCancel(directory, cancel, worstCaseMs) {
		const base = {
			cancelId: cancel.id,
			target: cancel.target,
			worstCaseMs
		};
		const removed = this.removeQueued(cancel.target);
		if (removed !== void 0) {
			const written = await this.publishCancelled(directory, removed, cancel.reason);
			return {
				...base,
				ok: written,
				outcome: "cancelled_queued",
				...written ? {} : { error: "the task was taken out of the queue but its result could not be written; it will be reported as interrupted the next time the inbox starts" }
			};
		}
		const attempt = this.runningTasks.get(cancel.target);
		if (attempt !== void 0) {
			attempt.cancelReason = cancel.reason;
			attempt.abort.abort(CANCELLED_ABORT);
			return {
				...base,
				ok: true,
				outcome: "cancelling_running"
			};
		}
		if (await directory.hasResult(cancel.target)) return {
			...base,
			ok: true,
			outcome: "already_finished"
		};
		const unstarted = await this.claimUnstarted(directory, cancel.target);
		if (unstarted !== void 0) {
			const parsed = parseTask(cancel.target, unstarted, { timeoutSec: this.options.config().defaultTimeoutSec });
			const task = parsed.ok ? parsed.task : {
				id: cancel.target,
				cwd: "",
				sessionId: "",
				mode: "read-only",
				timeoutSec: 0,
				body: ""
			};
			const written = await this.publishCancelled(directory, task, cancel.reason);
			return {
				...base,
				ok: written,
				outcome: "cancelled_queued",
				...written ? {} : { error: "the task was claimed but its result could not be written; it will be reported as interrupted the next time the inbox starts" }
			};
		}
		return {
			...base,
			ok: true,
			outcome: "unknown"
		};
	}
	/**
	* Take a published task nobody has admitted yet.
	*
	* A task file written but not scanned is cancellable, and the claim rename is
	* what makes that safe: a task claimed here cannot be admitted afterwards,
	* because no worker lists it any more. Losing the rename means someone else
	* owns it, which turns the cancel into a question about them — answered by the
	* branches above on the next scan.
	* @param directory - bound directory.
	* @param id - task id named by the request.
	* @returns the task file contents when this worker won the claim, otherwise
	*   `undefined`.
	*/
	async claimUnstarted(directory, id) {
		let source;
		try {
			source = await directory.readTask(id);
		} catch {
			return;
		}
		return await directory.claim(id) ? source : void 0;
	}
	/**
	* Publish the result of a task that will never run.
	*
	* Used both for a task taken out of the queue and for one claimed out of the
	* directory before admission; in either case the upstream asked for it to be
	* abandoned, and what it needs back is the same file.
	* @param directory - bound directory.
	* @param task - the task that will not run.
	* @param reason - the upstream's own explanation, repeated in the body.
	* @returns whether the result reached the directory.
	*/
	async publishCancelled(directory, task, reason) {
		if (!await this.publish(directory, {
			taskId: task.id,
			status: "error",
			sessionId: task.sessionId,
			cwd: task.cwd,
			durationSec: 0,
			error: "cancelled",
			body: withCancelReason(CANCELLED_BEFORE_START, reason)
		})) return false;
		this.last = {
			id: task.id,
			status: "error"
		};
		try {
			await directory.dropClaim(task.id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${task.id}: ${describe(error)}`);
		}
		return true;
	}
	/**
	* Answer every query the directory holds.
	*
	* Claimed queries are answered first: a claim file is this worker's own
	* leftover from a write that did not finish, and unlike a task, re-reading the
	* state it asked about is exactly what the upstream still wants.
	* @param directory - bound directory.
	*/
	async answerQueries(directory) {
		let claimed = [];
		try {
			claimed = await directory.listClaimedQueries();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list claimed queries in ${directory.dir}: ${describe(error)}`);
		}
		for (const id of claimed) await this.answerClaimed(directory, id);
		let published = [];
		try {
			published = await directory.listQueries();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list queries in ${directory.dir}: ${describe(error)}`);
			return;
		}
		for (const id of published) {
			try {
				if (await directory.hasAnswer(id)) continue;
				if (!await directory.claimQuery(id)) continue;
			} catch (error) {
				this.options.logger.warn(`dsh-task-inbox: cannot take query ${id}: ${describe(error)}`);
				continue;
			}
			await this.answerClaimed(directory, id);
		}
	}
	/**
	* Answer one claimed query and release its claim.
	*
	* A failed write keeps the claim on purpose: the next scan finds the query
	* again and retries, which is what makes an answer eventual rather than
	* best-effort. The claim is only released once the answer is on disk.
	* @param directory - bound directory.
	* @param id - query id.
	*/
	async answerClaimed(directory, id) {
		let source;
		try {
			source = await directory.readClaimedQuery(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot read query ${id}: ${describe(error)}`);
			return;
		}
		try {
			if (await directory.hasAnswer(id)) {
				await directory.dropQueryClaim(id);
				return;
			}
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot inspect the answer for ${id}: ${describe(error)}`);
			return;
		}
		const answer = await this.answerFor(directory, id, source);
		try {
			await directory.publishAnswer(id, formatAnswer(answer));
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish the answer for ${id}: ${describe(error)}`);
			return;
		}
		this.answeredQueries += 1;
		try {
			await directory.dropQueryClaim(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`);
		}
	}
	/**
	* Build one answer, turning an internal failure into a refusal the upstream
	* can read instead of an answer that never arrives.
	* @param directory - bound directory.
	* @param id - query id.
	* @param source - complete query file contents.
	* @returns the answer to write.
	*/
	async answerFor(directory, id, source) {
		const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs);
		const parsed = parseQuery(id, source);
		if (!parsed.ok) return {
			queryId: id,
			kind: "",
			target: "",
			worstCaseMs,
			error: parsed.error
		};
		const query = parsed.query;
		try {
			switch (query.kind) {
				case "status": return {
					queryId: id,
					kind: query.kind,
					target: "",
					worstCaseMs,
					payload: this.statusPayload()
				};
				case "task": return {
					queryId: id,
					kind: query.kind,
					target: query.target,
					worstCaseMs,
					payload: await this.taskPayload(directory, query)
				};
				default: throw new Error(`query kind ${JSON.stringify(String(query.kind))} has no answer`);
			}
		} catch (error) {
			return {
				queryId: id,
				kind: query.kind,
				target: query.target,
				worstCaseMs,
				error: `cannot answer this query: ${describe(error)}`
			};
		}
	}
	/** @returns the state a `status` query reports. */
	statusPayload() {
		const status = this.status();
		return {
			dir: status.dir ?? null,
			running: status.running ?? null,
			...status.runningIds.length > 1 ? { running_ids: status.runningIds } : {},
			queued: status.queuedIds,
			last: status.last === void 0 ? null : {
				id: status.last.id,
				status: status.last.status
			}
		};
	}
	/**
	* Read where one task stands.
	*
	* The answer order is the lifecycle order: a task this worker is holding is
	* `running` even while its result is being written, then a published result
	* makes it `finished`, and everything this worker never saw is `unknown` —
	* which is the signal that a dispatch was lost and should be sent again.
	*
	* Only a running task carries progress, and it is read from memory: the
	* buffer belongs to the attempt, so a finished task cannot report the progress
	* of the one that replaced it.
	* @param directory - bound directory.
	* @param query - the `task` query, whose target and progress parameters are read.
	* @returns the reported state.
	* @throws when the result file exists but cannot be read.
	*/
	async taskPayload(directory, query) {
		const target = query.target;
		const attempt = this.runningTasks.get(target);
		if (attempt !== void 0) return {
			state: "running",
			result: null,
			body: "",
			progress: this.progressSnapshot(attempt.progress, query)
		};
		if (this.hasQueued(target)) return {
			state: "queued",
			result: null,
			body: ""
		};
		const text = await directory.readResult(target);
		if (text === void 0) return {
			state: "unknown",
			result: null,
			body: ""
		};
		const published = parseResult(text);
		if (published === void 0) return {
			state: "finished",
			result: null,
			body: truncateResult(text.trim(), this.options.config().maxResultChars)
		};
		return {
			state: "finished",
			result: {
				status: published.status,
				session_id: published.sessionId,
				cwd: published.cwd,
				duration_sec: published.durationSec,
				error: published.error ?? null
			},
			body: truncateResult(published.body, this.options.config().maxResultChars)
		};
	}
	/**
	* Read the running attempt's progress through the query's own limits.
	*
	* The character budget is a deployment setting and the entry limit and window
	* are the query's; neither can grow the answer past what the configuration
	* allows, because the total budget is applied last and drops the oldest
	* samples first.
	* @param progress - the attempt's in-memory progress buffer.
	* @param query - the `task` query that asked.
	* @returns the block to report.
	*/
	progressSnapshot(progress, query) {
		return progress.snapshot({
			limit: query.progressLimit,
			windowSec: query.progressWindowSec,
			maxChars: this.options.config().maxProgressChars
		});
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
			this.enqueueAndDrain(parsed.task);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot accept task ${id}: ${describe(error)}`);
		}
	}
	/**
	* Place one task onto its session lane and start draining that lane.
	* @param task - parsed task.
	*/
	enqueueAndDrain(task) {
		const key = laneKey(task);
		let lane = this.lanes.get(key);
		if (lane === void 0) {
			lane = {
				queue: new TaskQueue(),
				draining: false
			};
			this.lanes.set(key, lane);
		}
		lane.queue.enqueue(task);
		this.drainLane(key, lane);
	}
	/** @returns waiting task ids across all lanes. */
	queuedIds() {
		const ids = [];
		for (const lane of this.lanes.values()) ids.push(...lane.queue.waitingIds());
		return ids;
	}
	/** @returns whether one task id is waiting in any lane. */
	hasQueued(id) {
		for (const lane of this.lanes.values()) if (lane.queue.has(id)) return true;
		return false;
	}
	/**
	* Remove one waiting task from whichever lane holds it.
	* @param id - task id.
	* @returns the removed task, or `undefined` when it was not queued.
	*/
	removeQueued(id) {
		for (const [key, lane] of this.lanes) {
			const removed = lane.queue.remove(id);
			if (removed !== void 0) {
				if (!lane.draining && lane.queue.size === 0) this.lanes.delete(key);
				return removed;
			}
		}
	}
	/**
	* Execute queued tasks in one lane serially until that lane drains.
	* @param key - lane key.
	* @param lane - lane state.
	*/
	async drainLane(key, lane) {
		if (lane.draining) return;
		lane.draining = true;
		try {
			for (;;) {
				const task = lane.queue.dequeue();
				if (task === void 0) return;
				await this.execute(task);
			}
		} finally {
			lane.draining = false;
			if (lane.queue.size === 0 && this.lanes.get(key) === lane) this.lanes.delete(key);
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
		const taskAbort = new AbortController();
		const releaseAbort = forwardAbort(this.lifetime.signal, taskAbort);
		const attempt = {
			task,
			abort: taskAbort,
			progress: new ProgressBuffer(started),
			cancelReason: void 0
		};
		this.runningTasks.set(task.id, attempt);
		let outcome;
		try {
			outcome = await dispatchTask(this.options.port, task, {
				signal: taskAbort.signal,
				onProgress: (event) => {
					attempt.progress.record(event);
				}
			});
		} catch (error) {
			const message = describe(error);
			outcome = {
				sessionId: task.sessionId,
				status: "error",
				body: message,
				error: message
			};
		}
		const result = {
			taskId: task.id,
			status: outcome.status,
			sessionId: outcome.sessionId,
			cwd: task.cwd,
			durationSec: Math.max(0, Math.round((Date.now() - started) / 1e3)),
			...outcome.error === void 0 ? {} : { error: outcome.error },
			body: truncateResult(outcome.error === "cancelled" ? withCancelReason(outcome.body, attempt.cancelReason) : outcome.body, this.options.config().maxResultChars)
		};
		try {
			await this.publish(directory, result);
			await directory.dropClaim(task.id);
			this.last = {
				id: task.id,
				status: outcome.status
			};
		} finally {
			releaseAbort();
			if (this.runningTasks.get(task.id) === attempt) this.runningTasks.delete(task.id);
		}
	}
	/**
	* Write one result file, reporting a failure instead of throwing it.
	* @param directory - bound directory.
	* @param result - result to publish.
	* @returns whether the result reached the directory.
	*/
	async publish(directory, result) {
		try {
			await directory.publishResult(result.taskId, formatResult(result));
			return true;
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish result for ${result.taskId}: ${describe(error)}`);
			return false;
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
* Forward the plugin's lifetime abort into one task's controller.
*
* A composite signal would be shorter, but it cannot answer the question the
* port actually asks — *why* did this attempt end — and `AbortSignal.any` leaves
* a listener on the long-lived lifetime signal for every task ever run. An
* explicit listener does one thing and is released when the task settles.
* @param lifetime - the plugin's own signal.
* @param task - controller owned by this task.
* @returns disposer to call when the task settles.
*/
function forwardAbort(lifetime, task) {
	if (lifetime.aborted) {
		task.abort(ABORT_PLUGIN_STOPPED);
		return () => {};
	}
	const forward = () => {
		task.abort(ABORT_PLUGIN_STOPPED);
	};
	lifetime.addEventListener("abort", forward, { once: true });
	return () => {
		lifetime.removeEventListener("abort", forward);
	};
}
/**
* Repeat the upstream's own explanation under a cancellation body.
*
* Both cancellation paths — dequeued before it started, and stopped mid-turn —
* write fixed prose that says what the state means, and the one thing that
* makes it specific is the reason the request carried. Appending it keeps the
* fixed part intact while answering "why did this stop" where a human looks.
* @param body - fixed cancellation text.
* @param reason - the request's `reason`; empty or absent when it gave none.
* @returns the body, with the reason below it when there is one.
*/
function withCancelReason(body, reason) {
	if (reason === void 0 || reason === "") return body;
	return `${body}\n\nReason: ${reason}`;
}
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
	const running = status.runningIds.length > 0 ? status.runningIds.join(", ") : "(idle)";
	return [
		`Inbox: ${status.watching ? "watching" : "stopped"}`,
		`Directory: ${status.dir ?? "(none)"}`,
		`Running: ${running}`,
		`Queued: ${String(status.queuedIds.length)}`,
		`Last result: ${status.last === void 0 ? "(none)" : `${status.last.id} → ${status.last.status}`}`,
		`Queries answered: ${String(status.answered)}`,
		`Cancels acknowledged: ${String(status.cancels)}`,
		`Query answer bound: ${String(status.answerBoundMs)} ms`,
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
* The same listener feeds the progress sink: assistant text and tool names go
* to `options.onProgress` as they are seen, and nothing else does. Keeping the
* sampling here rather than in the worker is what makes it free — the events
* are already in hand, so a `task` query costs no extra read of the session log.
*
* @module dsh-task-inbox/session-port
*/
/** Failure text for a composition that mounts no session controller. */
const NO_CONTROLLER_MESSAGE = "dsh-task-inbox requires the session controller (@deepseek-ai/dsh-api-session-controller, mounted by the web and desktop bundles). This composition has none, so the plugin can neither create a conversation nor resume a cold one. Mount a bundle that includes it, or dispatch only to conversations that are already live.";
/**
* The sandbox mode each task mode runs under.
*
* `read-only` keeps the session unable to write anything, `edit` confines it to
* the workspace the session was created in, and `full-access` removes that
* boundary. There is no switch around this: the mode the task names is the mode
* the session gets.
*/
const SANDBOX_MODES = {
	"read-only": "read-only",
	edit: "workspace-write",
	"full-access": "danger-full-access"
};
/**
* Read the sandbox mode a task mode maps onto.
* @param mode - behaviour the task asked for.
* @returns the sandbox mode its session runs under.
*/
function sandboxModeFor(mode) {
	return SANDBOX_MODES[mode];
}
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
					if (text !== "") {
						parts.push(text);
						options.onProgress({
							kind: "text",
							at: Date.now(),
							text
						});
					}
				}
				return;
			case "tool/call":
				if (turn !== void 0 && event.data.turn === turn) options.onProgress({
					kind: "tool",
					at: Date.now(),
					name: event.data.name
				});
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
		const cause = options.signal.reason === "cancelled" ? "cancelled" : "plugin-stopped";
		cancelRunningTurn(ctx, target, cause === "cancelled" ? "cancelled by the upstream agent" : "plugin stopped");
		finish({
			kind: "aborted",
			cause
		});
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
		await applySandboxMode(ctx, controller, target, sandboxModeFor(options.mode));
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
* Record the sandbox mode the next turn runs under.
*
* The mode is a durable session event, not a process setting: the host reads it
* from that session's own log, so a cold conversation is resumed first and the
* event lands in the log of the session that will run the turn. A live agent is
* used directly — resolving one is a no-op for it, but it may be the very agent
* this dispatch created and the controller has not published yet.
* @param ctx - plugin context.
* @param controller - host session controller, used to resume a cold session.
* @param target - session about to be prompted.
* @param mode - sandbox mode to record.
* @throws when a cold session cannot be resumed; the prompt would fail for the
*   same reason, and a turn admitted without the mode would break the contract.
*/
async function applySandboxMode(ctx, controller, target, mode) {
	const live = ctx.agents.get(target);
	if (live !== void 0) {
		live.session.append("sandbox/mode", { mode });
		return;
	}
	const resolved = await controller.resolveAgent(target);
	if ("error" in resolved) throw new Error(`dsh-task-inbox could not resume session ${JSON.stringify(target)} to set its sandbox mode: ${resolved.error.message}`);
	resolved.agent.session.append("sandbox/mode", { mode });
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
	const dir = startupInboxDir(resolve());
	if (dir !== void 0) service.start(dir).catch((error) => {
		ctx.logger.warn(`dsh-task-inbox: cannot watch ${JSON.stringify(dir)} at load: ${String(error)}`);
	});
}
export { ARCHIVE_DIR_NAME, CANCEL_OUTCOMES, Config, PROGRESS_BUFFER_CAPACITY, PROGRESS_DEFAULT_LIMIT, PROGRESS_ENTRY_CHARS, PROGRESS_MAX_LIMIT, ProgressBuffer, answerBoundMs, answerFileName, apply, cancelAckFileName, cancelFileName, composePrompt, defaultInboxDir, dispatchTask, formatAnswer, formatCancelAck, formatResult, inject, isFileId, name, parseCancel, parseQuery, parseResult, parseTask, plainConfig, queryFileName, resultFileName, startupInboxDir, taskFileName };

//# sourceMappingURL=index.js.map