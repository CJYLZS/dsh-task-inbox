import z from "@deepseek-ai/schemastery";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { watch } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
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
		forwardApprovals: config.forwardApprovals.get(),
		forwardQuestions: config.forwardQuestions.get(),
		maxResultChars: config.maxResultChars.get(),
		maxProgressChars: config.maxProgressChars.get(),
		sweepIntervalMs: config.sweepIntervalMs.get()
	};
}
/**
* Decide what to watch when the plugin loads.
*
* Watching starts three ways: `autoWatch` (on unless a deployment turns it
* off), a directory named in `inboxDir`, or an exported `DSH_INBOX_DIR`. All
* three resolve through {@link defaultInboxDir}, so the directory this side
* watches and the directory the client script writes into are the same by
* construction rather than by a second setting an operator has to keep in sync.
* A deployment that sets `autoWatch: false` and names neither stays inert until
* `/inbox on`, which is what a harness that is not serving an upstream agent
* should do.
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
* The defaults describe a worker that is already listening when it loads:
* `autoWatch` is on, so the default inbox becomes the rendezvous without anyone
* typing a command, and a restart is invisible to the upstream. A deployment
* that is not serving an upstream agent turns that off with `autoWatch: false`
* while naming no `inboxDir` and exporting no `DSH_INBOX_DIR`, which keeps the
* plugin inert until `/inbox on`. Archiving is off by default: moving a file the
* upstream has not read yet is worse than a directory that grows.
*/
const Config = z.object({
	inboxDir: z.string().default("").volatile(),
	autoWatch: z.boolean().default(true).volatile(),
	archiveAfterHours: z.natural().default(0).volatile(),
	forwardApprovals: z.boolean().default(true).volatile(),
	forwardQuestions: z.boolean().default(true).volatile(),
	maxResultChars: z.natural().min(1).default(2e4).volatile(),
	maxProgressChars: z.natural().min(1).default(2e3).volatile(),
	sweepIntervalMs: z.natural().min(50).default(1e3).volatile()
});
// src/measure.ts
/**
* Read a measurement out of one `contextPressure` projection.
*
* `projectedTokens` is preferred because it follows the surface, including a
* compaction; `pressureTokens` is only the fallback for a projection that has
* no repriced figure yet.
* @param projection - projection value, when the host served one.
* @returns the measurement, or `undefined` when the projection has no numbers.
*/
function measurementFromProjection(projection) {
	if (projection === void 0) return void 0;
	const contextTokens = projection.projectedTokens ?? projection.pressureTokens;
	const contextWindow = projection.contextWindow;
	if (contextTokens === void 0) return contextWindow === void 0 ? void 0 : { contextWindow };
	return {
		contextTokens,
		...contextWindow === void 0 ? {} : { contextWindow }
	};
}
/**
* Read a measurement out of one live token-meter measurement.
* @param measurement - meter output for the session.
* @param contextWindow - routed capacity, when known.
* @returns the measurement.
*/
function measurementFromMeter(measurement, contextWindow) {
	return {
		contextTokens: measurement.totalTokens,
		...contextWindow === void 0 ? {} : { contextWindow }
	};
}
/**
* Compute how full a context window is, as a three-decimal fraction.
*
* Rounded rather than raw because the value travels through a file and a JSON
* answer, where `0.10000000000000002` would be noise. Absent inputs, or a
* window that is not a positive number, yield `undefined` instead of a guess:
* a ratio without a denominator would be a fabricated fact.
* @param contextTokens - next-request estimate, when known.
* @param contextWindow - routed capacity, when known.
* @returns the fraction, or `undefined` when it cannot be computed.
*/
function contextRatio(contextTokens, contextWindow) {
	if (contextTokens === void 0 || contextWindow === void 0 || contextWindow <= 0) return void 0;
	return Math.round(contextTokens / contextWindow * 1e3) / 1e3;
}
/**
* Read one exact session's `contextPressure` projection without waking it.
*
* The observation is released before returning, so no lease outlives the read.
* @param ctx - plugin context carrying the optional `sessionQuery` service.
* @param sessionId - durable session identity.
* @param signal - cancellation for the read.
* @returns the measurement, or `undefined` when the projection is unavailable.
*/
async function readProjectionMeasurement(ctx, sessionId, signal) {
	const query = ctx.get("sessionQuery");
	if (query === void 0) return void 0;
	let observation;
	try {
		observation = await query.observeSession(sessionId, {
			projectionMode: "all",
			...signal === void 0 ? {} : { signal }
		});
	} catch {
		return;
	}
	try {
		return measurementFromProjection(observation.projections?.values.contextPressure);
	} finally {
		observation[Symbol.dispose]();
	}
}
/**
* Read the context level of one session, projection first.
*
* The live meter is only consulted when the projection yields no figure and a
* resident Agent exists — the deployment has no `sessionQuery`, or its
* projection carried nothing yet. A cold session therefore reads without being
* woken, and a deployment with neither service gets no numbers at all.
* @param ctx - plugin context carrying the optional `sessionQuery` and `tokenMeter` services.
* @param sessionId - durable session identity.
* @param signal - cancellation for the projection read.
* @returns the measurement, or `undefined` when neither source has numbers.
*/
async function measureSession(ctx, sessionId, signal) {
	const projected = await readProjectionMeasurement(ctx, sessionId, signal);
	if (projected !== void 0 && projected.contextTokens !== void 0) return projected;
	return ctx.agents.get(sessionId) === void 0 ? projected : liveContextLevel(ctx, sessionId) ?? projected;
}
/**
* Read one live session's context level synchronously.
*
* Only the meter is consulted, because a projection read is a promise and this
* runs inside a `task` query, whose whole promise to the upstream is that it
* answers in milliseconds. No live Agent means no number: the caller omits the
* field rather than waking a conversation to measure it.
* @param ctx - plugin context carrying the optional `tokenMeter` service.
* @param sessionId - session identity.
* @returns the measurement, or `undefined` when the session is not live or has no meter.
*/
function liveContextLevel(ctx, sessionId) {
	const resident = ctx.agents.get(sessionId);
	if (resident === void 0) return void 0;
	const meter = ctx.get("tokenMeter");
	if (meter === void 0) return void 0;
	try {
		return measurementFromMeter(meter.measure(resident.session), meter.contextPressure(resident.session).contextWindow);
	} catch {
		return;
	}
}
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
/** Prefix of a pending approval request written by this plugin. */
const APPROVAL_PREFIX = "approval-";
/** Prefix of an approval decision written by the upstream agent. */
const APPROVAL_DECISION_PREFIX = "approval-decision-";
/** Prefix of an approval acknowledgement written by this plugin. */
const APPROVAL_ACK_PREFIX = "approval-ack-";
/** Prefix of a pending user-question request written by this plugin. */
const QUESTION_PREFIX = "question-";
/** Prefix of a question answer written by the upstream agent. */
const QUESTION_ANSWER_PREFIX = "question-answer-";
/** Prefix of a question acknowledgement written by this plugin. */
const QUESTION_ACK_PREFIX = "question-ack-";
/**
* Prefixes a question id may not use.
*
* A question id becomes `question-<id>.md`, so an id starting with `answer-` or
* `ack-` would produce exactly the name of an answer or an acknowledgement.
* Refusing the id is cheaper than teaching every reader to disambiguate the
* three names, and listing the pending channel filters the same fragments out.
*/
const RESERVED_QUESTION_ID_PREFIXES = ["answer-", "ack-"];
/**
* Prefixes an approval id may not use.
*
* An approval id becomes `approval-<id>.md`, so an id starting with `decision-`
* or `ack-` would produce exactly the name of a decision or an acknowledgement.
* Refusing the id is cheaper than teaching every reader to disambiguate the
* three names, and listing the pending channel filters the same fragments out.
*/
const RESERVED_APPROVAL_ID_PREFIXES = ["decision-", "ack-"];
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
/** The two states a completed task reports. */
const RESULT_STATUSES = ["done", "error"];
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
* Test whether one string is usable as an approval id.
*
* An approval id names three files — the request, the decision, and the
* acknowledgement — so it must be a file id and must not begin with the part of
* a name that belongs to the decision or the acknowledgement. The generated form
* is `${taskId}-${shortRandomHex}`, which always passes.
* @param id - candidate approval id, without a prefix or `.md` suffix.
* @returns whether the id is usable.
*/
function isApprovalId(id) {
	if (!isFileId(id)) return false;
	return !RESERVED_APPROVAL_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}
/**
* Test whether one string is usable as a question id.
*
* A question id names three files — the request, the answer, and the
* acknowledgement — so it must be a file id and must not begin with the part of
* a name that belongs to the answer or the acknowledgement. The generated form
* is `${taskId}-${shortRandomHex}`, which always passes.
* @param id - candidate question id, without a prefix or `.md` suffix.
* @returns whether the id is usable.
*/
function isQuestionId(id) {
	if (!isFileId(id)) return false;
	return !RESERVED_QUESTION_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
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
* Build the file name a pending approval is published under.
* @param id - approval id.
* @returns the file name inside the inbox directory.
*/
function approvalFileName(id) {
	return `${APPROVAL_PREFIX}${id}.md`;
}
/**
* Build the file name a decision on one approval arrives under.
* @param id - approval id.
* @returns the file name inside the inbox directory.
*/
function approvalDecisionFileName(id) {
	return `${APPROVAL_DECISION_PREFIX}${id}.md`;
}
/**
* Build the file name an approval acknowledgement is published under.
* @param id - approval id.
* @returns the file name inside the inbox directory.
*/
function approvalAckFileName(id) {
	return `${APPROVAL_ACK_PREFIX}${id}.md`;
}
/**
* Build the file name a pending question is published under.
* @param id - question id.
* @returns the file name inside the inbox directory.
*/
function questionFileName(id) {
	return `${QUESTION_PREFIX}${id}.md`;
}
/**
* Build the file name an answer to one question arrives under.
* @param id - question id.
* @returns the file name inside the inbox directory.
*/
function questionAnswerFileName(id) {
	return `${QUESTION_ANSWER_PREFIX}${id}.md`;
}
/**
* Build the file name a question acknowledgement is published under.
* @param id - question id.
* @returns the file name inside the inbox directory.
*/
function questionAckFileName(id) {
	return `${QUESTION_ACK_PREFIX}${id}.md`;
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
function reject$4(message) {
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
	if (match === null) return reject$4(`${subject} file must start with a YAML frontmatter block delimited by "---" lines`);
	const fields = /* @__PURE__ */ new Map();
	for (const line of (match[1] ?? "").split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const colon = trimmed.indexOf(":");
		if (colon <= 0) return reject$4(`frontmatter line is not "key: value": ${JSON.stringify(trimmed)}`);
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
* Shared by every document that counts something — a duration, a number of
* progress samples — so one rule decides what counts as a number in this
* protocol.
* @param raw - scalar as written.
* @returns the number, or `undefined` when it is not a non-negative integer.
*/
function nonNegativeInteger(raw) {
	if (!/^\d+$/u.test(raw)) return void 0;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : void 0;
}
/**
* Read a non-negative decimal from a frontmatter scalar.
*
* Used by the one ratio field, which is a fraction rather than a count. The
* leading-digit requirement is what refuses `NaN`, `Infinity`, and exponent
* notation: this protocol writes a rounded plain decimal, so anything else is
* a hand edit that should not be trusted into an answer.
* @param raw - scalar as written.
* @returns the number, or `undefined` when it is not a non-negative decimal.
*/
function nonNegativeDecimal(raw) {
	if (!/^\d+(?:\.\d+)?$/u.test(raw)) return void 0;
	const value = Number(raw);
	return Number.isFinite(value) ? value : void 0;
}
/**
* Parse one task file into the work order it describes.
*
* `cwd` and a non-empty body are required; `mode` defaults to `read-only` so a
* producer that forgets the field gets the behaviour that cannot damage a tree,
* and `compact` defaults to `false` so a producer that predates it gets exactly
* the behaviour it had before. Unknown keys are ignored, so a newer upstream may
* add its own metadata — and an older one may still send `timeout_sec`, which
* this plugin no longer interprets: a task runs until its turn ends or the
* upstream cancels it.
* @param id - task id derived from the file name.
* @param source - complete task file contents.
* @returns the task, or the reason the file was refused.
*/
function parseTask(id, source) {
	if (!isFileId(id)) return reject$4(`task file name does not encode a usable task id: ${JSON.stringify(id)}`);
	const block = splitFrontmatter(source);
	if ("ok" in block) return block;
	const declared = block.fields.get("task_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject$4(`frontmatter task_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const cwd = block.fields.get("cwd");
	if (cwd === void 0 || cwd === "") return reject$4("frontmatter cwd is required");
	if (cwd.includes("\0")) return reject$4("frontmatter cwd must not contain NUL");
	if (!isAbsolute(cwd)) return reject$4(`frontmatter cwd must be absolute, got ${JSON.stringify(cwd)}`);
	const sessionId = (block.fields.get("session_id") ?? "").trim();
	if (/\s/u.test(sessionId)) return reject$4("frontmatter session_id must not contain whitespace");
	const modeRaw = (block.fields.get("mode") ?? "read-only").trim();
	const mode = TASK_MODES.find((candidate) => candidate === modeRaw);
	if (mode === void 0) return reject$4(`frontmatter mode must be one of ${TASK_MODES.join(" | ")}, got ${JSON.stringify(modeRaw)}`);
	const compactRaw = (block.fields.get("compact") ?? "false").trim();
	if (compactRaw !== "true" && compactRaw !== "false") return reject$4(`frontmatter compact must be true or false, got ${JSON.stringify(compactRaw)}`);
	const compact = compactRaw === "true";
	const body = block.body.trim();
	if (body === "") return reject$4("task body is empty; put the work order below the frontmatter block");
	return {
		ok: true,
		task: {
			id,
			cwd,
			sessionId,
			mode,
			compact,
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
*
* The context fields are optional on purpose. A composition with no measurement
* service writes none of them, so a result file stays byte for byte what an
* older reader expects; a reader that knows them gets the occupancy of the
* conversation it is about to continue, which is the number that decides
* whether the next dispatch should ask for a compaction.
* @param result - the completed attempt.
* @returns complete file contents, newline-terminated.
*/
function formatResult(result) {
	const ratio = result.contextRatio ?? contextRatio(result.contextTokens, result.contextWindow);
	return [
		"---",
		`task_id: ${quoteScalar(result.taskId)}`,
		`status: ${quoteScalar(result.status)}`,
		`session_id: ${quoteScalar(result.sessionId)}`,
		`cwd: ${quoteScalar(result.cwd)}`,
		`duration_sec: ${String(result.durationSec)}`,
		...result.error === void 0 ? [] : [`error: ${quoteScalar(result.error)}`],
		...result.contextTokens === void 0 ? [] : [`context_tokens: ${String(result.contextTokens)}`],
		...result.contextWindow === void 0 ? [] : [`context_window: ${String(result.contextWindow)}`],
		...ratio === void 0 ? [] : [`context_ratio: ${String(ratio)}`],
		...result.compacted === void 0 ? [] : [`compacted: ${quoteScalar(result.compacted ? "true" : "false")}`],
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
	const tokensRaw = block.fields.get("context_tokens");
	const windowRaw = block.fields.get("context_window");
	const ratioRaw = block.fields.get("context_ratio");
	const compactedRaw = block.fields.get("compacted");
	const contextTokens = tokensRaw === void 0 ? void 0 : nonNegativeInteger(tokensRaw);
	const contextWindow = windowRaw === void 0 ? void 0 : nonNegativeInteger(windowRaw);
	const storedRatio = (ratioRaw === void 0 ? void 0 : nonNegativeDecimal(ratioRaw)) ?? contextRatio(contextTokens, contextWindow);
	let compacted;
	if (compactedRaw === "true") compacted = true;
	else if (compactedRaw === "false") compacted = false;
	return {
		status,
		sessionId,
		cwd,
		durationSec,
		...error === void 0 || error === "" ? {} : { error },
		...contextTokens === void 0 ? {} : { contextTokens },
		...contextWindow === void 0 ? {} : { contextWindow },
		...storedRatio === void 0 ? {} : { contextRatio: storedRatio },
		...compacted === void 0 ? {} : { compacted },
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
	* List the approvals this plugin published that nobody has decided yet.
	*
	* The decision and acknowledgement names share the `approval-` prefix, so
	* their ids are filtered out: without that, a decision file would be read as
	* a pending request for an approval named `decision-…`.
	* @returns approval ids in directory order.
	*/
	async listApprovals() {
		return (await this.publishedIds(APPROVAL_PREFIX)).filter((id) => !RESERVED_APPROVAL_ID_PREFIXES.some((prefix) => id.startsWith(prefix)));
	}
	/**
	* List the questions this plugin published that nobody has answered yet.
	*
	* The answer and acknowledgement names share the `question-` prefix, so their
	* ids are filtered out: without that, an answer file would be read as a
	* pending request for a question named `answer-…`.
	* @returns question ids in directory order.
	*/
	async listQuestions() {
		return (await this.publishedIds(QUESTION_PREFIX)).filter((id) => !RESERVED_QUESTION_ID_PREFIXES.some((prefix) => id.startsWith(prefix)));
	}
	/**
	* List the question answers waiting to be applied.
	* @returns answer ids in directory order.
	*/
	async listQuestionAnswers() {
		return this.publishedIds(QUESTION_ANSWER_PREFIX);
	}
	/**
	* List the question ids a previous process claimed but never acknowledged.
	* @returns answer ids whose claim file survives.
	*/
	async listClaimedQuestionAnswers() {
		return this.claimedIds(QUESTION_ANSWER_PREFIX);
	}
	/**
	* List the approval decisions waiting to be applied.
	* @returns decision ids in directory order.
	*/
	async listApprovalDecisions() {
		return this.publishedIds(APPROVAL_DECISION_PREFIX);
	}
	/**
	* List the approval ids a previous process claimed but never acknowledged.
	* @returns decision ids whose claim file survives.
	*/
	async listClaimedApprovalDecisions() {
		return this.claimedIds(APPROVAL_DECISION_PREFIX);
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
	* Read one claimed approval decision.
	* @param id - approval id.
	* @returns the file contents.
	*/
	async readClaimedApprovalDecision(id) {
		return this.readNamed(claimedName(approvalDecisionFileName(id)));
	}
	/**
	* Read one claimed question answer.
	* @param id - question id.
	* @returns the file contents.
	*/
	async readClaimedQuestionAnswer(id) {
		return this.readNamed(claimedName(questionAnswerFileName(id)));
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
	* Test whether an acknowledgement was already published for one approval.
	* @param id - approval id.
	* @returns whether `approval-ack-<id>.md` exists.
	*/
	async hasApprovalAck(id) {
		return this.hasNamed(approvalAckFileName(id));
	}
	/**
	* Test whether an acknowledgement was already published for one question.
	* @param id - question id.
	* @returns whether `question-ack-<id>.md` exists.
	*/
	async hasQuestionAck(id) {
		return this.hasNamed(questionAckFileName(id));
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
	* Claim one approval decision by renaming it out of its namespace.
	* @param id - approval id.
	* @returns whether this worker now owns the decision.
	*/
	async claimApprovalDecision(id) {
		return this.claimNamed(approvalDecisionFileName(id));
	}
	/**
	* Claim one question answer by renaming it out of its namespace.
	* @param id - question id.
	* @returns whether this worker now owns the answer.
	*/
	async claimQuestionAnswer(id) {
		return this.claimNamed(questionAnswerFileName(id));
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
	* Publish one pending approval atomically.
	* @param id - approval id.
	* @param contents - complete request file text.
	*/
	async publishApproval(id, contents) {
		await this.publishNamed(approvalFileName(id), contents);
	}
	/**
	* Withdraw one pending approval.
	*
	* Missing is success: a decision may have raced the cancellation, and there
	* is nothing left to remove either way.
	* @param id - approval id.
	*/
	async dropApproval(id) {
		await rm(join(this.dir, approvalFileName(id)), { force: true });
	}
	/**
	* Publish one approval acknowledgement atomically.
	* @param id - approval id.
	* @param contents - complete acknowledgement file text.
	*/
	async publishApprovalAck(id, contents) {
		await this.publishNamed(approvalAckFileName(id), contents);
	}
	/**
	* Publish one pending question atomically.
	* @param id - question id.
	* @param contents - complete request file text.
	*/
	async publishQuestion(id, contents) {
		await this.publishNamed(questionFileName(id), contents);
	}
	/**
	* Withdraw one pending question.
	*
	* Missing is success: an answer may have raced the cancellation, and there is
	* nothing left to remove either way.
	* @param id - question id.
	*/
	async dropQuestion(id) {
		await rm(join(this.dir, questionFileName(id)), { force: true });
	}
	/**
	* Publish one question acknowledgement atomically.
	* @param id - question id.
	* @param contents - complete acknowledgement file text.
	*/
	async publishQuestionAck(id, contents) {
		await this.publishNamed(questionAckFileName(id), contents);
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
	* Remove the claim file left by an interrupted approval acknowledgement.
	* @param id - approval id.
	*/
	async dropApprovalDecisionClaim(id) {
		await this.dropClaimNamed(approvalDecisionFileName(id));
	}
	/**
	* Remove the claim file left by an interrupted question acknowledgement.
	* @param id - question id.
	*/
	async dropQuestionAnswerClaim(id) {
		await this.dropClaimNamed(questionAnswerFileName(id));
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
		CANCEL_ACK_PREFIX,
		APPROVAL_ACK_PREFIX,
		QUESTION_ACK_PREFIX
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
* Failure text for `compact: true` on a task that names no conversation.
*
* A conversation this task would create has no history, so there is nothing to
* compact. Reporting that rather than creating the session and pretending the
* request was honoured is the only answer that tells the upstream what to fix.
*/
const COMPACT_WITHOUT_SESSION = "compact: true requires a session_id: a new conversation has no history to compact. Name the conversation to compact with session_id, or drop compact to start a fresh one.";
/** Message written for a task the upstream cancelled while its turn was running. */
const CANCELLED_WHILE_RUNNING = "The upstream agent cancelled this task while it was running. Its turn was stopped where it stood, and files it had already changed were left as they are, so inspect the tree before re-dispatching an edit task onto it.";
/**
* Note appended to that message when the cancelled turn never called a tool.
*
* A turn cancelled before its first tool call leaves a prompt and an unfinished
* assistant turn in the conversation with nothing to show for it. The next
* dispatch into that session inherits both, so the orchestrator is told to start
* a fresh conversation or compact this one instead of reusing it blind.
*/
const CANCELLED_WITHOUT_TOOL_CALLS = "This session now holds an unfinished cancelled turn with 0 tool calls, and the prompt that opened it remains in the session history. Start a fresh session, or pass `--compact` (task `compact: true`) on the next dispatch, before reusing this one.";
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
* prompt prefix stays stable across tasks and costs no extra cache misses. It
* also carries the two rules a delegated worker needs and the orchestrator
* cannot restate per task without turning its own context into a checklist: how
* to give up on a blocked command, and how to pass a Windows path to a shell in
* another filesystem namespace.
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
		"If a command fails on a sandbox, ACL, or temp-directory permission error (for example",
		"`WinError 5` or `EACCES`), try one minimal workaround first, such as `python -B`; if it is",
		"still blocked, fail fast and report the exact blocker back to the orchestrator instead of",
		"running out-of-scope host sandbox or ACL diagnostics.",
		"On a Windows host, when a WSL `bash` command is given a Windows path such as `C:\\...`,",
		"convert it with `wslpath` or `/mnt/<drive>/...` before reading or writing, so the shell does",
		"not treat it as a literal file name.",
		"",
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
* @param options.onApproval - sink for permission requests raised by the turn.
* @param options.onQuestion - sink for user questions raised by the turn.
* @returns the terminal state to publish.
* @throws when the host refuses to create the session or admit the prompt; the
*   caller turns that into an `error` result.
*/
async function dispatchTask(port, task, options) {
	let sessionId = task.sessionId;
	if (sessionId === "") {
		if (task.compact) return {
			sessionId: "",
			status: "error",
			body: COMPACT_WITHOUT_SESSION,
			error: COMPACT_WITHOUT_SESSION
		};
		sessionId = await port.create(task.cwd);
	} else if (port.status(sessionId) === "running") return {
		sessionId,
		status: "error",
		body: busyMessage(sessionId),
		error: "session-busy"
	};
	options.onProgress({
		kind: "session",
		sessionId
	});
	let toolCalls = 0;
	const outcome = await port.run(sessionId, composePrompt(task), {
		mode: task.mode,
		signal: options.signal,
		compact: task.compact,
		onProgress: (event) => {
			if (event.kind === "tool") toolCalls += 1;
			options.onProgress(event);
		},
		...options.onApproval === void 0 ? {} : { onApproval: options.onApproval },
		...options.onQuestion === void 0 ? {} : { onQuestion: options.onQuestion }
	});
	return interpret(sessionId, outcome, toolCalls);
}
/**
* Turn a terminal turn reason into the state a result file reports.
*
* @param sessionId - the conversation that ran the task.
* @param outcome - how the attempt ended.
* @param toolCalls - tool calls observed during the attempt; `0` on a cancelled
*   turn means the conversation now carries a prompt with no work behind it.
* @returns the reported state.
*/
function interpret(sessionId, outcome, toolCalls) {
	switch (outcome.kind) {
		case "aborted": return outcome.cause === "cancelled" ? {
			sessionId,
			status: "error",
			body: toolCalls === 0 ? `${CANCELLED_WHILE_RUNNING}\n\n${CANCELLED_WITHOUT_TOOL_CALLS}` : CANCELLED_WHILE_RUNNING,
			error: "cancelled"
		} : {
			sessionId,
			status: "error",
			body: "The plugin stopped before this task finished; no result was produced. Dispatch it again once the inbox is watching.",
			error: "plugin-stopped"
		};
		case "settled": {
			const reported = interpretReason(sessionId, outcome.text, outcome.reason);
			return outcome.compacted === void 0 ? reported : {
				...reported,
				compacted: outcome.compacted
			};
		}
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
* assistant text, token counts, and a one-word clue about each tool call —
* never reasoning text, never raw tool arguments, never tool output — because a
* sample exists to show the *direction* of the work and tool traffic is both
* the bulkiest and the least trustworthy thing to forward. And every sample is
* capped, per entry and in total, so one long summary cannot turn a
* millisecond-scale query into a transcript dump.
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
* The phases one model call can be observed in.
*
* The list follows the request lifecycle: the call waits on the provider,
* streams reasoning or output, and then the tool it asked for runs. A streamed
* tool call's arguments are output too, and `retrying_api` marks a failed
* request the loop re-issues — without it a retry looks exactly like a silent
* hang.
*/
const PROGRESS_PHASES = [
	"waiting_api",
	"reasoning",
	"responding",
	"tool_args_streaming",
	"tool_running",
	"retrying_api"
];
/**
* Tool calls the trail remembers.
*
* Five is a ring, not a budget: a reader asking "is this the same call on
* repeat?" needs the recent shape of the work, while the whole turn is already
* summarized by `tool_calls` and `last_tool`.
*/
const PROGRESS_RECENT_TOOLS_CAPACITY = 5;
/** Characters one tool-call hint keeps, so a trail line cannot grow into a blob. */
const PROGRESS_TOOL_HINT_CHARS = 40;
/** Characters per token assumed when a provider reports no exact count. */
const CHARS_PER_TOKEN = 4;
/**
* The running task's progress, sampled as it happens.
*
* Owned by one attempt: the worker creates one when it starts a task and drops
* it when the result is published, so a later query can never read the previous
* task's progress as if it belonged to the current one.
*/
var ProgressBuffer = class {
	samples = [];
	toolTrail = [];
	startedAt;
	sessionId;
	phase = "waiting_api";
	lastStreamChunkAt;
	streamedReasoningChars = 0;
	streamedOutputChars = 0;
	exactReasoningTokens = 0;
	exactOutputTokens = 0;
	toolCalls = 0;
	lastTool;
	lastActivityAt;
	pendingApproval;
	pendingQuestion;
	/**
	* @param startedAt - when the task started, in epoch milliseconds.
	*/
	constructor(startedAt = Date.now()) {
		this.startedAt = startedAt;
		this.lastActivityAt = startedAt;
	}
	/**
	* The conversation this attempt is running in.
	*
	* Reported by the port before the turn starts, so a `task` query answered
	* while the task is still queued has nothing to report: the session does not
	* exist yet.
	* @returns the session identity, or `undefined` before one was reported.
	*/
	get runningSessionId() {
		return this.sessionId;
	}
	/**
	* Record one reported fact.
	*
	* Text is trimmed and an empty message is dropped: a message carrying only
	* tool calls contributes nothing an upstream could judge the work by, and
	* counting it as activity would make a stuck turn look alive. A streamed
	* chunk is activity in the same sense even though it carries no text: it is
	* the provider still producing, which is exactly what a checkpoint needs to
	* tell a long answer from a dead connection.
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
				this.phase = "tool_running";
				this.touch(event.at);
				this.toolTrail.push({
					at: event.at,
					name: event.name,
					hint: event.hint
				});
				if (this.toolTrail.length > 5) this.toolTrail.shift();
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
			case "phase":
				this.phase = event.phase;
				this.touch(event.at);
				return;
			case "stream":
				this.phase = event.phase;
				this.lastStreamChunkAt = event.at;
				this.touch(event.at);
				this.streamedReasoningChars += Math.max(0, event.reasoningChars ?? 0);
				this.streamedOutputChars += Math.max(0, event.outputChars ?? 0);
				return;
			case "usage":
				this.exactReasoningTokens += event.reasoningTokens ?? estimateTokens(this.streamedReasoningChars);
				this.exactOutputTokens += event.outputTokens ?? estimateTokens(this.streamedOutputChars);
				this.streamedReasoningChars = 0;
				this.streamedOutputChars = 0;
				return;
			default: throw new Error(`progress event kind ${JSON.stringify(kind)} has no handler`);
		}
	}
	/**
	* Record the approval this turn is blocked on.
	*
	* Called when the request file is published, so a `task` query answered while
	* the decision is pending says "waiting for approval" instead of looking like
	* a quiet turn. The summary deliberately carries no tool arguments: the
	* request file already has them, and a millisecond-scale query must stay
	* small.
	* @param summary - the pending approval.
	*/
	setPendingApproval(summary) {
		this.pendingApproval = summary;
	}
	/**
	* Forget the pending approval, once a decision, a cancel, or a shutdown
	* settles it.
	*/
	clearPendingApproval() {
		this.pendingApproval = void 0;
	}
	/**
	* Record the question this turn is blocked on.
	*
	* Called when the request file is published, so a `task` query answered while
	* the answer is pending says "waiting for an answer" instead of looking like a
	* quiet turn. The summary carries the first question only: the request file
	* already has the whole batch, and a millisecond-scale query must stay small.
	* @param summary - the pending question.
	*/
	setPendingQuestion(summary) {
		this.pendingQuestion = summary;
	}
	/**
	* Forget the pending question, once an answer, a cancel, or a shutdown
	* settles it.
	*/
	clearPendingQuestion() {
		this.pendingQuestion = void 0;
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
		const tokens = options.context?.contextTokens;
		const window = options.context?.contextWindow;
		const ratio = contextRatio(tokens, window);
		return {
			session_id: this.sessionId ?? null,
			elapsed_sec: this.secondsSince(now),
			last_activity_sec_ago: Math.max(0, Math.round((now - this.lastActivityAt) / 1e3)),
			phase: this.phase,
			last_stream_chunk_sec_ago: this.lastStreamChunkAt === void 0 ? null : Math.max(0, Math.round((now - this.lastStreamChunkAt) / 1e3)),
			tool_calls: this.toolCalls,
			last_tool: this.lastTool ?? null,
			recent_tools: this.toolTrail.map((call) => ({
				at_sec: this.secondsSince(call.at),
				name: call.name,
				...call.hint === void 0 ? {} : { hint: call.hint }
			})),
			turn_reasoning_tokens: this.exactReasoningTokens + estimateTokens(this.streamedReasoningChars),
			turn_output_tokens: this.exactOutputTokens + estimateTokens(this.streamedOutputChars),
			window_sec: Math.max(0, options.windowSec),
			omitted_entries: eligible.length - recent.length,
			recent,
			...this.pendingApproval === void 0 ? {} : { pending_approval: this.pendingApproval },
			...this.pendingQuestion === void 0 ? {} : { pending_question: this.pendingQuestion },
			...tokens === void 0 ? {} : { context_tokens: tokens },
			...window === void 0 ? {} : { context_window: window },
			...ratio === void 0 ? {} : { context_ratio: ratio }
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
/**
* Estimate the tokens a streamed fragment's characters represent.
*
* Four characters per token is the coarse community average for English prose
* and code; the figure exists so a checkpoint shows a growing count while the
* stream is still open, and every provider-reported count replaces it at the
* end of the call.
* @param chars - characters streamed for one kind of output.
* @returns the estimated tokens, never negative.
*/
function estimateTokens(chars) {
	return Math.max(0, Math.ceil(chars / CHARS_PER_TOKEN));
}
// src/approval.ts
/**
* The approval channel: a permission request, the decision on it, and the
* receipt that says what happened.
*
* A task can hit a host permission boundary mid-turn — a command outside its
* sandbox, a write outside its workspace. The host asks its `approval/request`
* answerers, and without one the request fails closed and the task stalls. This
* plugin answers only for tasks it is itself running: it publishes
* `approval-<id>.md` with everything the upstream agent needs to decide, and the
* decision comes back as `approval-decision-<id>.md` with an
* `approval-ack-<id>.md` receipt.
*
* The request embeds the running task's progress snapshot and the tool call's
* arguments, so the orchestrator can judge "is this permission in scope, and
* why is it asking" without spending an extra query round trip. The approval id
* is `${taskId}-${shortRandomHex}`: a client waiting on one task can match
* `approval-<taskId>-*` without being woken by another task's request.
*
* @module dsh-task-inbox/approval
*/
/** The decisions a client may write into a decision file. */
const APPROVAL_DECISIONS = ["allow", "reject"];
/** The outcomes an acknowledgement reports. */
const APPROVAL_ACK_OUTCOMES = [
	"allowed",
	"rejected",
	"expired",
	"unknown"
];
/**
* Build the id one approval is published under.
*
* The task id prefix is what lets a client waiting on that task distinguish its
* request from any other task's request in the same directory; the random tail
* keeps two requests of the same task apart.
* @param taskId - task whose turn is blocked.
* @param random - hex tail source; tests may pin it.
* @returns an id usable for all three approval files.
*/
function makeApprovalId(taskId, random = () => randomBytes(3).toString("hex")) {
	return `${taskId}-${random()}`;
}
/**
* Rejection with a message, used while parsing.
* @param message - actionable explanation.
* @returns the failure this module's callers write into an answer.
*/
function reject$3(message) {
	return {
		ok: false,
		error: message
	};
}
/**
* Format one pending approval file.
*
* The frontmatter carries the identity a shell reader needs, while the body is
* one JSON object with the full payload: display text, tool arguments, and the
* progress snapshot taken when the permission was asked for. A human can read
* the top of the file; the orchestrator parses the body.
* @param request - the pending approval.
* @returns complete file contents, newline-terminated.
*/
function formatApprovalRequest(request) {
	const body = {
		approval_id: request.approvalId,
		task_id: request.taskId,
		session_id: request.sessionId,
		tool_name: request.toolName,
		call_id: request.callId ?? null,
		reason: request.reason ?? null,
		display_reason: request.displayReason ?? null,
		tool_arguments: request.toolArguments ?? null,
		progress: request.progress ?? null
	};
	return [
		"---",
		`approval_id: ${quoteScalar(request.approvalId)}`,
		`task_id: ${quoteScalar(request.taskId)}`,
		`session_id: ${quoteScalar(request.sessionId)}`,
		`tool_name: ${quoteScalar(request.toolName)}`,
		...request.callId === void 0 ? [] : [`call_id: ${quoteScalar(request.callId)}`],
		...request.reason === void 0 ? [] : [`reason: ${quoteScalar(request.reason)}`],
		"---",
		"",
		JSON.stringify(body, null, 2),
		""
	].join("\n");
}
/**
* Parse one pending approval file.
*
* The id comes from the file name and is confirmed by `approval_id` when the
* producer wrote one. Identity fields are required because every branch that
* consumes a request names the task it belongs to; the optional fields are
* treated as optional even when the body carries them as `null`.
* @param id - approval id derived from the file name.
* @param source - complete request file contents.
* @returns the request, or the reason the file was refused.
*/
function parseApprovalRequest(id, source) {
	if (!isApprovalId(id)) return reject$3(approvalIdRefusal(id));
	const block = splitFrontmatter(source, "approval");
	if ("ok" in block) return block;
	const declared = block.fields.get("approval_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject$3(`frontmatter approval_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const taskId = (block.fields.get("task_id") ?? "").trim();
	if (taskId === "") return reject$3("frontmatter task_id is required: name the task whose turn is blocked");
	if (!isFileId(taskId)) return reject$3(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`);
	const toolName = (block.fields.get("tool_name") ?? "").trim();
	if (toolName === "") return reject$3("frontmatter tool_name is required: name the tool asking for permission");
	let payload = {};
	const bodyText = block.body.trim();
	if (bodyText !== "") {
		let parsed;
		try {
			parsed = JSON.parse(bodyText);
		} catch {
			return reject$3("approval body must be a JSON object describing the pending permission");
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return reject$3("approval body must be a JSON object describing the pending permission");
		payload = parsed;
	}
	const sessionId = stringField$1(payload.session_id) ?? (block.fields.get("session_id") ?? "").trim();
	const callId = stringField$1(payload.call_id) ?? block.fields.get("call_id");
	const reason = stringField$1(payload.reason) ?? block.fields.get("reason");
	const displayReason = displayReasonText(payload.display_reason);
	const toolArguments = stringField$1(payload.tool_arguments);
	const progress = parseProgress(payload.progress);
	return {
		ok: true,
		request: {
			approvalId: id,
			taskId,
			sessionId,
			toolName,
			...callId === void 0 || callId === "" ? {} : { callId },
			...reason === void 0 || reason === "" ? {} : { reason },
			...displayReason === void 0 ? {} : { displayReason },
			...toolArguments === void 0 ? {} : { toolArguments },
			...progress === void 0 ? {} : { progress }
		}
	};
}
/**
* Format one decision file, as the client side of the protocol writes it.
*
* The plugin reads this; the client owns writing it. Provided here so both
* sides of the contract are described by one module and the tests can build a
* decision without hand-assembling YAML.
* @param decision - the decision to write.
* @returns complete file contents, newline-terminated.
*/
function formatApprovalDecision(decision) {
	return [
		"---",
		`approval_id: ${quoteScalar(decision.approvalId)}`,
		`decision: ${quoteScalar(decision.decision)}`,
		...decision.taskId === void 0 ? [] : [`task_id: ${quoteScalar(decision.taskId)}`],
		...decision.reason === "" ? [] : [`reason: ${quoteScalar(decision.reason)}`],
		"---",
		""
	].join("\n");
}
/**
* Parse one decision file.
*
* `decision` is the only field that changes behaviour, and an unrecognized
* value is refused rather than guessed: a typo must not silently allow an
* operation the orchestrator meant to stop.
* @param id - approval id derived from the file name.
* @param source - complete decision file contents.
* @returns the decision, or the reason the file was refused.
*/
function parseApprovalDecision(id, source) {
	if (!isApprovalId(id)) return reject$3(approvalIdRefusal(id));
	const block = splitFrontmatter(source, "approval decision");
	if ("ok" in block) return block;
	const declared = block.fields.get("approval_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject$3(`frontmatter approval_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const raw = (block.fields.get("decision") ?? "").trim();
	const decision = APPROVAL_DECISIONS.find((candidate) => candidate === raw);
	if (decision === void 0) return reject$3(`frontmatter decision must be one of ${APPROVAL_DECISIONS.join(" | ")}, got ${JSON.stringify(raw)}`);
	const taskId = (block.fields.get("task_id") ?? "").trim();
	if (taskId !== "" && !isFileId(taskId)) return reject$3(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`);
	return {
		ok: true,
		decision: {
			approvalId: id,
			decision,
			reason: (block.fields.get("reason") ?? "").trim(),
			...taskId === "" ? {} : { taskId }
		}
	};
}
/**
* Format one approval acknowledgement.
* @param ack - the acknowledgement to write.
* @returns complete file contents, newline-terminated.
*/
function formatApprovalAck(ack) {
	return [
		"---",
		`approval_id: ${quoteScalar(ack.approvalId)}`,
		`task_id: ${quoteScalar(ack.taskId)}`,
		`ok: ${quoteScalar(ack.ok ? "true" : "false")}`,
		`outcome: ${quoteScalar(ack.outcome)}`,
		`worst_case_ms: ${String(ack.worstCaseMs)}`,
		...ack.error === void 0 ? [] : [`error: ${quoteScalar(ack.error)}`],
		"---",
		""
	].join("\n");
}
/**
* Explain why an approval id is unusable.
* @param id - the refused id.
* @returns the refusal message.
*/
function approvalIdRefusal(id) {
	if (!isFileId(id)) return `approval file name does not encode a usable approval id: ${JSON.stringify(id)}`;
	return `approval id must not start with ${APPROVAL_DECISION_PREFIX.slice(9)} or ${APPROVAL_ACK_PREFIX.slice(9)}, because those names belong to a decision or an acknowledgement`;
}
/**
* Read an optional string field without trusting its runtime type.
* @param value - value from a parsed JSON body.
* @returns the string, or `undefined` when it is absent or not a string.
*/
function stringField$1(value) {
	return typeof value === "string" ? value : void 0;
}
/**
* Flatten a display reason to its English text.
*
* The host's field is a locale map; the inbox protocol stores one string,
* because the upstream agent reads one language and the map's other entries
* would only be noise in a file it must parse.
* @param value - value from a parsed JSON body.
* @returns the `en` text, or `undefined` when there is none.
*/
function displayReasonText(value) {
	if (typeof value === "string") return value === "" ? void 0 : value;
	if (typeof value !== "object" || value === null) return void 0;
	const en = value.en;
	return typeof en === "string" && en !== "" ? en : void 0;
}
/**
* Read one progress snapshot out of a request body.
*
* The snapshot is produced by this plugin, but the file is on disk and may be
* edited by hand, so every field is checked before it is trusted. A body
* without a usable snapshot yields `undefined`: the approval itself is still
* actionable, and refusing it over a missing sample would be worse.
*
* The streaming telemetry — phase, chunk heartbeat, token estimates, and the
* tool trail — is additive, so a snapshot written by a build before it existed
* still reads: absent fields take their neutral value (waiting, no chunk yet,
* zero tokens, empty trail) instead of failing the request.
* @param value - value from a parsed JSON body.
* @returns the snapshot, or `undefined` when the value is not one.
*/
function parseProgress(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const record = value;
	const sessionId = record.session_id;
	if (sessionId !== null && typeof sessionId !== "string") return void 0;
	const elapsedSec = record.elapsed_sec;
	const lastActivitySecAgo = record.last_activity_sec_ago;
	const toolCalls = record.tool_calls;
	const windowSec = record.window_sec;
	const omittedEntries = record.omitted_entries;
	if (!isFiniteNumber(elapsedSec) || !isFiniteNumber(lastActivitySecAgo) || !isFiniteNumber(toolCalls)) return void 0;
	if (!isFiniteNumber(windowSec) || !isFiniteNumber(omittedEntries)) return void 0;
	const lastTool = record.last_tool;
	if (lastTool !== null && typeof lastTool !== "string") return void 0;
	const recentRaw = record.recent;
	if (!Array.isArray(recentRaw)) return void 0;
	const recent = [];
	for (const sample of recentRaw) {
		if (typeof sample !== "object" || sample === null) return void 0;
		const entry = sample;
		if (!isFiniteNumber(entry.at_sec) || typeof entry.text !== "string") return void 0;
		recent.push({
			at_sec: entry.at_sec,
			text: entry.text
		});
	}
	const pending = parsePendingApproval(record.pending_approval);
	const pendingQuestion = parsePendingQuestion(record.pending_question);
	const contextTokens = optionalNumber(record.context_tokens);
	const contextWindow = optionalNumber(record.context_window);
	const contextRatioValue = optionalNumber(record.context_ratio);
	return {
		session_id: sessionId,
		elapsed_sec: elapsedSec,
		last_activity_sec_ago: lastActivitySecAgo,
		phase: parsePhase(record.phase),
		last_stream_chunk_sec_ago: optionalNumber(record.last_stream_chunk_sec_ago) ?? null,
		tool_calls: toolCalls,
		last_tool: lastTool,
		recent_tools: parseRecentTools(record.recent_tools),
		turn_reasoning_tokens: optionalNumber(record.turn_reasoning_tokens) ?? 0,
		turn_output_tokens: optionalNumber(record.turn_output_tokens) ?? 0,
		window_sec: windowSec,
		omitted_entries: omittedEntries,
		recent,
		...pending === void 0 ? {} : { pending_approval: pending },
		...pendingQuestion === void 0 ? {} : { pending_question: pendingQuestion },
		...contextTokens === void 0 ? {} : { context_tokens: contextTokens },
		...contextWindow === void 0 ? {} : { context_window: contextWindow },
		...contextRatioValue === void 0 ? {} : { context_ratio: contextRatioValue }
	};
}
/**
* Read the reported phase, falling back to the start of a request.
* @param value - value from a parsed progress object.
* @returns the phase, or `waiting_api` when absent or unrecognized.
*/
function parsePhase(value) {
	return PROGRESS_PHASES.find((phase) => phase === value) ?? "waiting_api";
}
/**
* Read the recent-tool trail, dropping entries this build cannot read.
*
* A malformed entry is decoration lost, not a reason to refuse the request that
* carried the snapshot; the rest of the trail still says what the turn touched.
* @param value - value from a parsed progress object.
* @returns the trail, oldest first; empty when absent or not an array.
*/
function parseRecentTools(value) {
	if (!Array.isArray(value)) return [];
	const trail = [];
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const record = entry;
		const atSec = record.at_sec;
		const name = record.name;
		if (!isFiniteNumber(atSec) || typeof name !== "string") continue;
		const hint = record.hint;
		trail.push({
			at_sec: atSec,
			name,
			...typeof hint === "string" && hint !== "" ? { hint } : {}
		});
	}
	return trail;
}
/**
* Read an optional number out of a progress block.
*
* A missing field and a malformed one read the same way — as absent — because
* the occupancy is decoration on the snapshot: refusing the whole request over
* it would block a turn on a cosmetic field.
* @param value - value from the parsed JSON body.
* @returns the number, or `undefined` when absent or unusable.
*/
function optionalNumber(value) {
	return isFiniteNumber(value) ? value : void 0;
}
/**
* Read the optional pending-approval summary out of a progress block.
* @param value - value from a parsed progress object.
* @returns the summary, or `undefined` when absent or malformed.
*/
function parsePendingApproval(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const record = value;
	const approvalId = record.approval_id;
	const toolName = record.tool_name;
	const reason = record.reason;
	if (typeof approvalId !== "string" || typeof toolName !== "string") return void 0;
	if (reason !== null && typeof reason !== "string") return void 0;
	return {
		approval_id: approvalId,
		tool_name: toolName,
		reason
	};
}
/**
* Read the optional pending-question summary out of a progress block.
*
* Like the approval summary this is decoration on the snapshot: a malformed one
* is omitted rather than used to refuse the request that carried it.
* @param value - value from a parsed progress object.
* @returns the summary, or `undefined` when absent or malformed.
*/
function parsePendingQuestion(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const record = value;
	const questionId = record.question_id;
	const questionCount = record.question_count;
	const firstQuestion = record.first_question;
	const intent = record.intent;
	if (typeof questionId !== "string" || !isFiniteNumber(questionCount)) return void 0;
	if (typeof firstQuestion !== "string") return void 0;
	if (intent !== null && typeof intent !== "string") return void 0;
	return {
		question_id: questionId,
		question_count: questionCount,
		first_question: firstQuestion,
		intent
	};
}
/**
* Test a value for a usable finite number.
* @param value - value to check.
* @returns whether it is a finite number.
*/
function isFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}
// src/question.ts
/**
* The question channel: the model's own question, the answer on it, and the
* receipt that says what happened.
*
* A task can stop mid-turn because the model needs a decision or a missing
* fact — `ask_user_question`, a plan review, an approval-style intent. The host
* asks its `user-questions/request` answerers, and without one the call fails
* with `NO_PROVIDER` (or blocks on a DSH window nobody is watching). This
* plugin answers only for tasks it is itself running: it publishes
* `question-<id>.md` with every question, its options, and the running task's
* progress, and the answer comes back as `question-answer-<id>.md` with a
* `question-ack-<id>.md` receipt.
*
* The id is `${taskId}-${shortRandomHex}` for the same reason an approval id is:
* a client waiting on one task can match `question-<taskId>-*` without being
* woken by another task's question.
*
* The answer encoding is the host's own (`{ id, selected, custom? }`), because
* the host validates it before the model sees it. This module is the only place
* that knows the file names and the JSON shape; `@deepseek-ai/dsh-user-questions`
* is never imported, not even for a type, because it owns process-level state
* and a second copy would fail only on first use.
*
* @module dsh-task-inbox/question
*/
/** The actions an upstream may write into an answer file. */
const QUESTION_ACTIONS = ["answer", "cancel"];
/** The outcomes a question acknowledgement reports. */
const QUESTION_ACK_OUTCOMES = [
	"answered",
	"cancelled",
	"expired",
	"unknown"
];
/**
* Build the id one question batch is published under.
*
* The task id prefix is what lets a client waiting on that task distinguish its
* request from any other task's request in the same directory; the random tail
* keeps two questions of the same task apart.
* @param taskId - task whose turn is blocked.
* @param random - hex tail source; tests may pin it.
* @returns an id usable for all three question files.
*/
function makeQuestionId(taskId, random = () => randomBytes(3).toString("hex")) {
	return `${taskId}-${random()}`;
}
/**
* Rejection with a message, used while parsing.
* @param message - actionable explanation.
* @returns the failure this module's callers write into an acknowledgement.
*/
function reject$2(message) {
	return {
		ok: false,
		error: message
	};
}
/**
* Format one pending question file.
*
* The frontmatter carries the identity a shell reader needs, while the body is
* one JSON object with the whole batch: every question with its options and
* intent, and the progress snapshot taken when the question was asked. A human
* can read the top of the file; the orchestrator parses the body.
* @param request - the pending question.
* @returns complete file contents, newline-terminated.
*/
function formatQuestionRequest(request) {
	const firstIntent = request.questions[0]?.intent;
	const intent = request.intent ?? (firstIntent === void 0 ? void 0 : firstIntent.kind);
	const body = {
		question_id: request.questionId,
		task_id: request.taskId,
		session_id: request.sessionId,
		call_id: request.callId ?? null,
		timed: request.timed === true,
		questions: request.questions,
		progress: request.progress ?? null
	};
	return [
		"---",
		`question_id: ${quoteScalar(request.questionId)}`,
		`task_id: ${quoteScalar(request.taskId)}`,
		`session_id: ${quoteScalar(request.sessionId)}`,
		`question_count: ${String(request.questions.length)}`,
		...intent === void 0 ? [] : [`intent: ${quoteScalar(intent)}`],
		...request.callId === void 0 ? [] : [`call_id: ${quoteScalar(request.callId)}`],
		...request.timed === true ? ["timed: \"true\""] : [],
		"---",
		"",
		JSON.stringify(body, null, 2),
		""
	].join("\n");
}
/**
* Parse one pending question file.
*
* The id comes from the file name and is confirmed by `question_id` when the
* producer wrote one. Identity fields are required because every branch that
* consumes a request names the task it belongs to; the body is required because
* the questions themselves only live there. Optional fields are treated as
* optional even when the body carries them as `null`.
* @param id - question id derived from the file name.
* @param source - complete request file contents.
* @returns the request, or the reason the file was refused.
*/
function parseQuestionRequest(id, source) {
	if (!isQuestionId(id)) return reject$2(questionIdRefusal(id));
	const block = splitFrontmatter(source, "question");
	if ("ok" in block) return block;
	const declared = block.fields.get("question_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject$2(`frontmatter question_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const taskId = (block.fields.get("task_id") ?? "").trim();
	if (taskId === "") return reject$2("frontmatter task_id is required: name the task whose turn is blocked");
	if (!isFileId(taskId)) return reject$2(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`);
	let payload = {};
	const bodyText = block.body.trim();
	if (bodyText === "") return reject$2("question body must be a JSON object describing the pending questions");
	let parsedBody;
	try {
		parsedBody = JSON.parse(bodyText);
	} catch {
		return reject$2("question body must be a JSON object describing the pending questions");
	}
	if (!isRecord(parsedBody)) return reject$2("question body must be a JSON object describing the pending questions");
	payload = parsedBody;
	const questions = parseQuestions(payload.questions);
	if (questions === void 0 || questions.length === 0) return reject$2("question body must carry a non-empty \"questions\" array");
	const declaredCount = block.fields.get("question_count");
	if (declaredCount !== void 0 && declaredCount !== "") {
		const count = nonNegativeInteger(declaredCount);
		if (count === void 0) return reject$2(`frontmatter question_count must be a whole number, got ${JSON.stringify(declaredCount)}`);
		if (count !== questions.length) return reject$2(`frontmatter question_count ${String(count)} does not match the ${String(questions.length)} questions in the body`);
	}
	const sessionId = stringField(payload.session_id) ?? (block.fields.get("session_id") ?? "").trim();
	const callId = stringField(payload.call_id) ?? block.fields.get("call_id");
	const timedRaw = payload.timed;
	let timed;
	if (typeof timedRaw === "boolean") timed = timedRaw;
	else if (timedRaw !== void 0 && timedRaw !== null) return reject$2("question body field timed must be true or false");
	const frontmatterTimed = (block.fields.get("timed") ?? "").trim();
	if (frontmatterTimed !== "") {
		if (frontmatterTimed !== "true" && frontmatterTimed !== "false") return reject$2(`frontmatter timed must be true or false, got ${JSON.stringify(frontmatterTimed)}`);
		timed ??= frontmatterTimed === "true";
	}
	const intent = block.fields.get("intent");
	const progress = parseProgress(payload.progress);
	return {
		ok: true,
		request: {
			questionId: id,
			taskId,
			sessionId,
			questions,
			...callId === void 0 || callId === "" ? {} : { callId },
			...timed === void 0 ? {} : { timed },
			...intent === void 0 || intent === "" ? {} : { intent },
			...progress === void 0 ? {} : { progress }
		}
	};
}
/**
* Format one answer file, as the client side of the protocol writes it.
*
* The plugin reads this; the client owns writing it. Provided here so both
* sides of the contract are described by one module and the tests can build an
* answer without hand-assembling YAML.
* @param answer - the answer to write.
* @returns complete file contents, newline-terminated.
*/
function formatQuestionAnswer(answer) {
	const lines = [
		"---",
		`question_id: ${quoteScalar(answer.questionId)}`,
		`action: ${quoteScalar(answer.action)}`,
		...answer.taskId === void 0 ? [] : [`task_id: ${quoteScalar(answer.taskId)}`],
		...answer.reason === void 0 ? [] : [`reason: ${quoteScalar(answer.reason)}`],
		"---",
		""
	];
	if (answer.action === "answer" && answer.answers !== void 0) lines.push(JSON.stringify({ answers: answer.answers }, null, 2), "");
	return lines.join("\n");
}
/**
* Parse one answer file.
*
* `action` is the only field that changes behaviour, and an unrecognized value
* is refused rather than guessed: a typo must not silently cancel a question the
* orchestrator meant to answer. An `answer` without a readable batch is refused
* for the same reason — the host would reject it anyway, and a receipt is more
* useful than a turn left blocked.
* @param id - question id derived from the file name.
* @param source - complete answer file contents.
* @returns the answer, or the reason the file was refused.
*/
function parseQuestionAnswer(id, source) {
	if (!isQuestionId(id)) return reject$2(questionIdRefusal(id));
	const block = splitFrontmatter(source, "question answer");
	if ("ok" in block) return block;
	const declared = block.fields.get("question_id");
	if (declared !== void 0 && declared !== "" && declared !== id) return reject$2(`frontmatter question_id ${JSON.stringify(declared)} does not match file name id ${JSON.stringify(id)}`);
	const raw = (block.fields.get("action") ?? "").trim();
	const action = QUESTION_ACTIONS.find((candidate) => candidate === raw);
	if (action === void 0) return reject$2(`frontmatter action must be one of ${QUESTION_ACTIONS.join(" | ")}, got ${JSON.stringify(raw)}`);
	const taskId = (block.fields.get("task_id") ?? "").trim();
	if (taskId !== "" && !isFileId(taskId)) return reject$2(`frontmatter task_id must be a task id, got ${JSON.stringify(taskId)}`);
	const reason = (block.fields.get("reason") ?? "").trim();
	if (action === "cancel") return {
		ok: true,
		answer: {
			questionId: id,
			action,
			...taskId === "" ? {} : { taskId },
			...reason === "" ? {} : { reason }
		}
	};
	const bodyText = block.body.trim();
	if (bodyText === "") return reject$2("an \"answer\" file must carry a JSON body with an \"answers\" array");
	let payload;
	try {
		payload = JSON.parse(bodyText);
	} catch {
		return reject$2("an \"answer\" file must carry a JSON body with an \"answers\" array");
	}
	if (!isRecord(payload) || !Array.isArray(payload.answers)) return reject$2("an \"answer\" file body must be a JSON object with an \"answers\" array");
	const answers = [];
	for (const rawItem of payload.answers) {
		const item = parseAnswerItem(rawItem);
		if (item === void 0) return reject$2("every answer item must be an object with a string \"id\", a \"selected\" array of strings, and an optional string \"custom\"");
		answers.push(item);
	}
	return {
		ok: true,
		answer: {
			questionId: id,
			action,
			...taskId === "" ? {} : { taskId },
			...reason === "" ? {} : { reason },
			answers
		}
	};
}
/**
* Check one batch of answers against the questions it answers.
*
* The host promises each question exactly once before the model sees a batch, so
* this plugin refuses to hand over anything the host would reject. A refusal
* leaves the pending question in place: the orchestrator can fix the batch and
* resubmit the same file name.
* @param questions - questions the pending request asked.
* @param answers - answers the client wrote.
* @returns a refusal message, or `undefined` when the batch is usable.
*/
function validateQuestionAnswers(questions, answers) {
	const expected = /* @__PURE__ */ new Set();
	for (const question of questions) {
		if (question.id === "") return "a pending question carries an empty id, so no answer can name it";
		if (expected.has(question.id)) return `the pending request asks question ${JSON.stringify(question.id)} more than once, so one answer cannot identify which it answers`;
		expected.add(question.id);
	}
	const seen = /* @__PURE__ */ new Set();
	for (const [index, answer] of answers.entries()) {
		if (typeof answer.id !== "string" || answer.id === "") return `answers[${String(index)}] must carry a non-empty string "id"`;
		if (!Array.isArray(answer.selected) || answer.selected.some((label) => typeof label !== "string")) return `answers[${String(index)}].selected must be an array of strings`;
		if (answer.custom !== void 0 && typeof answer.custom !== "string") return `answers[${String(index)}].custom must be a string when present`;
		if (!expected.has(answer.id)) return `answers[${String(index)}] names unknown question id ${JSON.stringify(answer.id)}; this request asks ${[...expected].map((value) => JSON.stringify(value)).join(", ")}`;
		if (seen.has(answer.id)) return `question ${JSON.stringify(answer.id)} is answered more than once`;
		seen.add(answer.id);
	}
	for (const id of expected) if (!seen.has(id)) return `question ${JSON.stringify(id)} is not answered; every question needs exactly one item`;
}
/**
* Format one question acknowledgement.
* @param ack - the acknowledgement to write.
* @returns complete file contents, newline-terminated.
*/
function formatQuestionAck(ack) {
	return [
		"---",
		`question_id: ${quoteScalar(ack.questionId)}`,
		`task_id: ${quoteScalar(ack.taskId)}`,
		`ok: ${quoteScalar(ack.ok ? "true" : "false")}`,
		`outcome: ${quoteScalar(ack.outcome)}`,
		`worst_case_ms: ${String(ack.worstCaseMs)}`,
		...ack.error === void 0 ? [] : [`error: ${quoteScalar(ack.error)}`],
		"---",
		""
	].join("\n");
}
/**
* Explain why a question id is unusable.
* @param id - the refused id.
* @returns the refusal message.
*/
function questionIdRefusal(id) {
	if (!isFileId(id)) return `question file name does not encode a usable question id: ${JSON.stringify(id)}`;
	return `question id must not start with ${QUESTION_ANSWER_PREFIX.slice(9)} or ${QUESTION_ACK_PREFIX.slice(9)}, because those names belong to an answer or an acknowledgement`;
}
/**
* Read the optional questions array out of a request body.
*
* Every field is checked because the file is on disk and may be edited by hand;
* a malformed optional field is dropped rather than used to refuse the whole
* request, since the question id is what an answer ultimately needs.
* @param value - value from a parsed JSON body.
* @returns the questions, or `undefined` when the array itself is unusable.
*/
function parseQuestions(value) {
	if (!Array.isArray(value)) return void 0;
	const questions = [];
	for (const raw of value) {
		const question = parseQuestionItem(raw);
		if (question === void 0) return void 0;
		questions.push(question);
	}
	return questions;
}
/**
* Read one question item out of a request body.
* @param value - value from a parsed JSON body.
* @returns the question, or `undefined` when it is not one.
*/
function parseQuestionItem(value) {
	if (!isRecord(value)) return void 0;
	const id = value.id;
	const question = value.question;
	if (typeof id !== "string" || id === "" || typeof question !== "string") return void 0;
	const detail = stringField(value.detail);
	const header = stringField(value.header);
	const multiSelect = typeof value.multiSelect === "boolean" ? value.multiSelect : void 0;
	const options = parseOptions(value.options);
	const intent = parseIntent(value.intent);
	return {
		id,
		question,
		...detail === void 0 || detail === "" ? {} : { detail },
		...header === void 0 || header === "" ? {} : { header },
		...options === void 0 ? {} : { options },
		...multiSelect === void 0 ? {} : { multiSelect },
		...intent === void 0 ? {} : { intent }
	};
}
/**
* Read the optional option list out of one question.
* @param value - value from a parsed JSON body.
* @returns the options, or `undefined` when absent or malformed.
*/
function parseOptions(value) {
	if (!Array.isArray(value)) return void 0;
	const options = [];
	for (const raw of value) {
		if (!isRecord(raw) || typeof raw.label !== "string") return void 0;
		const description = stringField(raw.description);
		options.push({
			label: raw.label,
			...description === void 0 || description === "" ? {} : { description }
		});
	}
	return options;
}
/**
* Read the optional presentation intent out of one question.
*
* The object is preserved as the host sent it rather than normalized: the
* intent is presentation metadata, and a UI that knows more tags than this build
* does should still receive them intact.
* @param value - value from a parsed JSON body.
* @returns the intent, or `undefined` when absent or not an object with a kind.
*/
function parseIntent(value) {
	if (!isRecord(value) || typeof value.kind !== "string" || value.kind === "") return void 0;
	return value;
}
/**
* Read one answer item out of an answer body.
* @param value - value from a parsed JSON body.
* @returns the item, or `undefined` when it is not one.
*/
function parseAnswerItem(value) {
	if (!isRecord(value)) return void 0;
	const id = value.id;
	const selected = value.selected;
	if (typeof id !== "string" || id === "" || !Array.isArray(selected)) return void 0;
	if (selected.some((label) => typeof label !== "string")) return void 0;
	const custom = value.custom;
	if (custom !== void 0 && typeof custom !== "string") return void 0;
	return {
		id,
		selected: [...selected],
		...custom === void 0 ? {} : { custom }
	};
}
/**
* Test a value for a plain JSON object.
* @param value - value to check.
* @returns whether it is an object that is neither null nor an array.
*/
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Read an optional string field without trusting its runtime type.
* @param value - value from a parsed JSON body.
* @returns the string, or `undefined` when it is absent or not a string.
*/
function stringField(value) {
	return typeof value === "string" ? value : void 0;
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
const QUERY_KINDS = [
	"status",
	"task",
	"session"
];
/**
* The states a conversation can be reported in.
*
* `cold` covers every conversation this process holds no live Agent for — the
* one that exists on disk and the one that never did. The distinction costs a
* read this plugin does not own, and a `session` query never wakes a session to
* learn it; the context numbers, which do come from that session's own log,
* tell the caller whether there was anything to measure.
*/
const SESSION_STATES = [
	"idle",
	"running",
	"cold"
];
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
	if (kind === "session" && target === "") return reject("frontmatter target is required for a \"session\" query: name the session_id to report on");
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
/** How many approval ids this process remembers, so a late decision reads `expired`. */
const SEEN_APPROVAL_LIMIT = 200;
/** How many question ids this process remembers, so a late answer reads `expired`. */
const SEEN_QUESTION_LIMIT = 200;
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
	pendingApprovals = /* @__PURE__ */ new Map();
	seenApprovals = /* @__PURE__ */ new Set();
	pendingQuestions = /* @__PURE__ */ new Map();
	seenQuestions = /* @__PURE__ */ new Set();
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
		for (const approvalId of [...this.pendingApprovals.keys()]) await this.resolveApproval(approvalId, "cancelled");
		this.pendingApprovals.clear();
		this.seenApprovals.clear();
		for (const questionId of [...this.pendingQuestions.keys()]) await this.resolveQuestion(questionId, { kind: "cancelled" });
		this.pendingQuestions.clear();
		this.seenQuestions.clear();
		this.directory = void 0;
		this.runningTasks.clear();
		this.answeredQueries = 0;
		this.answeredCancels = 0;
	}
	/**
	* Act on every cancel, apply every decision and question answer, answer every
	* query, then accept every claimable task.
	*
	* The order is the order of urgency. A cancel decides what *not* to do, so it
	* runs before this scan can start a task the upstream just abandoned, and
	* before a query that would report a state about to change. A decision and a
	* question answer both unblock a turn that is waiting on the orchestrator, so
	* they come before queries and new work. Queries come next so an answer never
	* waits for a task that arrived in the same scan. A scan failure is logged
	* rather than thrown: the interval will try again, and a transient directory
	* error must not take the watcher down with it.
	*/
	async scan() {
		if (this.scanning) return;
		this.scanning = true;
		try {
			const directory = this.directory;
			if (directory === void 0) return;
			await this.answerCancels(directory);
			await this.answerApprovalDecisions(directory);
			await this.answerQuestionAnswers(directory);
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
	* Publish one permission request and wait for the orchestrator's decision.
	*
	* The request file embeds the task's progress snapshot and the arguments of
	* the call that asked, so the orchestrator can judge scope without spending a
	* `task` query. While it waits the attempt's progress reports the pending
	* approval, which is what keeps a blocked turn from looking stalled.
	*
	* `forwardApprovals: false` delegates every request to the host's own
	* answerers; that switch is read here, per request, so a settings edit reaches
	* a running worker.
	* @param attempt - the attempt whose turn is blocked.
	* @param request - the host's request.
	* @returns the answer to give the host.
	*/
	async requestApproval(attempt, request) {
		if (!this.options.config().forwardApprovals) return "delegate";
		const directory = this.directory;
		if (directory === void 0) return "delegate";
		if (request.signal.aborted) return "cancelled";
		const progress = this.snapshotFor(attempt.progress, 10, 0);
		const approvalId = makeApprovalId(attempt.task.id);
		const document = {
			approvalId,
			taskId: attempt.task.id,
			sessionId: progress.session_id ?? attempt.task.sessionId,
			toolName: request.toolName,
			...request.callId === void 0 ? {} : { callId: request.callId },
			...request.reason === void 0 ? {} : { reason: request.reason },
			...request.displayReason === void 0 ? {} : { displayReason: request.displayReason },
			...request.toolArguments === void 0 ? {} : { toolArguments: request.toolArguments },
			progress
		};
		try {
			await directory.publishApproval(approvalId, formatApprovalRequest(document));
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish approval ${approvalId}: ${describe(error)}`);
			return "cancelled";
		}
		this.rememberApproval(approvalId);
		attempt.pendingApprovalId = approvalId;
		attempt.progress.setPendingApproval({
			approval_id: approvalId,
			tool_name: request.toolName,
			reason: request.reason ?? null
		});
		return await new Promise((resolve) => {
			let detach = () => {};
			const entry = {
				approvalId,
				task: attempt.task,
				attempt,
				directory,
				settle: resolve,
				detach: () => {
					detach();
				}
			};
			this.pendingApprovals.set(approvalId, entry);
			const onAbort = () => {
				this.resolveApproval(approvalId, "cancelled");
			};
			request.signal.addEventListener("abort", onAbort, { once: true });
			detach = () => {
				request.signal.removeEventListener("abort", onAbort);
			};
			if (request.signal.aborted) onAbort();
		});
	}
	/**
	* Settle one pending approval exactly once.
	*
	* The file is withdrawn, the progress summary cleared, and the blocked promise
	* resolved in that order, so a `task` query or a client watching the directory
	* never sees the three disagree. Every path that ends a pending approval goes
	* through here, which is what makes a decision racing a cancel harmless.
	* @param approvalId - approval to settle.
	* @param answer - what to tell the host.
	*/
	async resolveApproval(approvalId, answer) {
		const entry = this.pendingApprovals.get(approvalId);
		if (entry === void 0) return;
		this.pendingApprovals.delete(approvalId);
		entry.detach();
		if (entry.attempt.pendingApprovalId === approvalId) {
			entry.attempt.pendingApprovalId = void 0;
			entry.attempt.progress.clearPendingApproval();
		}
		try {
			await entry.directory.dropApproval(approvalId);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot withdraw approval ${approvalId}: ${describe(error)}`);
		}
		entry.settle(answer);
	}
	/**
	* Withdraw every approval one attempt still has pending.
	*
	* Called when its turn is over: the operation can no longer proceed, so the
	* request file must not stay around to be answered.
	* @param attempt - the attempt that ended.
	*/
	async settleAttemptApprovals(attempt) {
		for (const [approvalId, entry] of [...this.pendingApprovals]) if (entry.attempt === attempt) await this.resolveApproval(approvalId, "cancelled");
	}
	/**
	* Remember one published approval id, so a late decision reads `expired`
	* rather than `unknown`.
	* @param approvalId - id this worker generated.
	*/
	rememberApproval(approvalId) {
		this.seenApprovals.add(approvalId);
		if (this.seenApprovals.size <= SEEN_APPROVAL_LIMIT) return;
		const oldest = this.seenApprovals.values().next().value;
		if (oldest !== void 0) this.seenApprovals.delete(oldest);
	}
	/**
	* Apply every approval decision the directory holds.
	*
	* Claimed decisions come first: a claim file is this worker's own leftover
	* from an acknowledgement that did not finish. A decision whose approval is no
	* longer pending is still acknowledged — silence would leave the client
	* waiting for a receipt that is not coming.
	* @param directory - bound directory.
	*/
	async answerApprovalDecisions(directory) {
		let claimed = [];
		try {
			claimed = await directory.listClaimedApprovalDecisions();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list claimed approval decisions: ${describe(error)}`);
		}
		for (const id of claimed) await this.answerApprovalDecision(directory, id);
		let published = [];
		try {
			published = await directory.listApprovalDecisions();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list approval decisions: ${describe(error)}`);
			return;
		}
		for (const id of published) {
			try {
				if (await directory.hasApprovalAck(id)) continue;
				if (!await directory.claimApprovalDecision(id)) continue;
			} catch (error) {
				this.options.logger.warn(`dsh-task-inbox: cannot take approval decision ${id}: ${describe(error)}`);
				continue;
			}
			await this.answerApprovalDecision(directory, id);
		}
	}
	/**
	* Apply one claimed decision, acknowledge it, then release the claim.
	*
	* Acknowledgement comes before release for the same reason as every other
	* channel: a failed write keeps the claim so the next scan retries, while a
	* silent failure would leave the client blocked.
	* @param directory - bound directory.
	* @param id - approval id.
	*/
	async answerApprovalDecision(directory, id) {
		let source;
		try {
			source = await directory.readClaimedApprovalDecision(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot read approval decision ${id}: ${describe(error)}`);
			return;
		}
		try {
			if (await directory.hasApprovalAck(id)) {
				await directory.dropApprovalDecisionClaim(id);
				return;
			}
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot inspect the acknowledgement for ${id}: ${describe(error)}`);
			return;
		}
		const { ack, answer } = this.approvalAckFor(id, source);
		try {
			await directory.publishApprovalAck(id, formatApprovalAck(ack));
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish the acknowledgement for ${id}: ${describe(error)}`);
			return;
		}
		if (answer !== void 0) await this.resolveApproval(id, answer);
		try {
			await directory.dropApprovalDecisionClaim(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`);
		}
	}
	/**
	* Build the acknowledgement one decision deserves.
	*
	* A malformed decision, a duplicate, and a decision for an approval this
	* process never generated all get a receipt; only the pending case produces
	* an answer for the blocked turn.
	* @param id - approval id.
	* @param source - complete decision file contents.
	* @returns the acknowledgement, plus what to tell the host when it applies.
	*/
	approvalAckFor(id, source) {
		const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs);
		const parsed = parseApprovalDecision(id, source);
		if (!parsed.ok) return { ack: {
			approvalId: id,
			taskId: "",
			ok: false,
			outcome: "unknown",
			worstCaseMs,
			error: parsed.error
		} };
		const decision = parsed.decision;
		const pending = this.pendingApprovals.get(id);
		if (pending === void 0) {
			const known = this.seenApprovals.has(id);
			return { ack: {
				approvalId: id,
				taskId: decision.taskId ?? "",
				ok: false,
				outcome: known ? "expired" : "unknown",
				worstCaseMs,
				error: known ? "this approval is no longer pending: the task finished, was cancelled, or the decision already applied" : "this worker never published an approval with that id"
			} };
		}
		return {
			ack: {
				approvalId: id,
				taskId: pending.task.id,
				ok: true,
				outcome: decision.decision === "allow" ? "allowed" : "rejected",
				worstCaseMs
			},
			answer: decision.decision === "allow" ? "allowed-once" : "rejected"
		};
	}
	/**
	* Publish one question batch and wait for the orchestrator's answer.
	*
	* The request file embeds the task's progress snapshot and the whole batch, so
	* the orchestrator can answer without spending a `task` query. While it waits
	* the attempt's progress reports the pending question, which is what keeps a
	* blocked turn from looking stalled.
	*
	* `forwardQuestions: false` delegates every batch to the host's own
	* answerers; that switch is read here, per request, so a settings edit reaches
	* a running worker.
	* @param attempt - the attempt whose turn is blocked.
	* @param request - the host's request.
	* @returns the answer to give the host.
	*/
	async requestQuestion(attempt, request) {
		if (!this.options.config().forwardQuestions) return { kind: "delegate" };
		const directory = this.directory;
		if (directory === void 0) return { kind: "delegate" };
		if (request.signal.aborted) return { kind: "cancelled" };
		if (request.questions.length === 0) return {
			kind: "cancelled",
			reason: "dsh-task-inbox was asked to forward an empty question batch"
		};
		const progress = this.snapshotFor(attempt.progress, 10, 0);
		const questionId = makeQuestionId(attempt.task.id);
		const first = request.questions[0];
		const intent = first?.intent?.kind;
		const document = {
			questionId,
			taskId: attempt.task.id,
			sessionId: progress.session_id ?? attempt.task.sessionId,
			questions: request.questions,
			...request.callId === void 0 ? {} : { callId: request.callId },
			...request.timed === true ? { timed: true } : {},
			...intent === void 0 ? {} : { intent },
			progress
		};
		try {
			await directory.publishQuestion(questionId, formatQuestionRequest(document));
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish question ${questionId}: ${describe(error)}`);
			return {
				kind: "cancelled",
				reason: `the question could not be published: ${describe(error)}`
			};
		}
		this.rememberQuestion(questionId);
		attempt.pendingQuestionId = questionId;
		attempt.progress.setPendingQuestion({
			question_id: questionId,
			question_count: request.questions.length,
			first_question: first?.question ?? "",
			intent: intent ?? null
		});
		return await new Promise((resolve) => {
			let detach = () => {};
			const entry = {
				questionId,
				task: attempt.task,
				attempt,
				directory,
				questions: request.questions,
				settle: resolve,
				detach: () => {
					detach();
				}
			};
			this.pendingQuestions.set(questionId, entry);
			const onAbort = () => {
				this.resolveQuestion(questionId, {
					kind: "cancelled",
					reason: "the question was withdrawn before it was answered"
				});
			};
			request.signal.addEventListener("abort", onAbort, { once: true });
			detach = () => {
				request.signal.removeEventListener("abort", onAbort);
			};
			if (request.signal.aborted) onAbort();
		});
	}
	/**
	* Settle one pending question exactly once.
	*
	* The file is withdrawn, the progress summary cleared, and the blocked promise
	* resolved in that order, so a `task` query or a client watching the directory
	* never sees the three disagree. Every path that ends a pending question goes
	* through here, which is what makes an answer racing a cancel harmless.
	* @param questionId - question to settle.
	* @param answer - what to tell the host.
	*/
	async resolveQuestion(questionId, answer) {
		const entry = this.pendingQuestions.get(questionId);
		if (entry === void 0) return;
		this.pendingQuestions.delete(questionId);
		entry.detach();
		if (entry.attempt.pendingQuestionId === questionId) {
			entry.attempt.pendingQuestionId = void 0;
			entry.attempt.progress.clearPendingQuestion();
		}
		try {
			await entry.directory.dropQuestion(questionId);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot withdraw question ${questionId}: ${describe(error)}`);
		}
		entry.settle(answer);
	}
	/**
	* Withdraw every question one attempt still has pending.
	*
	* Called when its turn is over: nobody is left to answer, so the request file
	* must not stay around to be filled in too late.
	* @param attempt - the attempt that ended.
	*/
	async settleAttemptQuestions(attempt) {
		for (const [questionId, entry] of [...this.pendingQuestions]) if (entry.attempt === attempt) await this.resolveQuestion(questionId, {
			kind: "cancelled",
			reason: "the task ended before the question was answered"
		});
	}
	/**
	* Remember one published question id, so a late answer reads `expired`
	* rather than `unknown`.
	* @param questionId - id this worker generated.
	*/
	rememberQuestion(questionId) {
		this.seenQuestions.add(questionId);
		if (this.seenQuestions.size <= SEEN_QUESTION_LIMIT) return;
		const oldest = this.seenQuestions.values().next().value;
		if (oldest !== void 0) this.seenQuestions.delete(oldest);
	}
	/**
	* Apply every question answer the directory holds.
	*
	* Claimed answers come first: a claim file is this worker's own leftover from
	* an acknowledgement that did not finish. An answer whose question is no
	* longer pending is still acknowledged — silence would leave the client
	* waiting for a receipt that is not coming.
	* @param directory - bound directory.
	*/
	async answerQuestionAnswers(directory) {
		let claimed = [];
		try {
			claimed = await directory.listClaimedQuestionAnswers();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list claimed question answers: ${describe(error)}`);
		}
		for (const id of claimed) await this.answerQuestion(directory, id);
		let published = [];
		try {
			published = await directory.listQuestionAnswers();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list question answers: ${describe(error)}`);
			return;
		}
		for (const id of published) {
			try {
				if (await this.questionAnswerSettled(directory, id)) continue;
				if (!await directory.claimQuestionAnswer(id)) continue;
			} catch (error) {
				this.options.logger.warn(`dsh-task-inbox: cannot take question answer ${id}: ${describe(error)}`);
				continue;
			}
			await this.answerQuestion(directory, id);
		}
	}
	/**
	* Test whether one answer file is already reflected in a receipt.
	*
	* A refusal deliberately leaves the question pending so a corrected batch can
	* be resubmitted, so only a resolved question makes its acknowledgement final.
	* @param directory - bound directory.
	* @param id - question id.
	* @returns whether a new answer file should be ignored.
	*/
	async questionAnswerSettled(directory, id) {
		if (this.pendingQuestions.has(id)) return false;
		return await directory.hasQuestionAck(id);
	}
	/**
	* Apply one claimed answer, acknowledge it, then release the claim.
	*
	* Acknowledgement comes before release for the same reason as every other
	* channel: a failed write keeps the claim so the next scan retries, while a
	* silent failure would leave the client blocked.
	* @param directory - bound directory.
	* @param id - question id.
	*/
	async answerQuestion(directory, id) {
		let source;
		try {
			source = await directory.readClaimedQuestionAnswer(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot read question answer ${id}: ${describe(error)}`);
			return;
		}
		try {
			if (await this.questionAnswerSettled(directory, id)) {
				await directory.dropQuestionAnswerClaim(id);
				return;
			}
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot inspect the acknowledgement for ${id}: ${describe(error)}`);
			return;
		}
		const { ack, result } = this.questionAnswerFor(id, source);
		try {
			await directory.publishQuestionAck(id, formatQuestionAck(ack));
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot publish the acknowledgement for ${id}: ${describe(error)}`);
			return;
		}
		if (result !== void 0) await this.resolveQuestion(id, result);
		try {
			await directory.dropQuestionAnswerClaim(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot release the claim for ${id}: ${describe(error)}`);
		}
	}
	/**
	* Build the acknowledgement one answer deserves.
	*
	* A malformed batch, a duplicate, and an answer for a question this process
	* never published all get a receipt; only a valid answer or cancel produces a
	* result for the blocked turn. An invalid answer is refused *without*
	* withdrawing the pending request, so the orchestrator can fix it and
	* resubmit under the same id.
	* @param id - question id.
	* @param source - complete answer file contents.
	* @returns the acknowledgement, plus what to tell the host when it applies.
	*/
	questionAnswerFor(id, source) {
		const worstCaseMs = answerBoundMs(this.options.config().sweepIntervalMs);
		const parsed = parseQuestionAnswer(id, source);
		if (!parsed.ok) return { ack: {
			questionId: id,
			taskId: "",
			ok: false,
			outcome: "unknown",
			worstCaseMs,
			error: parsed.error
		} };
		const answer = parsed.answer;
		const pending = this.pendingQuestions.get(id);
		if (pending === void 0) {
			const known = this.seenQuestions.has(id);
			return { ack: {
				questionId: id,
				taskId: answer.taskId ?? "",
				ok: false,
				outcome: known ? "expired" : "unknown",
				worstCaseMs,
				error: known ? "this question is no longer pending: the task finished, was cancelled, or the answer already applied" : "this worker never published a question with that id"
			} };
		}
		if (answer.action === "cancel") return {
			ack: {
				questionId: id,
				taskId: pending.task.id,
				ok: true,
				outcome: "cancelled",
				worstCaseMs
			},
			result: {
				kind: "cancelled",
				...answer.reason === void 0 ? {} : { reason: answer.reason }
			}
		};
		const validation = validateQuestionAnswers(pending.questions, answer.answers ?? []);
		if (validation !== void 0) return { ack: {
			questionId: id,
			taskId: pending.task.id,
			ok: false,
			outcome: "unknown",
			worstCaseMs,
			error: validation
		} };
		const answers = answer.answers ?? [];
		return {
			ack: {
				questionId: id,
				taskId: pending.task.id,
				ok: true,
				outcome: "answered",
				worstCaseMs
			},
			result: {
				kind: "answered",
				answers
			}
		};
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
			const parsed = parseTask(cancel.target, unstarted);
			const task = parsed.ok ? parsed.task : {
				id: cancel.target,
				cwd: "",
				sessionId: "",
				mode: "read-only",
				compact: false,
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
				case "session": return {
					queryId: id,
					kind: query.kind,
					target: query.target,
					worstCaseMs,
					payload: await this.sessionPayload(query.target)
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
	* Read one conversation's live state and context level.
	*
	* This is a read of a session's own log, not of this worker's memory: a
	* conversation that is cold is measured without being woken, which is what
	* makes the query safe to ask about a conversation nobody is using. A session
	* this process holds no Agent for is reported `cold` — including an id that
	* never existed, because telling those apart would need a durable read this
	* query deliberately does not depend on.
	* @param sessionId - conversation the query named.
	* @returns the reported state and whatever numbers could be read.
	*/
	async sessionPayload(sessionId) {
		const live = this.options.port.status(sessionId);
		const measurement = await this.measuredContext(sessionId);
		const tokens = measurement?.contextTokens;
		const window = measurement?.contextWindow;
		const ratio = contextRatio(tokens, window);
		return {
			session_id: sessionId,
			status: live ?? "cold",
			...tokens === void 0 ? {} : { context_tokens: tokens },
			...window === void 0 ? {} : { context_window: window },
			...ratio === void 0 ? {} : { context_ratio: ratio }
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
		const ratio = published.contextRatio ?? contextRatio(published.contextTokens, published.contextWindow);
		return {
			state: "finished",
			result: {
				status: published.status,
				session_id: published.sessionId,
				cwd: published.cwd,
				duration_sec: published.durationSec,
				error: published.error ?? null,
				...published.contextTokens === void 0 ? {} : { context_tokens: published.contextTokens },
				...published.contextWindow === void 0 ? {} : { context_window: published.contextWindow },
				...ratio === void 0 ? {} : { context_ratio: ratio },
				...published.compacted === void 0 ? {} : { compacted: published.compacted }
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
		return this.snapshotFor(progress, query.progressLimit, query.progressWindowSec);
	}
	/**
	* Build one progress snapshot, including the live context level.
	*
	* The context read is the port's synchronous one, taken from the live Agent's
	* own meter: a `task` query must answer in milliseconds, and an asynchronous
	* projection read would either delay the answer or wake a conversation. The
	* same block feeds a checkpoint report and an approval request, so a blocked
	* or long-running task tells the orchestrator how full its context is without
	* an extra query.
	* @param progress - the attempt's in-memory progress buffer.
	* @param limit - samples to report.
	* @param windowSec - sample window in seconds; `0` means unlimited.
	* @returns the snapshot to embed in an answer or approval request.
	*/
	snapshotFor(progress, limit, windowSec) {
		const context = this.liveContext(progress.runningSessionId);
		return progress.snapshot({
			limit,
			windowSec,
			maxChars: this.options.config().maxProgressChars,
			...context === void 0 ? {} : { context }
		});
	}
	/**
	* Read one live conversation's context level, without failing the answer.
	*
	* A port that cannot measure — a fake in a test, or a deployment with no
	* meter — leaves the fields out, and a port that throws on this session
	* loses a number rather than the whole query.
	* @param sessionId - conversation to measure, when one is known.
	* @returns the measurement, or `undefined`.
	*/
	liveContext(sessionId) {
		if (sessionId === void 0) return void 0;
		try {
			return this.options.port.liveContext?.(sessionId);
		} catch {
			return;
		}
	}
	/**
	* Read one conversation's context level for a result file.
	*
	* Unlike {@link liveContext} this may read a cold session's log, which is the
	* whole point: the conversation that just ran a task is usually still live,
	* but a task that ended in a cancelled turn may already have been released,
	* and its occupancy is still what the next dispatch needs to know.
	* @param sessionId - conversation the attempt ran in, or empty when none was.
	* @returns the measurement, or `undefined` when no service answered.
	*/
	async measuredContext(sessionId) {
		if (sessionId === "") return void 0;
		try {
			return await this.options.port.measure?.(sessionId);
		} catch {
			return;
		}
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
			const parsed = parseTask(id, source);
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
			cancelReason: void 0,
			pendingApprovalId: void 0,
			pendingQuestionId: void 0
		};
		this.runningTasks.set(task.id, attempt);
		let outcome;
		try {
			outcome = await dispatchTask(this.options.port, task, {
				signal: taskAbort.signal,
				onProgress: (event) => {
					attempt.progress.record(event);
				},
				onApproval: (request) => this.requestApproval(attempt, request),
				onQuestion: (request) => this.requestQuestion(attempt, request)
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
		const measurement = await this.measuredContext(outcome.sessionId);
		const tokens = measurement?.contextTokens;
		const window = measurement?.contextWindow;
		const ratio = contextRatio(tokens, window);
		const result = {
			taskId: task.id,
			status: outcome.status,
			sessionId: outcome.sessionId,
			cwd: task.cwd,
			durationSec: Math.max(0, Math.round((Date.now() - started) / 1e3)),
			...outcome.error === void 0 ? {} : { error: outcome.error },
			...tokens === void 0 ? {} : { contextTokens: tokens },
			...window === void 0 ? {} : { contextWindow: window },
			...ratio === void 0 ? {} : { contextRatio: ratio },
			...outcome.compacted === void 0 ? {} : { compacted: outcome.compacted },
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
			await this.settleAttemptApprovals(attempt);
			await this.settleAttemptQuestions(attempt);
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
		let approvals;
		try {
			approvals = await directory.listApprovals();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list pending approvals: ${describe(error)}`);
			return;
		}
		for (const id of approvals) try {
			await directory.dropApproval(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot clear stale approval ${id}: ${describe(error)}`);
		}
		let questions;
		try {
			questions = await directory.listQuestions();
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot list pending questions: ${describe(error)}`);
			return;
		}
		for (const id of questions) try {
			await directory.dropQuestion(id);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot clear stale question ${id}: ${describe(error)}`);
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
// src/compaction.ts
/**
* Failure text for a composition with no reachable compaction backend.
*
* Named after the fix rather than the symptom: a deployment that turned
* `compact: true` on needs to know which mount is missing, not merely that the
* task failed.
*/
const NO_COMPACTION_BACKEND_MESSAGE = "dsh-task-inbox cannot compact this conversation: no compaction backend is reachable from this composition. Web and desktop bundles mount compaction inside each agent preset (`cordis:group` with `isolate: { compaction: true }`), so mount @deepseek-ai/dsh-compaction-basic in the preset that starts the conversation, or dispatch without compact.";
/**
* Resolve the compaction backend that owns one conversation's context.
*
* The preset mount is consulted first because a web or desktop composition
* mounts compaction inside the preset that owns the Agent; the Agent's own
* context and the host context are the headless fallbacks. `undefined` means
* this composition reaches no backend at all, which is a refusal rather than a
* reason to admit the prompt uncompacted.
* @param ctx - plugin context, which sees only the host-plane composition.
* @param agent - the idle Agent whose surface would be compacted.
* @returns the backend, or `undefined` when this composition reaches none.
*/
function compactionFor(ctx, agent) {
	if (agent !== void 0) {
		const scoped = ctx.get("agentPresets")?.serviceFor(agent, "compaction");
		if (scoped !== void 0) return scoped;
	}
	return (agent === void 0 ? void 0 : agent.ctx.get("compaction")) ?? ctx.get("compaction");
}
/** Characters of one tool call's arguments kept for an approval request. */
const APPROVAL_TOOL_ARGUMENTS_CHARS = 2e3;
/** Marker appended to arguments cut to the display budget. */
const ARGUMENTS_CUT_MARKER = "\n…[+{removed} chars, truncated]";
/**
* Argument keys a hint may come from.
*
* A hint is a clue, not a transcript: only these keys are read, so a call whose
* arguments are one large blob yields nothing rather than a fragment of it.
*/
const HINT_KEYS = [
	{
		key: "path",
		kind: "path"
	},
	{
		key: "filePath",
		kind: "path"
	},
	{
		key: "file_path",
		kind: "path"
	},
	{
		key: "target",
		kind: "path"
	},
	{
		key: "filename",
		kind: "path"
	},
	{
		key: "file",
		kind: "path"
	},
	{
		key: "command",
		kind: "command"
	},
	{
		key: "cmd",
		kind: "command"
	},
	{
		key: "pattern",
		kind: "text"
	},
	{
		key: "query",
		kind: "text"
	},
	{
		key: "glob",
		kind: "text"
	},
	{
		key: "url",
		kind: "text"
	}
];
/**
* Tool names whose first useful argument is a command line.
*
* Used only to choose the search order: a shell tool that also carries a path
* should report what it runs, not what it runs it in. Every key is still
* searched either way, because tool names are open-ended.
*/
const COMMAND_TOOL_NAME = /bash|pwsh|powershell|shell|exec|command|terminal/iu;
/**
* Extract a compact, sanitized hint from one tool call's arguments.
*
* The hint answers "on what?" for a reader watching the recent-tool trail, and
* nothing else. A file path reports its basename, a command line its first
* three words, and anything else the compacted value; every result is
* single-line and cut to {@link PROGRESS_TOOL_HINT_CHARS}. Invalid JSON, a
* non-object root, or an unrecognized key yields `undefined` rather than a
* guess, so no argument text ever reaches a `task` answer through this path.
* @param toolName - tool being called; selects whether a command or a path is
*   reported first when the call carries both.
* @param rawArguments - the call's JSON argument string, as the model produced it.
* @returns the hint, or `undefined` when nothing safe is recognizable.
*/
function extractToolHint(toolName, rawArguments) {
	let parsed;
	try {
		parsed = JSON.parse(rawArguments);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	for (const entry of hintOrder(toolName)) {
		const value = argumentString(parsed, entry.key);
		if (value === void 0) continue;
		const hint = hintFor(entry.kind, value);
		if (hint !== void 0) return hint;
	}
}
/**
* Order the recognized keys for one tool.
* @param toolName - tool being called.
* @returns the keys, with the tool's own family searched first.
*/
function hintOrder(toolName) {
	const preferred = COMMAND_TOOL_NAME.test(toolName) ? "command" : "path";
	return [...HINT_KEYS.filter((entry) => entry.kind === preferred), ...HINT_KEYS.filter((entry) => entry.kind !== preferred)];
}
/**
* Read one string field out of parsed arguments.
* @param argumentsObject - parsed JSON object.
* @param key - field name to read.
* @returns the value, or `undefined` when absent or not a string.
*/
function argumentString(argumentsObject, key) {
	const value = Reflect.get(argumentsObject, key);
	return typeof value === "string" ? value : void 0;
}
/**
* Compact one value according to its key's family.
* @param kind - how the value is summarized.
* @param value - raw argument value.
* @returns the hint, or `undefined` when the value is empty.
*/
function hintFor(kind, value) {
	if (kind === "command") return commandHint(value);
	if (kind === "path") return pathHint(value);
	return textHint(value);
}
/**
* Summarize a file path as its basename.
* @param value - raw path.
* @returns the compacted basename, or `undefined` when empty.
*/
function pathHint(value) {
	const compact = collapseWhitespace(stripQuotes(value));
	if (compact === "") return void 0;
	return cutHintTail(compact.split(/[\\/]+/u).filter((segment) => segment !== "").at(-1) ?? compact);
}
/**
* Summarize a command line as its first three meaningful words.
* @param value - raw command.
* @returns the compacted command head, or `undefined` when empty.
*/
function commandHint(value) {
	const words = collapseWhitespace(value).split(" ").map((word) => stripQuotes(word)).filter((word) => word !== "").slice(0, 3);
	if (words.length === 0) return void 0;
	return cutHint(words.join(" "));
}
/**
* Summarize any other recognized value by compacting it.
* @param value - raw value.
* @returns the compacted value, or `undefined` when empty.
*/
function textHint(value) {
	const compact = collapseWhitespace(stripQuotes(value));
	return compact === "" ? void 0 : cutHint(compact);
}
/**
* Collapse every whitespace run to one space, so a value stays on one line.
* @param value - raw value.
* @returns the single-line value, trimmed.
*/
function collapseWhitespace(value) {
	return value.replace(/\s+/gu, " ").trim();
}
/**
* Remove one layer of surrounding quotes.
* @param value - raw value, or one word of a command line.
* @returns the value without leading and trailing quote runs.
*/
function stripQuotes(value) {
	return value.replace(/^["']+|["']+$/gu, "");
}
/**
* Cut a hint from the head, keeping the beginning.
* @param text - compacted value.
* @returns the value, cut to {@link PROGRESS_TOOL_HINT_CHARS} with an ellipsis.
*/
function cutHint(text) {
	if (text.length <= 40) return text;
	return `${text.slice(0, 39)}…`;
}
/**
* Cut a hint from the tail, keeping the end.
*
* A file name is more informative at its end, so a basename that does not fit
* the budget keeps its last characters rather than its first.
* @param text - compacted basename.
* @returns the value, cut to {@link PROGRESS_TOOL_HINT_CHARS} with an ellipsis.
*/
function cutHintTail(text) {
	if (text.length <= 40) return text;
	return `…${text.slice(text.length - 39)}`;
}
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
		},
		async measure(sessionId, signal) {
			return await measureSession(ctx, sessionId, signal);
		},
		liveContext(sessionId) {
			return liveContextLevel(ctx, sessionId);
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
* waiting for can be missed. Settlement is idempotent: a turn ending as the
* attempt is aborted cannot resolve twice, and the turn's own `turn/end`
* cannot overwrite an outcome already reported.
*
* There is no deadline here. The turn ends when its `turn/end` arrives or when
* the attempt's signal aborts, and that signal only fires for the upstream's
* own cancel or the plugin stopping — a slow but healthy turn is left alone.
*
* @param ctx - plugin context.
* @param sessionId - session to prompt.
* @param prompt - model-visible task text.
* @param options - sandbox mode and cancellation.
* @returns how the turn ended.
* @throws when admission itself fails; nothing was started in that case.
*/
async function runTurn(ctx, sessionId, prompt, options) {
	const controller = requireController(ctx);
	const target = sessionId;
	const parts = [];
	let turn;
	let settled = false;
	/** Whether the requested compaction ran, once the prompt is about to be admitted. */
	let compacted;
	let resolveOutcome = () => {};
	const outcome = new Promise((resolve) => {
		resolveOutcome = resolve;
	});
	const argumentsByCall = /* @__PURE__ */ new Map();
	const pendingApprovalSignals = /* @__PURE__ */ new Set();
	const pendingQuestionSignals = /* @__PURE__ */ new Set();
	let streamPhase;
	let streamAttempt;
	let streamReasoningChars = 0;
	let streamOutputChars = 0;
	let lastStreamFlushAt = 0;
	/**
	* Report the characters accumulated since the last flush.
	*
	* An empty flush reports nothing: a `stream` event with no characters would
	* claim activity that did not happen.
	* @param at - observation time of the flush.
	*/
	const flushStream = (at) => {
		const phase = streamPhase;
		if (phase === void 0 || streamReasoningChars === 0 && streamOutputChars === 0) return;
		options.onProgress({
			kind: "stream",
			at,
			phase,
			...streamReasoningChars === 0 ? {} : { reasoningChars: streamReasoningChars },
			...streamOutputChars === 0 ? {} : { outputChars: streamOutputChars }
		});
		streamReasoningChars = 0;
		streamOutputChars = 0;
		lastStreamFlushAt = at;
	};
	/**
	* Record one streamed fragment, flushing on a phase change or once a second.
	*
	* The phase transition is what a reader acts on, so it is never delayed; the
	* characters inside one phase are coalesced because a checkpoint only needs
	* the growth, not every delta. Characters queued before a transition are
	* reported under the phase that produced them, before the new one starts.
	* @param at - observation time.
	* @param phase - phase the fragment was produced in.
	* @param reasoningChars - reasoning characters in this fragment.
	* @param outputChars - output characters in this fragment.
	*/
	const observeStream = (at, phase, reasoningChars, outputChars) => {
		if (reasoningChars === 0 && outputChars === 0) return;
		const changed = streamPhase !== phase;
		if (changed) flushStream(at);
		streamPhase = phase;
		streamReasoningChars += reasoningChars;
		streamOutputChars += outputChars;
		if (changed || at - lastStreamFlushAt >= 1e3) flushStream(at);
	};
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
				if (turn !== void 0 && event.data.turn === turn) {
					argumentsByCall.set(String(event.data.callId), event.data.arguments);
					if (argumentsByCall.size > 50) {
						const oldest = argumentsByCall.keys().next().value;
						if (oldest !== void 0) argumentsByCall.delete(oldest);
					}
					const hint = extractToolHint(event.data.name, event.data.arguments);
					options.onProgress({
						kind: "tool",
						at: Date.now(),
						name: event.data.name,
						...hint === void 0 ? {} : { hint }
					});
				}
				return;
			case "tool/result":
				if (turn !== void 0 && event.data.turn === turn) options.onProgress({
					kind: "phase",
					at: Date.now(),
					phase: "waiting_api"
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
	const stopStream = ctx.on("agent/assistant-stream", ({ agent, frame }) => {
		if (agent.session.id !== target) return;
		if (frame.type === "start") {
			if (turn === void 0 || frame.turn !== turn) return;
			flushStream(Date.now());
			streamAttempt = String(frame.attemptId);
			streamPhase = void 0;
			streamReasoningChars = 0;
			streamOutputChars = 0;
			lastStreamFlushAt = 0;
			options.onProgress({
				kind: "phase",
				at: Date.now(),
				phase: "waiting_api"
			});
			return;
		}
		if (streamAttempt === void 0 || String(frame.attemptId) !== streamAttempt) return;
		if (frame.type === "end") {
			flushStream(Date.now());
			streamAttempt = void 0;
			streamPhase = void 0;
			return;
		}
		const chunk = frame.chunk;
		switch (chunk.type) {
			case "reasoning-delta":
				observeStream(Date.now(), "reasoning", chunk.text.length, 0);
				return;
			case "text-delta":
				observeStream(Date.now(), "responding", 0, chunk.text.length);
				return;
			case "tool-call-delta":
				observeStream(Date.now(), "tool_args_streaming", 0, chunk.argumentsDelta.length);
				return;
			case "usage": {
				const at = Date.now();
				flushStream(at);
				options.onProgress({
					kind: "usage",
					at,
					...chunk.usage.reasoningTokens === void 0 ? {} : { reasoningTokens: chunk.usage.reasoningTokens },
					...chunk.usage.outputTokens === void 0 ? {} : { outputTokens: chunk.usage.outputTokens }
				});
				return;
			}
			default: return;
		}
	});
	const stopRequestErrors = ctx.on("agent/request-error", async (payload, next) => {
		if (payload.agent.session.id !== target) return await next();
		const action = await next();
		if (action?.kind === "retry") options.onProgress({
			kind: "phase",
			at: Date.now(),
			phase: "retrying_api"
		});
		return action;
	});
	const stopApprovals = ctx.on("approval/request", async (request, next) => {
		if (request.agent.session.id !== target) return await next();
		const forward = options.onApproval;
		if (forward === void 0) return await next();
		const answer = await forwardApproval(forward, request, argumentsByCall, pendingApprovalSignals, options.signal);
		return answer === "delegate" ? await next() : answer;
	}, { prepend: true });
	const stopQuestions = ctx.on("user-questions/request", async (request, next) => {
		if (request.agent?.session.id !== target) return await next();
		const forward = options.onQuestion;
		if (forward === void 0) return await next();
		const result = await forwardQuestion(ctx, forward, request, pendingQuestionSignals, options.signal);
		if (result.kind === "answered") return { answers: [...result.answers] };
		if (result.kind === "delegate") return await next();
		throw questionCancelled(options.signal.aborted || request.signal?.aborted === true ? "ASK_ABORTED" : "ASK_CANCELLED", result.reason);
	}, { prepend: true });
	const onAbort = () => {
		const cause = options.signal.reason === "cancelled" ? "cancelled" : "plugin-stopped";
		cancelRunningTurn(ctx, target, cause === "cancelled" ? "cancelled by the upstream agent" : "plugin stopped");
		finish({
			kind: "aborted",
			cause
		});
	};
	/** Release every listener and forwarded request this attempt installed. */
	function release() {
		stopListening();
		stopStream();
		stopRequestErrors();
		stopApprovals();
		stopQuestions();
		for (const pending of pendingApprovalSignals) pending.abort();
		pendingApprovalSignals.clear();
		for (const pending of pendingQuestionSignals) pending.abort();
		pendingQuestionSignals.clear();
		options.signal.removeEventListener("abort", onAbort);
	}
	/** Report one outcome at most once and release every listener. */
	function finish(result) {
		if (settled) return;
		settled = true;
		release();
		resolveOutcome(result.kind === "settled" && compacted !== void 0 ? {
			...result,
			compacted
		} : result);
	}
	options.signal.addEventListener("abort", onAbort, { once: true });
	if (options.signal.aborted) onAbort();
	if (settled) return outcome;
	try {
		const agent = await applySandboxMode(ctx, controller, target, sandboxModeFor(options.mode));
		if (options.compact === true) {
			compacted = await compactBeforePrompt(ctx, agent, options);
			if (settled) return outcome;
		}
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
		if (settled) return outcome;
		settled = true;
		release();
		throw error;
	}
	return outcome;
}
/**
* Compact one conversation before its task prompt is admitted.
*
* The backend is resolved through the Agent rather than the host context,
* because web and desktop compositions mount compaction inside each agent
* preset; a host-only lookup would find nothing and every `compact: true` task
* would fail on exactly the deployments that use presets.
*
* Three refusals, all of them before the prompt: no backend, a backend that
* throws, and a compaction the attempt's own signal abandoned. The prompt is
* never admitted in any of them — an uncompacted prompt would spend the context
* the task asked to free.
* @param ctx - plugin context.
* @param agent - the idle Agent whose history is compacted.
* @param options - the attempt's cancellation.
* @returns whether a compaction actually happened; `false` means the backend
*   found no safe useful range and the prompt may proceed unchanged.
* @throws when this composition reaches no backend, or the compaction failed.
*/
async function compactBeforePrompt(ctx, agent, options) {
	const engine = compactionFor(ctx, agent);
	if (engine === void 0) throw new Error(NO_COMPACTION_BACKEND_MESSAGE);
	try {
		return await engine.compactNow(agent, options.signal) !== null;
	} catch (error) {
		if (options.signal.aborted) throw error;
		throw new Error(`dsh-task-inbox could not compact session ${JSON.stringify(agent.session.id)} before this task: ${errorMessage(error)}`);
	}
}
/**
* Render a thrown value without trusting its string coercion.
* @param error - thrown value.
* @returns a message safe to put in a result file.
*/
function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* Ask the orchestrator to answer one permission request.
*
* The forwarder gets its own signal, aborted when either the host's request or
* the whole attempt gives up. That is what lets the file side clean up: a
* pending `approval-<id>.md` must disappear both when the upstream cancels the
* task and when the host withdraws the question, and the forwarder needs one
* event that covers both.
*
* The answer is raced against that signal, so a request the host abandons
* settles as `cancelled` even if the orchestrator never writes a decision. Tool
* arguments are looked up by `callId` and cut to a display budget; the cache
* belongs to the turn and is dropped with it.
* @param forward - the plugin's approval sink.
* @param request - the host's request.
* @param argumentsByCall - arguments cached from this turn's tool calls.
* @param pending - controllers of approvals still waiting, so a turn ending can
*   withdraw them.
* @param attemptSignal - cancellation of the whole attempt.
* @returns the answer to give the host, `delegate` included.
*/
async function forwardApproval(forward, request, argumentsByCall, pending, attemptSignal) {
	if (attemptSignal.aborted || request.signal?.aborted === true) return "cancelled";
	const controller = new AbortController();
	pending.add(controller);
	const sources = [attemptSignal, ...request.signal === void 0 ? [] : [request.signal]];
	let resolveStopped = () => {};
	const stopped = new Promise((resolve) => {
		resolveStopped = () => {
			resolve("cancelled");
		};
	});
	const onAbort = () => {
		controller.abort();
		resolveStopped();
	};
	for (const source of sources) source.addEventListener("abort", onAbort, { once: true });
	if (sources.some((source) => source.aborted)) onAbort();
	const rawArguments = request.callId === void 0 ? void 0 : argumentsByCall.get(String(request.callId));
	const requestInfo = {
		toolName: request.toolName,
		...request.callId === void 0 ? {} : { callId: String(request.callId) },
		...request.reason === void 0 || request.reason === "" ? {} : { reason: request.reason },
		...request.displayReason === void 0 ? {} : { displayReason: request.displayReason.en },
		...rawArguments === void 0 ? {} : { toolArguments: truncateText(rawArguments, APPROVAL_TOOL_ARGUMENTS_CHARS, ARGUMENTS_CUT_MARKER) },
		signal: controller.signal
	};
	try {
		const answer = Promise.resolve().then(() => forward(requestInfo)).catch(() => "cancelled");
		return await Promise.race([answer, stopped]);
	} finally {
		for (const source of sources) source.removeEventListener("abort", onAbort);
		pending.delete(controller);
	}
}
/**
* Ask the orchestrator to answer one structured user question.
*
* The forwarder gets its own signal, aborted when either the host's request or
* the whole attempt gives up. That is what lets the file side clean up: a
* pending `question-<id>.md` must disappear both when the upstream cancels the
* task and when the host withdraws the question.
*
* A timed wait is claimed while the question is forwarded: the host's own
* countdown pauses as long as the claim stream is open, and the claim is
* released in `finally` — before a delegated request reaches the next answerer,
* so the GUI never inherits a paused clock it did not create.
* @param ctx - plugin context.
* @param forward - the plugin's question sink.
* @param request - the host's request.
* @param pending - controllers of questions still waiting, so a turn ending can
*   withdraw them.
* @param attemptSignal - cancellation of the whole attempt.
* @returns the answer to give the host, `delegate` included.
*/
async function forwardQuestion(ctx, forward, request, pending, attemptSignal) {
	if (attemptSignal.aborted || request.signal?.aborted === true) return { kind: "cancelled" };
	const controller = new AbortController();
	pending.add(controller);
	const sources = [attemptSignal, ...request.signal === void 0 ? [] : [request.signal]];
	let resolveStopped = () => {};
	const stopped = new Promise((resolve) => {
		resolveStopped = () => {
			resolve({ kind: "cancelled" });
		};
	});
	const onAbort = () => {
		controller.abort();
		resolveStopped();
	};
	for (const source of sources) source.addEventListener("abort", onAbort, { once: true });
	if (sources.some((source) => source.aborted)) onAbort();
	const claim = holdTimedWait(ctx, request);
	const requestInfo = {
		questions: request.questions,
		...request.wait?.callId === void 0 ? {} : { callId: String(request.wait.callId) },
		...request.wait?.timed === true ? { timed: true } : {},
		signal: controller.signal
	};
	try {
		const answer = Promise.resolve().then(() => forward(requestInfo)).catch((error) => ({
			kind: "cancelled",
			reason: `dsh-task-inbox could not answer this question: ${errorMessage(error)}`
		}));
		return await Promise.race([answer, stopped]);
	} finally {
		for (const source of sources) source.removeEventListener("abort", onAbort);
		claim?.abort();
		pending.delete(controller);
	}
}
/**
* Claim one timed wait so the host's countdown pauses while it is forwarded.
*
* Best-effort by design: a composition without the service, without
* `attachWait`, or with a stream that throws immediately simply keeps the host's
* original deadline. Losing the pause costs time, not the question.
* @param ctx - plugin context.
* @param request - the host's request.
* @returns the controller whose abort releases the claim, or `undefined`.
*/
function holdTimedWait(ctx, request) {
	if (request.wait?.timed !== true || request.agent === void 0) return void 0;
	const service = ctx.get("userQuestions");
	if (service?.attachWait === void 0) return void 0;
	const claim = new AbortController();
	try {
		consumeWait(service.attachWait(request.agent, String(request.wait.callId), claim.signal));
	} catch {
		return;
	}
	return claim;
}
/**
* Drain one claim stream in the background until it closes.
*
* Nothing is done with the frames: the host computes the remaining duration for
* its own UI, and this plugin only needs the stream to stay open. Every error —
* an abort, a closed wait, a transport failure — ends the drain quietly.
* @param stream - the value `attachWait` returned.
*/
async function consumeWait(stream) {
	try {
		const resolved = await stream;
		if (resolved === null || typeof resolved !== "object") return;
		const iterator = resolved[Symbol.asyncIterator]();
		for (;;) if ((await iterator.next()).done === true) return;
	} catch {}
}
/**
* Build the error the host recognizes as its own cancellations.
*
* Duck-typed on purpose: importing `@deepseek-ai/dsh-user-questions` for its
* class would load a second copy of a package that owns process-level state.
* The host's `restoreUserQuestionError` reads exactly these two fields.
* @param code - which host failure this answer maps onto.
* @param reason - the upstream's own explanation, when it gave one.
* @returns the error to throw out of the answerer.
*/
function questionCancelled(code, reason) {
	const base = code === "ASK_ABORTED" ? "ask_user_question was aborted before the user answered" : "the user cancelled ask_user_question";
	const message = code === "ASK_CANCELLED" && reason !== void 0 && reason !== "" ? `${base}: ${reason}` : base;
	return Object.assign(new Error(message), {
		name: "UserQuestionError",
		code
	});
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
* @returns the idle Agent that will run the turn, so a pre-dispatch compaction
*   can resolve its preset-scoped backend from the same Agent.
* @throws when a cold session cannot be resumed; the prompt would fail for the
*   same reason, and a turn admitted without the mode would break the contract.
*/
async function applySandboxMode(ctx, controller, target, mode) {
	const live = ctx.agents.get(target);
	if (live !== void 0) {
		live.session.append("sandbox/mode", { mode });
		return live;
	}
	const resolved = await controller.resolveAgent(target);
	if ("error" in resolved) throw new Error(`dsh-task-inbox could not resume session ${JSON.stringify(target)} to set its sandbox mode: ${resolved.error.message}`);
	resolved.agent.session.append("sandbox/mode", { mode });
	return resolved.agent;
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
export { APPROVAL_ACK_OUTCOMES, APPROVAL_ACK_PREFIX, APPROVAL_DECISIONS, APPROVAL_DECISION_PREFIX, APPROVAL_PREFIX, ARCHIVE_DIR_NAME, CANCEL_OUTCOMES, COMPACT_WITHOUT_SESSION, Config, NO_COMPACTION_BACKEND_MESSAGE, PROGRESS_BUFFER_CAPACITY, PROGRESS_DEFAULT_LIMIT, PROGRESS_ENTRY_CHARS, PROGRESS_MAX_LIMIT, PROGRESS_PHASES, PROGRESS_RECENT_TOOLS_CAPACITY, PROGRESS_TOOL_HINT_CHARS, ProgressBuffer, QUERY_KINDS, QUESTION_ACK_OUTCOMES, QUESTION_ACK_PREFIX, QUESTION_ACTIONS, QUESTION_ANSWER_PREFIX, QUESTION_PREFIX, RESERVED_APPROVAL_ID_PREFIXES, RESERVED_QUESTION_ID_PREFIXES, SESSION_STATES, answerBoundMs, answerFileName, apply, approvalAckFileName, approvalDecisionFileName, approvalFileName, cancelAckFileName, cancelFileName, compactionFor, composePrompt, contextRatio, defaultInboxDir, dispatchTask, formatAnswer, formatApprovalAck, formatApprovalDecision, formatApprovalRequest, formatCancelAck, formatQuestionAck, formatQuestionAnswer, formatQuestionRequest, formatResult, inject, isApprovalId, isFileId, isQuestionId, liveContextLevel, makeApprovalId, makeQuestionId, measureSession, measurementFromMeter, measurementFromProjection, name, parseApprovalDecision, parseApprovalRequest, parseCancel, parseQuery, parseQuestionAnswer, parseQuestionRequest, parseResult, parseTask, plainConfig, queryFileName, questionAckFileName, questionAnswerFileName, questionFileName, readProjectionMeasurement, resultFileName, startupInboxDir, taskFileName, validateQuestionAnswers };

//# sourceMappingURL=index.js.map