import z from "@deepseek-ai/schemastery";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
// src/config.ts
/** Directory name of the default harness home, under the OS home. */
const DSH_HOME_DIR_NAME = ".dsh";
/** Directory name of the inbox inside the harness home. */
const INBOX_DIR_NAME = "inbox";
/** Discovery file the client reads to find a running server. */
const ENDPOINT_FILE_NAME = "server.json";
/**
* Resolve the discovery file a deployment gets when it names none.
*
* A harness-level file rather than a project one: the endpoint is the rendezvous
* with an upstream agent, and that agent addresses one machine, not one project.
* Tasks carry their own `cwd`, so nothing about the file's location constrains
* where work happens.
*
* The order — `DSH_INBOX_ENDPOINT`, then `$DSH_INBOX_DIR/server.json`, then
* `$DSH_HOME/inbox/server.json`, then `~/.dsh/inbox/server.json` — keeps the
* client and this server resolving the same file from one exported variable. A
* bare variable is used verbatim: this side never rewrites a path the other side
* composed.
* @param env - environment to read the variables from.
* @returns the default discovery file path.
*/
function defaultEndpointFile(env = process.env) {
	const named = env.DSH_INBOX_ENDPOINT?.trim();
	if (named !== void 0 && named !== "") return named;
	const inbox = env.DSH_INBOX_DIR?.trim();
	if (inbox !== void 0 && inbox !== "") return join(inbox, ENDPOINT_FILE_NAME);
	const configured = env.DSH_HOME?.trim();
	const home = configured !== void 0 && configured !== "" ? configured : join(homedir(), DSH_HOME_DIR_NAME);
	return join(home, INBOX_DIR_NAME, ENDPOINT_FILE_NAME);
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
		port: config.port.get(),
		autoStart: config.autoStart.get(),
		endpointFile: config.endpointFile.get(),
		forwardApprovals: config.forwardApprovals.get(),
		forwardQuestions: config.forwardQuestions.get(),
		maxResultChars: config.maxResultChars.get(),
		maxProgressChars: config.maxProgressChars.get(),
		maxFinishedTasks: config.maxFinishedTasks.get()
	};
}
/**
* Resolve the discovery file one settings snapshot describes.
*
* An explicitly named file wins verbatim; otherwise the environment decides, so
* a deployment that exports one variable gets the client and the server pointing
* at the same path rather than a second setting an operator must keep in sync.
* @param settings - resolved configuration.
* @param env - environment to read the fallback variables from.
* @returns the absolute-or-relative path the server writes.
*/
function resolveEndpointFile(settings, env = process.env) {
	const named = settings.endpointFile.trim();
	return named === "" ? defaultEndpointFile(env) : named;
}
/**
* Schema for {@link InboxConfigInput}.
*
* The defaults describe a worker that is already serving when it loads:
* `autoStart` is on, so the discovery file appears without anyone typing a
* command and a restart is invisible to the upstream. A deployment that is not
* serving an upstream agent turns that off. The port defaults to `0`, so two
* harnesses never fight over a fixed number; the client reads the real one from
* the discovery file.
*/
const Config = z.object({
	port: z.natural().max(65535).default(0).volatile(),
	autoStart: z.boolean().default(true).volatile(),
	endpointFile: z.string().default("").volatile(),
	forwardApprovals: z.boolean().default(true).volatile(),
	forwardQuestions: z.boolean().default(true).volatile(),
	maxResultChars: z.natural().min(1).default(2e4).volatile(),
	maxProgressChars: z.natural().min(1).default(2e3).volatile(),
	maxFinishedTasks: z.natural().min(1).default(200).volatile()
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
* The task vocabulary shared by the wire surface and the worker.
*
* What used to be a file contract is now JSON over loopback, so the names of
* files and the frontmatter rules are gone. What remains is the part both sides
* still have to agree on: the task shape, the two terminal states, the three
* behaviours, the rule for a safe task id, and the result truncation marker.
*
* @module dsh-task-inbox/protocol
*/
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
* An id becomes part of a URL path and may still be interpolated into a file
* name by a client that keeps its own log, so it is restricted to characters
* that are portable across filesystems and never spell a traversal. A leading
* `.` is excluded so an id can never produce a hidden file.
*/
const FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
/** Suffix a file-protocol claim used to append; still refused so old ids never reappear. */
const LEGACY_CLAIM_SUFFIX = ".running";
/**
* Test whether one string can be used as a task id.
*
* The rule is shared by every id the plugin generates or accepts, so one
* validator decides what a client may name.
* @param id - candidate id.
* @returns whether the id is usable.
*/
function isFileId(id) {
	return FILE_ID_PATTERN.test(id) && !id.endsWith(".tmp") && !id.endsWith(LEGACY_CLAIM_SUFFIX);
}
/**
* Cut model output down to the budget a result may use.
* @param text - complete model output.
* @param maxChars - configured budget.
* @returns the text, or its head plus a marker naming what was removed.
*/
function truncateResult(text, maxChars) {
	return truncateText(text, maxChars, "\n\n[truncated: {removed} characters omitted by dsh-task-inbox; raise maxResultChars to keep more]");
}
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
// src/remote.ts
/**
* Failure for "no remote-development service is mounted".
*
* Tagged with a stable `code` so the HTTP surface can answer
* `remote-development-unavailable` without comparing message text.
*/
var RemoteDevelopmentUnavailableError = class extends Error {
	/** Stable failure code the transport reports. */
	code = "remote-development-unavailable";
	/**
	* @param message - what the caller tried to do without the service.
	*/
	constructor(message) {
		super(message);
		this.name = "RemoteDevelopmentUnavailableError";
	}
};
/**
* Test whether one thrown value is the unavailable-remote failure.
* @param error - thrown value.
* @returns whether it carries this module's unavailable code.
*/
function isRemoteDevelopmentUnavailable(error) {
	return error instanceof RemoteDevelopmentUnavailableError || typeof error === "object" && error !== null && error.code === "remote-development-unavailable";
}
/**
* Render one remote target as `user@host:/remote/path` or `wsl:<distro>:/remote/path`.
*
* For SSH, port `22` is the SSH default and is left out — it is noise in every
* line a human reads — while any other port is spelled
* `user@host:port:/remote/path` so the coordinates stay unambiguous.
*
* A WSL anchor's transport coordinates are meaningless (`host` is a synthetic
* `wsl`, `port` is `0`), so a WSL target is always rendered from its
* distribution (falling back to the host, then `default`) as
* `wsl:<distro>:<remotePath>`. An absent `kind` means `'ssh'`, preserving the
* behavior of older remote-development releases.
* @param info - remote coordinates to render.
* @returns the target text.
*/
function formatRemoteTarget(info) {
	if (info.kind === "wsl") return `wsl:${info.distro || info.host || "default"}:${info.remotePath}`;
	return info.port === 22 ? `${info.username}@${info.host}:${info.remotePath}` : `${info.username}@${info.host}:${String(info.port)}:${info.remotePath}`;
}
/**
* Build the lazy remote port over one plugin context.
*
* `ctx.get('remoteDevelopment')` is read on every call, never captured at
* construction: the remote plugin may load after this one, unload, or be
* hot-reloaded, and a captured service would go stale in each of those cases.
* Reads that can answer "nothing" (`anchorForPath`, `isAvailable`) do so when
* no service is mounted; the operations that need a machine or an anchor throw
* {@link RemoteDevelopmentUnavailableError}.
* @param ctx - plugin context.
* @returns the port to inject into the worker engine.
*/
function createRemotePort(ctx) {
	const service = () => ctx.get("remoteDevelopment");
	const requireService = (what) => {
		const found = service();
		if (found === void 0) throw new RemoteDevelopmentUnavailableError(`remote-development-unavailable: cannot ${what} because the remote-development service (dsh-remote-development) is not mounted in this composition`);
		return found;
	};
	return {
		isAvailable() {
			return service() !== void 0;
		},
		listMachines() {
			return requireService("list remote machines").listMachines();
		},
		listAnchors() {
			return requireService("list remote anchors").listAnchors();
		},
		ensureAnchor(machineQuery, remotePath) {
			return requireService("ensure a remote anchor").ensureAnchor(machineQuery, remotePath);
		},
		anchorForPath(localPath) {
			const found = service();
			return found === void 0 ? null : found.anchorForPath(localPath);
		}
	};
}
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
		},
		sessionCwd(sessionId) {
			return ctx.agents.get(sessionId)?.session.header.cwd;
		},
		listSessions() {
			const remotePort = createRemotePort(ctx);
			return ctx.agents.list().map((agent) => {
				const sessionId = agent.session.id;
				const measurement = liveContextLevel(ctx, sessionId);
				const tokens = measurement?.contextTokens;
				const window = measurement?.contextWindow;
				const ratio = contextRatio(tokens, window);
				const cwd = agent.session.header.cwd;
				let remote;
				if (cwd !== void 0) try {
					const anchor = remotePort.anchorForPath(cwd);
					if (anchor !== null) remote = formatRemoteTarget(anchor);
				} catch {
					remote = void 0;
				}
				return {
					session_id: sessionId,
					state: agent.status,
					...cwd === void 0 ? {} : { cwd },
					...remote === void 0 ? {} : { remote },
					...tokens === void 0 ? {} : { context_tokens: tokens },
					...window === void 0 ? {} : { context_window: window },
					...ratio === void 0 ? {} : { context_ratio: ratio }
				};
			});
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
// src/exec.ts
/** Timeout an exec call applies when the caller names none, in milliseconds. */
const DEFAULT_EXEC_TIMEOUT_MS = 3e4;
/** Shortest timeout an exec caller may name, in milliseconds. */
const MIN_EXEC_TIMEOUT_MS = 1e3;
/** Longest timeout an exec caller may name, in milliseconds. */
const MAX_EXEC_TIMEOUT_MS = 6e5;
/**
* Failure for "no shell service is mounted".
*
* Tagged with a stable `code` so the HTTP surface can answer `503
* shell-unavailable` without comparing message text.
*/
var ShellUnavailableError = class extends Error {
	/** Stable failure code the transport reports. */
	code = "shell-unavailable";
	/**
	* @param message - what the caller tried to do without the service.
	*/
	constructor(message) {
		super(message);
		this.name = "ShellUnavailableError";
	}
};
/**
* Test whether one thrown value is the shell-unavailable failure.
* @param error - thrown value.
* @returns whether it carries this module's unavailable code.
*/
function isShellUnavailableError(error) {
	return error instanceof ShellUnavailableError || typeof error === "object" && error !== null && error.code === "shell-unavailable";
}
/**
* Read the text of one captured stream.
* @param output - collected output record, or plain text from a leaner executor.
* @returns the stream's text.
*/
function outputText(output) {
	return typeof output === "string" ? output : output.text ?? "";
}
/**
* Read whether one captured stream lost bytes to its budget.
* @param output - collected output record, or plain text.
* @returns whether the stream was truncated.
*/
function outputTruncated(output) {
	return typeof output === "string" ? false : output.truncated === true;
}
/**
* Build the lazy exec port over one plugin context.
*
* `ctx.get('shell')` is read on every execution, never captured at
* construction: the shell executor may load after this plugin, unload, or be
* hot-reloaded, and a captured executor would go stale in each of those cases.
* When no executor is mounted the execution throws
* {@link ShellUnavailableError} rather than guessing at a process API.
* @param ctx - plugin context.
* @returns the port to inject into the worker engine.
*/
function createExecPort(ctx) {
	const service = () => ctx.get("shell");
	const run = async (input) => {
		const shell = service();
		if (shell === void 0) throw new ShellUnavailableError("shell-unavailable: cannot execute a command because the shell service (@deepseek-ai/dsh-shell) is not mounted in this composition");
		const mode = input.mode ?? "read-only";
		const timeoutMs = input.timeoutMs ?? 3e4;
		const startedAt = Date.now();
		const spec = await shell.resolve({
			command: input.command.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n"),
			workdir: input.cwd,
			timeoutMs,
			...input.signal === void 0 ? {} : { signal: input.signal },
			sandboxPolicy: {
				mode: sandboxModeFor(mode),
				workspaceRoot: input.cwd,
				writableRoots: mode === "edit" ? [input.cwd] : [],
				...mode === "edit" ? { additionalWritableRoots: [input.cwd] } : {}
			}
		});
		const res = await (await shell.execute(spec)).result();
		const stdoutTruncated = outputTruncated(res.stdout);
		const stderrTruncated = outputTruncated(res.stderr);
		return {
			ok: res.exitCode === 0 && res.timedOut !== true && res.aborted !== true,
			cwd: input.cwd,
			...input.remote === void 0 ? {} : { remote: input.remote },
			exitCode: res.exitCode ?? null,
			signal: res.signal ?? null,
			timedOut: res.timedOut === true,
			aborted: res.aborted === true,
			durationMs: Math.max(0, Date.now() - startedAt),
			stdout: outputText(res.stdout),
			stderr: outputText(res.stderr),
			...stdoutTruncated ? { stdoutTruncated: true } : {},
			...stderrTruncated ? { stderrTruncated: true } : {}
		};
	};
	return {
		isAvailable() {
			return service() !== void 0;
		},
		execute: run,
		exec: run
	};
}
// src/fs.ts
/** Default line window size for `readFile` when `endLine` is omitted. */
const DEFAULT_FS_READ_LINES = 200;
/** Default character cap for `readFile` content. */
const DEFAULT_FS_READ_MAX_CHARS = 16e3;
/** Minimum allowed `maxChars` for `readFile`. */
const MIN_FS_READ_MAX_CHARS = 256;
/** Maximum allowed `maxChars` for `readFile`. */
const MAX_FS_READ_MAX_CHARS = 2e5;
/** Failure for "no `ctx.fs` service is mounted". */
var FsUnavailableError = class extends Error {
	code = "fs-unavailable";
	constructor(message) {
		super(message);
		this.name = "FsUnavailableError";
	}
};
/** Failure carrying a host-compatible `FS_*` error code. */
var FsOperationError = class extends Error {
	code;
	constructor(message, code) {
		super(message);
		this.name = "FsOperationError";
		this.code = code;
	}
};
/** Test whether a thrown value is {@link FsUnavailableError}. */
function isFsUnavailableError(error) {
	return error instanceof FsUnavailableError || typeof error === "object" && error !== null && error.code === "fs-unavailable";
}
/** Read a string `.code` from any thrown error, if present. */
function fsErrorCode(error) {
	if (typeof error !== "object" || error === null) return void 0;
	const code = error.code;
	return typeof code === "string" && code !== "" ? code : void 0;
}
/**
* Split text into logical lines without creating a phantom trailing line for a
* final newline.
* @param text - UTF-8 text.
* @returns array of lines without line terminators.
*/
function splitLines(text) {
	if (text.length === 0) return [];
	const parts = text.replace(/\r\n?/gu, "\n").split("\n");
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts;
}
function detectCrlf(raw) {
	const sample = raw.slice(0, 4096);
	const crlf = sample.split("\r\n").length - 1;
	return crlf > sample.split("\n").length - 1 - crlf;
}
function countOccurrences(content, needle) {
	let count = 0;
	let index = 0;
	for (;;) {
		const found = content.indexOf(needle, index);
		if (found === -1) return count;
		count += 1;
		index = found + needle.length;
	}
}
/**
* Build a compact unified diff with hunk headers (`@@ -a,b +c,d @@`) and
* `contextLines` surrounding context lines, using only pure JS.
* @param before - normalized LF text before the edit.
* @param after - normalized LF text after the edit.
* @param contextLines - unchanged context lines kept around each change.
* @returns unified diff text (empty string when identical).
*/
function buildCompactUnifiedDiff(before, after, contextLines = 2) {
	const oldLines = splitLines(before);
	const newLines = splitLines(after);
	if (oldLines.length === newLines.length && oldLines.every((line, i) => line === newLines[i])) return "";
	let prefix = 0;
	const minLen = Math.min(oldLines.length, newLines.length);
	while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;
	let suffix = 0;
	while (suffix < minLen - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1;
	const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
	const newMid = newLines.slice(prefix, newLines.length - suffix);
	const ops = [];
	for (let i = 0; i < prefix; i += 1) ops.push({
		kind: " ",
		line: oldLines[i]
	});
	if (oldMid.length * newMid.length <= 4e5) {
		const m = oldMid.length;
		const n = newMid.length;
		const dp = new Int32Array((m + 1) * (n + 1));
		const stride = n + 1;
		for (let i = m - 1; i >= 0; i -= 1) for (let j = n - 1; j >= 0; j -= 1) if (oldMid[i] === newMid[j]) dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
		else {
			const down = dp[(i + 1) * stride + j];
			const right = dp[i * stride + (j + 1)];
			dp[i * stride + j] = down >= right ? down : right;
		}
		let i = 0;
		let j = 0;
		while (i < m || j < n) if (i < m && j < n && oldMid[i] === newMid[j]) {
			ops.push({
				kind: " ",
				line: oldMid[i]
			});
			i += 1;
			j += 1;
		} else if (i < m && (j === n || dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)])) {
			ops.push({
				kind: "-",
				line: oldMid[i]
			});
			i += 1;
		} else {
			ops.push({
				kind: "+",
				line: newMid[j]
			});
			j += 1;
		}
	} else {
		for (const line of oldMid) ops.push({
			kind: "-",
			line
		});
		for (const line of newMid) ops.push({
			kind: "+",
			line
		});
	}
	for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) ops.push({
		kind: " ",
		line: oldLines[i]
	});
	const changeIndices = [];
	for (let idx = 0; idx < ops.length; idx += 1) if (ops[idx].kind !== " ") changeIndices.push(idx);
	if (changeIndices.length === 0) return "";
	const ranges = [];
	for (const idx of changeIndices) {
		const start = Math.max(0, idx - contextLines);
		const end = Math.min(ops.length - 1, idx + contextLines);
		const prev = ranges[ranges.length - 1];
		if (prev !== void 0 && start <= prev.end + 1) prev.end = end;
		else ranges.push({
			start,
			end
		});
	}
	const oldPos = new Array(ops.length);
	const newPos = new Array(ops.length);
	let oLine = 1;
	let nLine = 1;
	for (let idx = 0; idx < ops.length; idx += 1) {
		oldPos[idx] = oLine;
		newPos[idx] = nLine;
		const kind = ops[idx].kind;
		if (kind !== "+") oLine += 1;
		if (kind !== "-") nLine += 1;
	}
	const out = [];
	for (const range of ranges) {
		let oldCount = 0;
		let newCount = 0;
		for (let idx = range.start; idx <= range.end; idx += 1) {
			const kind = ops[idx].kind;
			if (kind !== "+") oldCount += 1;
			if (kind !== "-") newCount += 1;
		}
		const oldStart = oldCount === 0 ? Math.max(0, oldPos[range.start] - 1) : oldPos[range.start];
		const newStart = newCount === 0 ? Math.max(0, newPos[range.start] - 1) : newPos[range.start];
		out.push(`@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`);
		for (let idx = range.start; idx <= range.end; idx += 1) {
			const op = ops[idx];
			out.push(`${op.kind}${op.line}`);
		}
	}
	return out.join("\n");
}
function buildSandboxPolicy(mode, cwd) {
	return {
		mode: sandboxModeFor(mode),
		workspaceRoot: cwd,
		writableRoots: mode === "edit" ? [cwd] : [],
		...mode === "edit" ? { additionalWritableRoots: [cwd] } : {}
	};
}
/**
* Build the lazy filesystem port over one plugin context.
* @param ctx - plugin context.
* @returns the port to inject into {@link WorkerEngine}.
*/
function createFsPort(ctx) {
	const service = () => ctx.get("fs");
	const requireFs = () => {
		const fs = service();
		if (fs === void 0) throw new FsUnavailableError("fs-unavailable: cannot perform file operations because the filesystem service (@deepseek-ai/dsh-fs) is not mounted in this composition");
		return fs;
	};
	return {
		isAvailable() {
			return service() !== void 0;
		},
		async readFile(input) {
			const fs = requireFs();
			const target = await fs.resolve(input.path, {
				cwd: input.cwd,
				...input.signal === void 0 ? {} : { signal: input.signal }
			});
			const stat = fs.stat === void 0 ? void 0 : await fs.stat(target, input.signal);
			const allLines = splitLines(await fs.readText(target, input.signal));
			const totalLines = allLines.length;
			const maxChars = Math.min(MAX_FS_READ_MAX_CHARS, Math.max(256, input.maxChars ?? 16e3));
			if (totalLines === 0) return {
				ok: true,
				path: target.displayPath,
				cwd: input.cwd,
				...input.remote === void 0 ? {} : { remote: input.remote },
				totalLines: 0,
				startLine: 0,
				endLine: 0,
				truncated: false,
				...stat?.version === void 0 ? {} : { version: stat.version },
				content: ""
			};
			const requestedStart = Math.max(1, input.startLine ?? 1);
			const startLine = Math.min(requestedStart, totalLines);
			const requestedEnd = input.endLine ?? startLine + 200 - 1;
			const clampedEnd = Math.min(totalLines, Math.max(startLine, requestedEnd));
			const selected = [];
			let usedChars = 0;
			let truncated = clampedEnd < totalLines;
			let actualEnd = startLine - 1;
			for (let lineNo = startLine; lineNo <= clampedEnd; lineNo += 1) {
				const line = allLines[lineNo - 1];
				const addition = selected.length === 0 ? line.length : line.length + 1;
				if (usedChars + addition > maxChars) {
					if (selected.length === 0) {
						selected.push(line.slice(0, maxChars));
						actualEnd = lineNo;
					}
					truncated = true;
					break;
				}
				selected.push(line);
				usedChars += addition;
				actualEnd = lineNo;
			}
			return {
				ok: true,
				path: target.displayPath,
				cwd: input.cwd,
				...input.remote === void 0 ? {} : { remote: input.remote },
				totalLines,
				startLine,
				endLine: actualEnd,
				truncated,
				...stat?.version === void 0 ? {} : { version: stat.version },
				content: selected.join("\n")
			};
		},
		async editFile(input) {
			const fs = requireFs();
			const mode = input.mode ?? "edit";
			if (mode === "read-only") throw new FsOperationError(`cannot edit "${input.path}": file mutation denied under read-only mode`, "FS_SANDBOX_DENIED");
			if (input.edits.length === 0) throw new FsOperationError("edits must contain at least one edit item", "FS_EDIT_NOT_FOUND");
			for (const item of input.edits) if (typeof item.target !== "string" || item.target.length === 0) throw new FsOperationError("every edit target must be a non-empty string", "FS_EDIT_NOT_FOUND");
			const target = await fs.resolve(input.path, {
				cwd: input.cwd,
				...input.signal === void 0 ? {} : { signal: input.signal }
			});
			const policy = buildSandboxPolicy(mode, input.cwd);
			if (input.edits.length === 1) {
				const only = input.edits[0];
				const outcome = await fs.editText(target, {
					oldString: only.target,
					newString: only.replacement,
					...only.replaceAll === void 0 ? {} : { replaceAll: only.replaceAll }
				}, input.expectedVersion === void 0 ? void 0 : { version: input.expectedVersion }, input.signal, policy);
				return {
					ok: true,
					path: target.displayPath,
					cwd: input.cwd,
					...input.remote === void 0 ? {} : { remote: input.remote },
					editsApplied: 1,
					version: outcome.version,
					diff: buildCompactUnifiedDiff(outcome.before, outcome.after)
				};
			}
			const stat = fs.stat === void 0 ? void 0 : await fs.stat(target, input.signal);
			if (input.expectedVersion !== void 0 && stat?.version !== void 0 && stat.version !== input.expectedVersion) throw new FsOperationError(`"${target.displayPath}" changed since it was observed (stale version)`, "FS_STALE_VERSION");
			const raw = await fs.readText(target, input.signal);
			const crlf = detectCrlf(raw);
			const before = crlf ? raw.replaceAll("\r\n", "\n") : raw;
			let current = before;
			for (let idx = 0; idx < input.edits.length; idx += 1) {
				const item = input.edits[idx];
				const oldNorm = item.target.replaceAll("\r\n", "\n");
				const newNorm = item.replacement.replaceAll("\r\n", "\n");
				const occurrences = countOccurrences(current, oldNorm);
				if (occurrences === 0) throw new FsOperationError(`edit[${String(idx)}] target was not found in "${target.displayPath}"`, "FS_EDIT_NOT_FOUND");
				if (item.replaceAll !== true && occurrences > 1) throw new FsOperationError(`edit[${String(idx)}] target matched ${String(occurrences)} times in "${target.displayPath}"; provide a more specific target or set replaceAll to true`, "FS_AMBIGUOUS_EDIT");
				current = current.split(oldNorm).join(newNorm);
			}
			const restored = crlf ? current.split("\n").join("\r\n") : current;
			const guardVersion = input.expectedVersion ?? stat?.version;
			const outcome = await fs.writeText(target, restored, guardVersion === void 0 ? void 0 : {
				kind: "replaceIfVersion",
				version: guardVersion
			}, input.signal, policy);
			return {
				ok: true,
				path: target.displayPath,
				cwd: input.cwd,
				...input.remote === void 0 ? {} : { remote: input.remote },
				editsApplied: input.edits.length,
				version: outcome.version,
				diff: buildCompactUnifiedDiff(before, current)
			};
		},
		async writeFile(input) {
			const fs = requireFs();
			const mode = input.mode ?? "edit";
			if (mode === "read-only") throw new FsOperationError(`cannot write "${input.path}": file mutation denied under read-only mode`, "FS_SANDBOX_DENIED");
			const target = await fs.resolve(input.path, {
				cwd: input.cwd,
				...input.signal === void 0 ? {} : { signal: input.signal }
			});
			const policy = buildSandboxPolicy(mode, input.cwd);
			const intent = input.createOnly === true ? { kind: "createIfAbsent" } : input.expectedVersion === void 0 ? void 0 : {
				kind: "replaceIfVersion",
				version: input.expectedVersion
			};
			const outcome = await fs.writeText(target, input.content, intent, input.signal, policy);
			return {
				ok: true,
				path: target.displayPath,
				cwd: input.cwd,
				...input.remote === void 0 ? {} : { remote: input.remote },
				operation: outcome.operation,
				bytes: Buffer.byteLength(input.content, "utf8"),
				lines: splitLines(input.content).length,
				version: outcome.version
			};
		}
	};
}
// src/http-server.ts
/**
* The local HTTP + SSE surface in front of {@link WorkerEngine}.
*
* The file protocol was a rendezvous a single machine could share through a
* directory. This is the same rendezvous over loopback: one process listens on
* `127.0.0.1`, publishes a discovery file with a fresh Bearer token, and answers
* task lifecycle, approval, question, and session reads as JSON. A task's event
* stream is Server-Sent Events, because the interesting facts arrive over time
* and a client that polls would either miss the snapshot it raced with or spend
* a request per second learning nothing.
*
* Three rules make a loopback listener safe enough to leave running. The Host
* header must name loopback, which refuses a browser page that resolves a
* hostile name to `127.0.0.1`. Every `/v1/*` route needs the token from the
* discovery file, compared in constant time. And request bodies are capped, so
* one client cannot spend the worker's memory by accident.
*
* Nothing here imports a `@deepseek-ai/*` package at runtime: the host is
* reached only through the engine the caller supplies.
*
* @module dsh-task-inbox/http-server
*/
/** Version of the discovery file's shape. */
const ENDPOINT_VERSION = 1;
/** Largest request body this server will read, in bytes. */
const DEFAULT_MAX_BODY_BYTES = 2097152;
/** How often an idle event stream is told the connection is still alive. */
const EVENT_STREAM_PING_INTERVAL_MS = 15e3;
/** What a status read reports when no engine exists yet. */
const STOPPED_WORKER = {
	running: void 0,
	runningIds: [],
	queuedIds: [],
	last: void 0,
	stats: {
		submitted: 0,
		finished: 0,
		cancelled: 0
	}
};
/** Hosts this server answers: loopback with an optional port. */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/iu;
/** One Bearer credential, whatever the scheme's capitalization. */
const BEARER = /^Bearer[ \t]+(.+)$/iu;
/**
* Test whether one Host header names loopback.
*
* The check exists to refuse a DNS-rebinding page: a browser that resolves an
* attacker's name to `127.0.0.1` still sends that name in `Host`, so the request
* never reaches the token check.
* @param host - the request's Host header.
* @returns whether the request is addressed to this machine.
*/
function hostAllowed(host) {
	return typeof host === "string" && LOOPBACK_HOST.test(host.trim());
}
/**
* Test whether one value is a plain JSON object.
* @param value - value to check.
* @returns whether it is an object that is neither null nor an array.
*/
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Render a thrown value without trusting its string coercion.
* @param error - thrown value.
* @returns a message safe to log.
*/
function describe$2(error) {
	if (error instanceof Error) return error.message;
	try {
		return String(error);
	} catch {
		return "<unrenderable thrown value>";
	}
}
/**
* Write one JSON response.
* @param res - response to write.
* @param status - HTTP status.
* @param body - value to serialize.
*/
function sendJson(res, status, body) {
	if (res.headersSent) {
		res.end();
		return;
	}
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": String(Buffer.byteLength(text)),
		"Cache-Control": "no-store"
	});
	res.end(text);
}
/**
* Refuse a request whose method the route does not accept.
* @param res - response to write.
* @param method - method the request used.
* @param allowed - methods the route accepts.
* @returns whether the request may proceed.
*/
function methodAllowed(res, method, allowed) {
	if (allowed.includes(method)) return true;
	res.setHeader("Allow", allowed.join(", "));
	sendJson(res, 405, { error: `method ${method} is not allowed for this route` });
	return false;
}
/**
* Decode one path segment.
* @param segment - raw segment, or `undefined` when the path is shorter.
* @returns the decoded value, or `undefined` when it cannot be decoded.
*/
function decodeSegment(segment) {
	if (segment === void 0) return void 0;
	try {
		return decodeURIComponent(segment);
	} catch {
		return;
	}
}
/**
* Validate one requested port.
* @param port - value the caller asked for.
* @throws when it is not an integer in `0..65535`.
*/
function assertPort(port) {
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError(`port must be an integer from 0 to 65535, got ${String(port)}`);
}
/**
* Bind one HTTP server to loopback and resolve once it is listening.
* @param server - server to bind.
* @param port - requested port; `0` asks for an ephemeral one.
* @returns the bound port.
*/
async function listen(server, port) {
	return await new Promise((resolve, reject) => {
		const onError = (error) => {
			server.removeListener("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.removeListener("error", onError);
			const address = server.address();
			resolve(typeof address === "object" && address !== null ? address.port : port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, "127.0.0.1");
	});
}
/**
* Close one server, including connections a client is holding open.
* @param server - server to close.
*/
async function closeServer(server) {
	await new Promise((resolve) => {
		server.close(() => {
			resolve();
		});
		server.closeAllConnections();
	});
}
/**
* Turn one raw answer batch into items the engine can validate.
*
* The engine refuses a malformed batch without withdrawing the pending question,
* but it reads the items as objects: a `null` entry would throw before that
* refusal could be returned. Sanitizing here keeps every refusal a 400 with a
* reason instead of a 500.
* @param value - `answers` field of the request body.
* @returns the items, or `undefined` when the array cannot be one.
*/
function toAnswerItems(value) {
	const items = [];
	for (const raw of value) {
		if (!isRecord(raw)) return void 0;
		const id = raw.id;
		const selected = raw.selected;
		if (typeof id !== "string" || id === "") return void 0;
		if (!Array.isArray(selected) || selected.some((label) => typeof label !== "string")) return void 0;
		const custom = raw.custom;
		if (custom !== void 0 && typeof custom !== "string") return void 0;
		items.push({
			id,
			selected: [...selected],
			...custom === void 0 ? {} : { custom }
		});
	}
	return items;
}
/** One local HTTP + SSE server over a {@link WorkerEngine}. */
var InboxHttpServer = class {
	options;
	maxBodyBytes;
	pingIntervalMs;
	streams = /* @__PURE__ */ new Set();
	server;
	engine;
	token;
	boundPort;
	startedAt;
	url;
	endpointFile = "";
	/**
	* Bind this server to its collaborators.
	* @param options - engine factory, discovery file source, and logger.
	*/
	constructor(options) {
		this.options = options;
		this.maxBodyBytes = options.maxBodyBytes ?? 2097152;
		this.pingIntervalMs = options.pingIntervalMs ?? 15e3;
	}
	/**
	* The worker currently serving, when one is.
	*
	* Exposed for tests and for a host that wants to inspect state without going
	* through HTTP; the server remains the only thing that starts or stops it.
	* @returns the live engine, or `undefined` while stopped.
	*/
	get worker() {
		return this.engine;
	}
	/**
	* Start listening, publishing a fresh discovery file.
	*
	* A second call replaces the running server: the previous listener, its event
	* streams, and its worker are stopped first, so the token and the discovery
	* file always belong to the server that is actually answering.
	* @param portOverride - port to bind; defaults to `0` (an ephemeral port).
	* @returns the state after listening.
	* @throws when the port is invalid, the bind fails, or the discovery file cannot be written.
	*/
	async start(portOverride) {
		const requested = portOverride ?? 0;
		assertPort(requested);
		if (this.server !== void 0) await this.stop();
		const engine = this.options.createEngine();
		const token = randomBytes(32).toString("hex");
		const startedAt = (/* @__PURE__ */ new Date()).toISOString();
		const server = createServer((req, res) => {
			this.handle(req, res).catch((error) => {
				this.options.logger.warn(`dsh-task-inbox: cannot answer ${req.method ?? "GET"} ${req.url ?? "/"}: ${describe$2(error)}`);
				if (res.headersSent) res.destroy();
				else sendJson(res, 500, { error: "internal server error" });
			});
		});
		this.engine = engine;
		this.token = token;
		this.startedAt = startedAt;
		this.server = server;
		this.endpointFile = this.options.endpointFile().trim();
		try {
			this.boundPort = await listen(server, requested);
		} catch (error) {
			await engine.stop();
			this.reset();
			throw error;
		}
		this.url = `http://127.0.0.1:${String(this.boundPort)}`;
		try {
			await this.publishEndpoint();
		} catch (error) {
			await closeServer(server);
			await engine.stop();
			this.reset();
			throw error;
		}
		return this.status();
	}
	/**
	* Stop the listener, its event streams, its worker, and its discovery file.
	*
	* The discovery file is removed only when it still describes this process and
	* this token, so a replacement instance that already wrote its own file is
	* never left undiscoverable by an older server's shutdown.
	*/
	async stop() {
		for (const stream of [...this.streams]) stream.close();
		this.streams.clear();
		const server = this.server;
		const engine = this.engine;
		const endpointFile = this.endpointFile;
		const token = this.token;
		this.reset();
		if (server !== void 0) await closeServer(server);
		await engine?.stop();
		if (endpointFile !== "" && token !== void 0) await this.removeEndpoint(endpointFile, token);
	}
	/**
	* Read the server's observable state.
	* @returns listening facts plus the worker's own status.
	*/
	status() {
		const worker = this.engine?.getStatus() ?? STOPPED_WORKER;
		return {
			listening: this.server !== void 0,
			url: this.url,
			port: this.boundPort,
			pid: process.pid,
			startedAt: this.startedAt,
			endpointFile: this.endpointFile !== "" ? this.endpointFile : this.options.endpointFile().trim(),
			running: worker.running,
			runningIds: worker.runningIds,
			queuedIds: worker.queuedIds,
			last: worker.last,
			stats: worker.stats
		};
	}
	/** Forget every fact about the listener that just went away. */
	reset() {
		this.server = void 0;
		this.engine = void 0;
		this.token = void 0;
		this.boundPort = void 0;
		this.startedAt = void 0;
		this.url = void 0;
	}
	/**
	* Read the discovery document this server is publishing.
	* @returns the endpoint fields.
	* @throws when the server is not listening.
	*/
	endpoint() {
		const url = this.url;
		const port = this.boundPort;
		const token = this.token;
		const startedAt = this.startedAt;
		if (url === void 0 || port === void 0 || token === void 0 || startedAt === void 0) throw new Error("dsh-task-inbox HTTP server is not listening");
		return {
			version: 1,
			url,
			port,
			pid: process.pid,
			token,
			startedAt
		};
	}
	/**
	* Write the discovery file atomically.
	*
	* The temporary name lives beside the target so the rename stays on one
	* filesystem, and the mode is applied to the temporary file before it becomes
	* visible: a token readable by another user is the one thing this file must
	* never be.
	*/
	async publishEndpoint() {
		if (this.endpointFile === "") return;
		const endpoint = this.endpoint();
		await mkdir(dirname(this.endpointFile), { recursive: true });
		const temporary = `${this.endpointFile}.${String(process.pid)}.${randomBytes(4).toString("hex")}.tmp`;
		try {
			await writeFile(temporary, `${JSON.stringify(endpoint, null, 2)}\n`, {
				encoding: "utf8",
				mode: 384
			});
			try {
				await chmod(temporary, 384);
			} catch {}
			await rename(temporary, this.endpointFile);
		} catch (error) {
			await rm(temporary, { force: true }).catch(() => {});
			throw error;
		}
	}
	/**
	* Remove the discovery file, but only while it still names this server.
	* @param path - discovery file path.
	* @param token - token this server published.
	*/
	async removeEndpoint(path, token) {
		let text;
		try {
			text = await readFile(path, "utf8");
		} catch {
			return;
		}
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			return;
		}
		if (!isRecord(parsed) || parsed.pid !== process.pid || parsed.token !== token) return;
		try {
			await rm(path, { force: true });
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: cannot remove ${path}: ${describe$2(error)}`);
		}
	}
	/**
	* Answer one HTTP request.
	*
	* The checks run in the order that protects the most with the least work: a
	* hostile Host is refused before any parsing, the token before any route, and
	* only then does the request reach the worker.
	* @param req - incoming request.
	* @param res - response to write.
	*/
	async handle(req, res) {
		if (!hostAllowed(req.headers.host)) {
			sendJson(res, 403, { error: "this server only answers requests addressed to 127.0.0.1 or localhost" });
			return;
		}
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname !== "/v1" && !url.pathname.startsWith("/v1/")) {
			sendJson(res, 404, { error: `no route for ${req.method ?? "GET"} ${url.pathname}` });
			return;
		}
		if (!this.authorized(req.headers.authorization)) {
			res.setHeader("WWW-Authenticate", "Bearer realm=\"dsh-task-inbox\"");
			sendJson(res, 401, { error: "missing or invalid bearer token" });
			return;
		}
		const engine = this.engine;
		if (engine === void 0) {
			sendJson(res, 503, { error: "the worker is stopping" });
			return;
		}
		await this.route(engine, req, res, url);
	}
	/**
	* Test one Authorization header against the current token.
	* @param header - raw header value.
	* @returns whether it carries this server's token.
	*/
	authorized(header) {
		const token = this.token;
		if (token === void 0 || typeof header !== "string") return false;
		const match = BEARER.exec(header.trim());
		if (match === null) return false;
		const given = Buffer.from(match[1] ?? "", "utf8");
		const expected = Buffer.from(token, "utf8");
		return given.length === expected.length && timingSafeEqual(given, expected);
	}
	/**
	* Dispatch one authenticated request to its route.
	* @param engine - worker to read or steer.
	* @param req - incoming request.
	* @param res - response to write.
	* @param url - parsed request URL.
	*/
	async route(engine, req, res, url) {
		const method = req.method ?? "GET";
		const segments = url.pathname.split("/").filter((segment) => segment !== "");
		switch (segments[1]) {
			case "status":
				if (segments.length !== 2) break;
				if (!methodAllowed(res, method, ["GET"])) return;
				sendJson(res, 200, this.statusPayload());
				return;
			case "remotes":
				if (segments.length !== 2) break;
				if (!methodAllowed(res, method, ["GET"])) return;
				sendJson(res, 200, await engine.listRemotes());
				return;
			case "exec":
				if (segments.length !== 2) break;
				if (!methodAllowed(res, method, ["POST"])) return;
				await this.exec(engine, req, res);
				return;
			case "fs":
				await this.fsRoute(engine, req, res, segments);
				return;
			case "tasks":
				await this.taskRoute(engine, req, res, segments, url);
				return;
			case "sessions":
				await this.sessionRoute(engine, req, res, segments);
				return;
			case "approvals":
				await this.approvalRoute(engine, req, res, segments);
				return;
			case "questions":
				await this.questionRoute(engine, req, res, segments);
				return;
		}
		sendJson(res, 404, { error: `no route for ${method} ${url.pathname}` });
	}
	/**
	* Answer the task routes.
	* @param engine - worker to read or steer.
	* @param req - incoming request.
	* @param res - response to write.
	* @param segments - path segments after the leading slash.
	* @param url - parsed URL, for the task query's parameters.
	*/
	async taskRoute(engine, req, res, segments, url) {
		const method = req.method ?? "GET";
		if (segments.length === 2) {
			if (!methodAllowed(res, method, ["POST"])) return;
			await this.submit(engine, req, res);
			return;
		}
		const taskId = decodeSegment(segments[2]);
		if (taskId === void 0 || taskId === "") {
			sendJson(res, 400, { error: "task id in the path is not a valid UTF-8 segment" });
			return;
		}
		if (segments.length === 3) {
			if (!methodAllowed(res, method, ["GET"])) return;
			sendJson(res, 200, engine.getTask(taskId, taskViewOptions(url)));
			return;
		}
		if (segments.length === 4 && segments[3] === "events") {
			if (!methodAllowed(res, method, ["GET"])) return;
			this.openEvents(req, res, taskId);
			return;
		}
		if (segments.length === 4 && segments[3] === "cancel") {
			if (!methodAllowed(res, method, ["POST"])) return;
			await this.cancel(engine, req, res, taskId);
			return;
		}
		sendJson(res, 404, { error: `no route for ${method} ${url.pathname}` });
	}
	/**
	* Answer the session routes.
	* @param engine - worker to read.
	* @param req - incoming request.
	* @param res - response to write.
	* @param segments - path segments after the leading slash.
	*/
	async sessionRoute(engine, req, res, segments) {
		const method = req.method ?? "GET";
		if (segments.length === 2) {
			if (!methodAllowed(res, method, ["GET"])) return;
			sendJson(res, 200, { sessions: engine.listSessions() });
			return;
		}
		if (segments.length === 3) {
			if (!methodAllowed(res, method, ["GET"])) return;
			const sessionId = decodeSegment(segments[2]);
			if (sessionId === void 0 || sessionId === "") {
				sendJson(res, 400, { error: "session id in the path is not a valid UTF-8 segment" });
				return;
			}
			const attempt = new AbortController();
			res.on("close", () => {
				attempt.abort();
			});
			const view = await engine.getSession(sessionId, attempt.signal);
			if (res.writableEnded || res.destroyed) return;
			sendJson(res, 200, view);
			return;
		}
		sendJson(res, 404, { error: `no route for ${method} /v1/sessions` });
	}
	/**
	* Answer the approval route.
	*
	* `GET` reads the pending request without settling it, which is what lets a
	* client decide how to answer a batch it only knows the id of; `POST` applies a
	* decision and reports the task the decision unblocked.
	* @param engine - worker to read or steer.
	* @param req - incoming request.
	* @param res - response to write.
	* @param segments - path segments after the leading slash.
	*/
	async approvalRoute(engine, req, res, segments) {
		const method = req.method ?? "GET";
		if (segments.length !== 3) {
			sendJson(res, 404, { error: `no route for ${method} /v1/approvals` });
			return;
		}
		if (!methodAllowed(res, method, ["GET", "POST"])) return;
		const approvalId = decodeSegment(segments[2]);
		if (approvalId === void 0 || approvalId === "") {
			sendJson(res, 400, { error: "approval id in the path is not a valid UTF-8 segment" });
			return;
		}
		if (method === "GET") {
			const pending = engine.getPendingApproval(approvalId);
			if (pending === void 0) {
				sendJson(res, 404, { error: `no approval with id ${JSON.stringify(approvalId)} is pending; it was answered, withdrawn, or the task ended` });
				return;
			}
			sendJson(res, 200, pending);
			return;
		}
		const body = await this.readJson(req);
		if (!body.ok) {
			sendJson(res, body.status, { error: body.error });
			return;
		}
		if (!isRecord(body.value)) {
			sendJson(res, 400, {
				ok: false,
				code: "invalid_decision",
				error: "body must be a JSON object with a \"decision\""
			});
			return;
		}
		const input = {
			decision: typeof body.value.decision === "string" ? body.value.decision : "",
			...typeof body.value.reason === "string" ? { reason: body.value.reason } : {}
		};
		const result = engine.answerApproval(approvalId, input);
		if (result.ok) {
			sendJson(res, 200, result);
			return;
		}
		sendJson(res, result.code === "not_found" ? 404 : 400, result);
	}
	/**
	* Answer the question route.
	*
	* `GET` reads the pending batch without settling it, which is what a client
	* needs to turn `--select` into an answer item; `POST` applies an action and
	* reports the task the batch unblocked.
	* @param engine - worker to read or steer.
	* @param req - incoming request.
	* @param res - response to write.
	* @param segments - path segments after the leading slash.
	*/
	async questionRoute(engine, req, res, segments) {
		const method = req.method ?? "GET";
		if (segments.length !== 3) {
			sendJson(res, 404, { error: `no route for ${method} /v1/questions` });
			return;
		}
		if (!methodAllowed(res, method, ["GET", "POST"])) return;
		const questionId = decodeSegment(segments[2]);
		if (questionId === void 0 || questionId === "") {
			sendJson(res, 400, { error: "question id in the path is not a valid UTF-8 segment" });
			return;
		}
		if (method === "GET") {
			const pending = engine.getPendingQuestion(questionId);
			if (pending === void 0) {
				sendJson(res, 404, { error: `no question with id ${JSON.stringify(questionId)} is pending; it was answered, withdrawn, or the task ended` });
				return;
			}
			sendJson(res, 200, pending);
			return;
		}
		const body = await this.readJson(req);
		if (!body.ok) {
			sendJson(res, body.status, { error: body.error });
			return;
		}
		if (!isRecord(body.value)) {
			sendJson(res, 400, {
				ok: false,
				code: "invalid_action",
				error: "body must be a JSON object with an \"action\""
			});
			return;
		}
		const action = typeof body.value.action === "string" ? body.value.action : "";
		let answers;
		if (body.value.answers !== void 0) {
			if (!Array.isArray(body.value.answers)) {
				sendJson(res, 400, {
					ok: false,
					code: "invalid_answers",
					error: "\"answers\" must be an array of answer items"
				});
				return;
			}
			answers = toAnswerItems(body.value.answers);
			if (answers === void 0) {
				sendJson(res, 400, {
					ok: false,
					code: "invalid_answers",
					error: "every answer item must be an object with a string \"id\", a \"selected\" array of strings, and an optional string \"custom\""
				});
				return;
			}
		}
		const input = {
			action,
			...answers === void 0 ? {} : { answers },
			...typeof body.value.reason === "string" ? { reason: body.value.reason } : {}
		};
		const result = engine.answerQuestion(questionId, input);
		if (result.ok) {
			sendJson(res, 200, result);
			return;
		}
		sendJson(res, result.code === "not_found" ? 404 : 400, result);
	}
	/**
	* Accept one task submission.
	* @param engine - worker to submit to.
	* @param req - incoming request.
	* @param res - response to write.
	*/
	async submit(engine, req, res) {
		const body = await this.readJson(req);
		if (!body.ok) {
			sendJson(res, body.status, { error: body.error });
			return;
		}
		if (!isRecord(body.value)) {
			sendJson(res, 400, {
				ok: false,
				code: "invalid_request",
				error: "body must be a JSON object describing a task"
			});
			return;
		}
		let input = body.value;
		if (body.value.remote !== void 0 && body.value.cwd === void 0) {
			const remote = body.value.remote;
			try {
				const ensured = await engine.ensureRemoteAnchor(remote);
				const { remote: _named, ...rest } = input;
				input = {
					...rest,
					cwd: ensured.dir
				};
			} catch (error) {
				if (isRemoteDevelopmentUnavailable(error)) {
					sendJson(res, 400, {
						ok: false,
						code: "remote-development-unavailable",
						error: describe$2(error)
					});
					return;
				}
				sendJson(res, 400, {
					ok: false,
					code: "invalid_request",
					error: describe$2(error)
				});
				return;
			}
		}
		const result = engine.submitTask(input);
		if (result.ok) {
			sendJson(res, 202, {
				taskId: result.taskId,
				state: result.state
			});
			return;
		}
		sendJson(res, result.code === "duplicate_task_id" ? 409 : 400, result);
	}
	/**
	* Run one command directly, with no model turn.
	*
	* Validation runs before any host is touched, and in an order a caller can
	* act on: exactly one of `cwd` / `remote`, a non-empty command, a known
	* mode, a timeout inside the accepted range. Only then is a remote target
	* resolved to its anchor directory, the directory annotated with its remote
	* target when it sits under an anchor, and the command executed through the
	* engine's exec port. A mounted-shell absence is the one `503` here; every
	* refusal caused by the request itself is a `400`.
	* @param engine - worker to execute through.
	* @param req - incoming request.
	* @param res - response to write.
	*/
	async exec(engine, req, res) {
		const invalid = (error) => {
			sendJson(res, 400, {
				ok: false,
				code: "invalid_request",
				error
			});
		};
		const body = await this.readJson(req);
		if (!body.ok) {
			sendJson(res, body.status, { error: body.error });
			return;
		}
		if (!isRecord(body.value)) {
			invalid("body must be a JSON object describing a command execution");
			return;
		}
		const value = body.value;
		const hasCwd = value.cwd !== void 0;
		const hasRemote = value.remote !== void 0;
		if (hasCwd === hasRemote) {
			invalid("exactly one of \"cwd\" or \"remote\" is required; they are mutually exclusive");
			return;
		}
		if (hasCwd && (typeof value.cwd !== "string" || value.cwd.trim() === "")) {
			invalid("\"cwd\" must be a non-empty string");
			return;
		}
		let remote;
		if (hasRemote) {
			if (!isRecord(value.remote) || typeof value.remote.machine !== "string" || value.remote.machine.trim() === "" || typeof value.remote.path !== "string" || value.remote.path.trim() === "") {
				invalid("\"remote\" must be an object with non-empty string \"machine\" and \"path\"");
				return;
			}
			remote = {
				machine: value.remote.machine,
				path: value.remote.path
			};
		}
		if (typeof value.command !== "string" || value.command.trim() === "") {
			invalid("\"command\" must be a non-empty string");
			return;
		}
		let mode = "read-only";
		if (value.mode !== void 0) {
			if (typeof value.mode !== "string" || !TASK_MODES.some((candidate) => candidate === value.mode)) {
				invalid(`"mode" must be one of ${TASK_MODES.join(" | ")}, got ${JSON.stringify(value.mode)}`);
				return;
			}
			mode = value.mode;
		}
		let timeoutMs = DEFAULT_EXEC_TIMEOUT_MS;
		if (value.timeoutMs !== void 0) {
			if (typeof value.timeoutMs !== "number" || !Number.isFinite(value.timeoutMs) || !Number.isInteger(value.timeoutMs) || value.timeoutMs < 1e3 || value.timeoutMs > 6e5) {
				invalid(`"timeoutMs" must be an integer from ${String(MIN_EXEC_TIMEOUT_MS)} to ${String(MAX_EXEC_TIMEOUT_MS)}, got ${JSON.stringify(value.timeoutMs)}`);
				return;
			}
			timeoutMs = value.timeoutMs;
		}
		let cwd = hasCwd ? value.cwd : "";
		let ensuredRemote;
		if (remote !== void 0) try {
			const ensured = await engine.ensureRemoteAnchor(remote);
			cwd = ensured.dir;
			ensuredRemote = formatRemoteTarget({
				...ensured.machine.kind === void 0 ? {} : { kind: ensured.machine.kind },
				...ensured.machine.distro === void 0 ? {} : { distro: ensured.machine.distro },
				username: ensured.machine.username,
				host: ensured.machine.host,
				port: ensured.machine.port,
				remotePath: ensured.remotePath
			});
		} catch (error) {
			if (isRemoteDevelopmentUnavailable(error)) {
				sendJson(res, 400, {
					ok: false,
					code: "remote-development-unavailable",
					error: describe$2(error)
				});
				return;
			}
			invalid(describe$2(error));
			return;
		}
		const annotated = engine.remoteTargetForPath(cwd) ?? ensuredRemote;
		const attempt = new AbortController();
		res.on("close", () => {
			attempt.abort();
		});
		let result;
		try {
			const input = {
				cwd,
				command: value.command,
				mode,
				timeoutMs,
				...annotated === void 0 ? {} : { remote: annotated },
				signal: attempt.signal
			};
			result = await engine.runExec(input);
		} catch (error) {
			if (isShellUnavailableError(error)) {
				sendJson(res, 503, {
					ok: false,
					code: "shell-unavailable",
					error: describe$2(error)
				});
				return;
			}
			if (res.writableEnded || res.destroyed) return;
			this.options.logger.warn(`dsh-task-inbox: exec failed: ${describe$2(error)}`);
			sendJson(res, 502, {
				ok: false,
				code: "exec_failed",
				error: describe$2(error)
			});
			return;
		}
		if (res.writableEnded || res.destroyed) return;
		sendJson(res, 200, result);
	}
	/**
	* Dispatch `/v1/fs/read`, `/v1/fs/edit`, and `/v1/fs/write`.
	* @param engine - worker to drive.
	* @param req - incoming request.
	* @param res - response to write.
	* @param segments - path segments after the leading slash.
	*/
	async fsRoute(engine, req, res, segments) {
		const method = req.method ?? "GET";
		const action = segments[2];
		if (segments.length !== 3 || action !== "read" && action !== "edit" && action !== "write") {
			sendJson(res, 404, { error: `no route for ${method} /${segments.join("/")}` });
			return;
		}
		if (!methodAllowed(res, method, ["POST"])) return;
		const body = await this.readJson(req);
		if (!body.ok) {
			sendJson(res, body.status, { error: body.error });
			return;
		}
		const invalid = (error) => {
			sendJson(res, 400, {
				ok: false,
				code: "invalid_fs_request",
				error
			});
		};
		if (!isRecord(body.value)) {
			invalid("body must be a JSON object");
			return;
		}
		const value = body.value;
		const hasCwd = value.cwd !== void 0;
		const hasRemote = value.remote !== void 0;
		if (hasCwd === hasRemote) {
			invalid("exactly one of \"cwd\" or \"remote\" is required; they are mutually exclusive");
			return;
		}
		if (hasCwd && (typeof value.cwd !== "string" || value.cwd.trim() === "")) {
			invalid("\"cwd\" must be a non-empty string");
			return;
		}
		let remote;
		if (hasRemote) {
			if (!isRecord(value.remote) || typeof value.remote.machine !== "string" || value.remote.machine.trim() === "" || typeof value.remote.path !== "string" || value.remote.path.trim() === "") {
				invalid("\"remote\" must be an object with non-empty string \"machine\" and \"path\"");
				return;
			}
			remote = {
				machine: value.remote.machine,
				path: value.remote.path
			};
		}
		if (typeof value.path !== "string" || value.path.trim() === "") {
			invalid("\"path\" must be a non-empty string");
			return;
		}
		const filePath = value.path.trim();
		let cwd = hasCwd ? value.cwd : "";
		let ensuredRemote;
		if (remote !== void 0) try {
			const ensured = await engine.ensureRemoteAnchor(remote);
			cwd = ensured.dir;
			ensuredRemote = formatRemoteTarget({
				...ensured.machine.kind === void 0 ? {} : { kind: ensured.machine.kind },
				...ensured.machine.distro === void 0 ? {} : { distro: ensured.machine.distro },
				username: ensured.machine.username,
				host: ensured.machine.host,
				port: ensured.machine.port,
				remotePath: ensured.remotePath
			});
		} catch (error) {
			if (isRemoteDevelopmentUnavailable(error)) {
				sendJson(res, 400, {
					ok: false,
					code: "remote-development-unavailable",
					error: describe$2(error)
				});
				return;
			}
			invalid(describe$2(error));
			return;
		}
		const annotated = engine.remoteTargetForPath(cwd) ?? ensuredRemote;
		const attempt = new AbortController();
		res.on("close", () => {
			attempt.abort();
		});
		try {
			if (action === "read") {
				let startLine;
				if (value.startLine !== void 0) {
					if (typeof value.startLine !== "number" || !Number.isInteger(value.startLine) || value.startLine < 1) {
						invalid("\"startLine\" must be a positive integer");
						return;
					}
					startLine = value.startLine;
				}
				let endLine;
				if (value.endLine !== void 0) {
					if (typeof value.endLine !== "number" || !Number.isInteger(value.endLine) || value.endLine < 1) {
						invalid("\"endLine\" must be a positive integer");
						return;
					}
					endLine = value.endLine;
				}
				let maxChars;
				if (value.maxChars !== void 0) {
					if (typeof value.maxChars !== "number" || !Number.isInteger(value.maxChars) || value.maxChars < 256 || value.maxChars > 2e5) {
						invalid(`"maxChars" must be an integer from ${String(256)} to ${String(MAX_FS_READ_MAX_CHARS)}`);
						return;
					}
					maxChars = value.maxChars;
				}
				const result = await engine.readFile({
					cwd,
					path: filePath,
					...annotated === void 0 ? {} : { remote: annotated },
					...startLine === void 0 ? {} : { startLine },
					...endLine === void 0 ? {} : { endLine },
					...maxChars === void 0 ? {} : { maxChars },
					signal: attempt.signal
				});
				if (res.writableEnded || res.destroyed) return;
				sendJson(res, 200, result);
				return;
			}
			let mode = "edit";
			if (value.mode !== void 0) {
				if (typeof value.mode !== "string" || !TASK_MODES.some((candidate) => candidate === value.mode)) {
					invalid(`"mode" must be one of ${TASK_MODES.join(" | ")}, got ${JSON.stringify(value.mode)}`);
					return;
				}
				mode = value.mode;
			}
			let expectedVersion;
			if (value.expectedVersion !== void 0) {
				if (typeof value.expectedVersion !== "string" || value.expectedVersion === "") {
					invalid("\"expectedVersion\" must be a non-empty string");
					return;
				}
				expectedVersion = value.expectedVersion;
			}
			if (action === "edit") {
				if (!Array.isArray(value.edits) || value.edits.length === 0) {
					invalid("\"edits\" must be a non-empty array of { target, replacement, replaceAll? }");
					return;
				}
				const edits = [];
				for (let idx = 0; idx < value.edits.length; idx += 1) {
					const raw = value.edits[idx];
					if (!isRecord(raw) || typeof raw.target !== "string" || raw.target.length === 0 || typeof raw.replacement !== "string") {
						invalid(`edits[${String(idx)}] must have a non-empty string "target" and a string "replacement"`);
						return;
					}
					if (raw.replaceAll !== void 0 && typeof raw.replaceAll !== "boolean") {
						invalid(`edits[${String(idx)}].replaceAll must be a boolean`);
						return;
					}
					edits.push({
						target: raw.target,
						replacement: raw.replacement,
						...raw.replaceAll === void 0 ? {} : { replaceAll: raw.replaceAll }
					});
				}
				const result = await engine.editFile({
					cwd,
					path: filePath,
					...annotated === void 0 ? {} : { remote: annotated },
					mode,
					edits,
					...expectedVersion === void 0 ? {} : { expectedVersion },
					signal: attempt.signal
				});
				if (res.writableEnded || res.destroyed) return;
				sendJson(res, 200, result);
				return;
			}
			if (typeof value.content !== "string") {
				invalid("\"content\" must be a string");
				return;
			}
			if (value.createOnly !== void 0 && typeof value.createOnly !== "boolean") {
				invalid("\"createOnly\" must be a boolean");
				return;
			}
			const result = await engine.writeFile({
				cwd,
				path: filePath,
				...annotated === void 0 ? {} : { remote: annotated },
				mode,
				content: value.content,
				...value.createOnly === true ? { createOnly: true } : {},
				...expectedVersion === void 0 ? {} : { expectedVersion },
				signal: attempt.signal
			});
			if (res.writableEnded || res.destroyed) return;
			sendJson(res, 200, result);
		} catch (error) {
			if (res.writableEnded || res.destroyed) return;
			if (isFsUnavailableError(error)) {
				sendJson(res, 503, {
					ok: false,
					code: "fs-unavailable",
					error: describe$2(error)
				});
				return;
			}
			const code = fsErrorCode(error);
			if (code === "FS_SANDBOX_DENIED") {
				sendJson(res, 403, {
					ok: false,
					code,
					error: describe$2(error)
				});
				return;
			}
			if (code === "FS_NOT_FOUND") {
				sendJson(res, 404, {
					ok: false,
					code,
					error: describe$2(error)
				});
				return;
			}
			if (code === "FS_STALE_VERSION" || code === "FS_NOT_OBSERVED") {
				sendJson(res, 409, {
					ok: false,
					code,
					error: describe$2(error)
				});
				return;
			}
			if (code === "FS_NOT_TEXT" || code === "FS_NOT_REGULAR_FILE" || code === "FS_TOO_LARGE" || code === "FS_EDIT_NOT_FOUND" || code === "FS_AMBIGUOUS_EDIT") {
				sendJson(res, 400, {
					ok: false,
					code,
					error: describe$2(error)
				});
				return;
			}
			this.options.logger.warn(`dsh-task-inbox: fs ${action} failed: ${describe$2(error)}`);
			sendJson(res, 502, {
				ok: false,
				code: "fs_failed",
				error: describe$2(error)
			});
		}
	}
	/**
	* Stop one task.
	* @param engine - worker to steer.
	* @param req - incoming request.
	* @param res - response to write.
	* @param taskId - task to cancel.
	*/
	async cancel(engine, req, res, taskId) {
		const body = await this.readJson(req);
		if (!body.ok) {
			sendJson(res, body.status, { error: body.error });
			return;
		}
		const reason = isRecord(body.value) && typeof body.value.reason === "string" ? body.value.reason : void 0;
		sendJson(res, 200, engine.cancelTask(taskId, reason));
	}
	/**
	* Open one task's event stream.
	*
	* The subscription happens after the headers, so the client's `open` and the
	* engine's snapshot cannot disagree: the snapshot is whatever the worker knew
	* when the stream opened, and every later fact arrives as an event. The stream
	* closes itself after `finished`, because a client waiting on that event would
	* otherwise hold a socket open for a task that can say nothing more.
	* @param req - incoming request, watched for a client disconnect.
	* @param res - response to stream into.
	* @param taskId - task to watch.
	*/
	openEvents(req, res, taskId) {
		const engine = this.engine;
		if (engine === void 0) {
			sendJson(res, 503, { error: "the worker is stopping" });
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive"
		});
		res.flushHeaders();
		let closed = false;
		let unsubscribe = () => {};
		let ping;
		const stream = { close: () => {
			if (closed) return;
			closed = true;
			if (ping !== void 0) clearInterval(ping);
			unsubscribe();
			this.streams.delete(stream);
			if (!res.writableEnded) res.end();
		} };
		this.streams.add(stream);
		ping = setInterval(() => {
			if (closed) return;
			res.write(": ping\n\n");
		}, this.pingIntervalMs);
		ping.unref();
		req.on("close", stream.close);
		res.on("close", stream.close);
		unsubscribe = engine.subscribeTask(taskId, (event) => {
			if (closed) return;
			res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			if (event.type === "finished" || event.type === "snapshot" && event.state === "finished") stream.close();
		});
		if (closed) unsubscribe();
	}
	/**
	* Read one JSON request body, refusing one that is malformed or too large.
	* @param req - incoming request.
	* @returns the parsed value, or a status and message to answer with.
	*/
	async readJson(req) {
		const chunks = [];
		let size = 0;
		let tooLarge = false;
		await new Promise((resolve) => {
			req.on("data", (chunk) => {
				size += chunk.length;
				if (size > this.maxBodyBytes) {
					tooLarge = true;
					chunks.length = 0;
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => {
				resolve();
			});
			req.on("close", () => {
				resolve();
			});
			req.on("error", () => {
				resolve();
			});
		});
		if (tooLarge) return {
			ok: false,
			status: 413,
			error: `request body exceeds ${String(this.maxBodyBytes)} bytes`
		};
		if (!req.complete) return {
			ok: false,
			status: 400,
			error: "client disconnected before the body was complete"
		};
		const text = Buffer.concat(chunks).toString("utf8").trim();
		if (text === "") return {
			ok: true,
			value: {}
		};
		try {
			return {
				ok: true,
				value: JSON.parse(text)
			};
		} catch {
			return {
				ok: false,
				status: 400,
				error: "request body is not valid JSON"
			};
		}
	}
	/**
	* Read the state a status request reports.
	* @returns the listening facts plus the worker's own status.
	*/
	statusPayload() {
		const worker = this.engine?.getStatus() ?? STOPPED_WORKER;
		return {
			url: this.url,
			port: this.boundPort,
			pid: process.pid,
			startedAt: this.startedAt,
			endpointFile: this.endpointFile,
			running: worker.running,
			runningIds: worker.runningIds,
			queuedIds: worker.queuedIds,
			last: worker.last,
			stats: worker.stats
		};
	}
};
/**
* Read the `limit` and `window_sec` parameters of a task query.
*
* Unreadable values are omitted rather than refused: the engine clamps what it
* accepts, and a checkpoint with a sloppy number should still get an answer.
* @param url - parsed request URL.
* @returns the limits the engine's `getTask` takes.
*/
function taskViewOptions(url) {
	const limit = url.searchParams.get("limit");
	const windowSec = url.searchParams.get("window_sec");
	const parsedLimit = limit === null ? void 0 : Number(limit);
	const parsedWindow = windowSec === null ? void 0 : Number(windowSec);
	return {
		...parsedLimit !== void 0 && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {},
		...parsedWindow !== void 0 && Number.isFinite(parsedWindow) ? { windowSec: parsedWindow } : {}
	};
}
// src/command.ts
/** The grammar this command accepts, shown on every rejection. */
const INBOX_USAGE = "Usage: /inbox [on [port] | off | status]";
/** Ports beyond the range a TCP listener accepts. */
const MAX_PORT = 65535;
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
			if (rest.length === 0) return {
				kind: "start",
				port: void 0
			};
			if (rest.length > 1) return {
				kind: "invalid",
				error: `expected at most one port, got ${JSON.stringify(rest.join(" "))}`
			};
			const raw = rest[0] ?? "";
			if (!/^\d+$/u.test(raw)) return {
				kind: "invalid",
				error: `port must be a whole number from 0 to ${String(MAX_PORT)}, got ${JSON.stringify(raw)}`
			};
			const port = Number(raw);
			if (!Number.isSafeInteger(port) || port > MAX_PORT) return {
				kind: "invalid",
				error: `port must be a whole number from 0 to ${String(MAX_PORT)}, got ${JSON.stringify(raw)}`
			};
			return {
				kind: "start",
				port
			};
		}
		case "off": return { kind: "stop" };
		case "status": return { kind: "status" };
		default: return { kind: "status" };
	}
}
/**
* Render the server's state as command output.
* @param status - state read from the server.
* @returns the text a user reads.
*/
function renderStatus(status) {
	const running = status.runningIds.length > 0 ? status.runningIds.join(", ") : "(idle)";
	return [
		`Inbox: ${status.listening ? `listening on ${status.url ?? "(unknown)"}` : "stopped"}`,
		`Endpoint file: ${status.endpointFile === "" ? "(none)" : status.endpointFile}`,
		`Running: ${running}`,
		`Queued: ${String(status.queuedIds.length)}`,
		`Last result: ${status.last === void 0 ? "(none)" : `${status.last.id} → ${status.last.status}`}`,
		`Stats: ${String(status.stats.submitted)} submitted, ${String(status.stats.finished)} finished, ${String(status.stats.cancelled)} cancelled`,
		"",
		INBOX_USAGE
	].join("\n");
}
/**
* Build the `/inbox` definition.
* @param server - the local server this command steers.
* @param config - current configuration, read per invocation.
* @returns the command definition to register.
*/
function inboxCommand(server, config) {
	return {
		name: "inbox",
		description: "Serve the local HTTP task inbox that turns this conversation into a worker for another agent",
		input: { hint: "on [port] | off | status" },
		handler: (invocation) => executeInboxCommand(server, config(), invocation.rawInput)
	};
}
/**
* Execute one parsed invocation.
* @param server - the local server.
* @param settings - current configuration.
* @param rawInput - text following the command name.
* @returns the direct user-facing result.
*/
async function executeInboxCommand(server, settings, rawInput) {
	const command = parseInboxCommand(rawInput);
	switch (command.kind) {
		case "status": return {
			kind: "success",
			text: renderStatus(server.status())
		};
		case "stop":
			await server.stop();
			return {
				kind: "success",
				text: "Inbox stopped. No port is listening."
			};
		case "start": {
			const port = command.port ?? settings.port;
			try {
				await server.start(port);
			} catch (error) {
				return {
					kind: "error",
					text: `Cannot start the inbox server on port ${String(port)}: ${error instanceof Error ? error.message : String(error)}`
				};
			}
			return {
				kind: "success",
				text: `Inbox listening on ${server.status().url ?? `port ${String(port)}`}.\n\n${renderStatus(server.status())}`
			};
		}
		case "invalid": return {
			kind: "error",
			text: `${command.error}. ${INBOX_USAGE}`
		};
	}
}
// src/question.ts
/**
* The question vocabulary: the model's own question, the answer on it, and the
* rules the answer must satisfy.
*
* A task can stop mid-turn because the model needs a decision or a missing
* fact — `ask_user_question`, a plan review, an approval-style intent. The host
* asks its `user-questions/request` answerers, and without one the call fails
* with `NO_PROVIDER` (or blocks on a DSH window nobody is watching). This
* plugin answers only for tasks it is itself running: it turns the batch into a
* `question_required` event carrying every question, its options, and the
* running task's progress, and the answer comes back as
* `POST /v1/questions/:id`.
*
* The answer encoding is the host's own (`{ id, selected, custom? }`), because
* the host validates it before the model sees it. This module is the only place
* that knows the encoding and the validation rule; `@deepseek-ai/dsh-user-questions`
* is never imported, not even for a type, because it owns process-level state
* and a second copy would fail only on first use.
*
* @module dsh-task-inbox/question
*/
/** The actions a question answer may ask for. */
const QUESTION_ACTIONS = [
	"answer",
	"cancel",
	"delegate"
];
/**
* Build the id one question batch travels under.
*
* The task id prefix lets a client waiting on that task recognize its request
* without being woken by another task's; the random tail keeps two questions of
* the same task apart.
* @param taskId - task whose turn is blocked.
* @param random - hex tail source; tests may pin it.
* @returns an id usable as the path segment of an answer.
*/
function makeQuestionId(taskId, random = () => randomBytes(3).toString("hex")) {
	return `${taskId}-${random()}`;
}
/**
* Check one batch of answers against the questions it answers.
*
* The host promises each question exactly once before the model sees a batch, so
* this plugin refuses to hand over anything the host would reject. A refusal
* leaves the pending question in place: the orchestrator can fix the batch and
* post it again under the same id.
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
// src/worker-engine.ts
/**
* The transport-agnostic worker: task lifecycle and state, entirely in memory.
*
* Batch 2 replaces the file protocol with an HTTP surface, and this module is
* what that surface drives. It owns the same decisions the directory worker
* makes — one serial lane per conversation, concurrent lanes elsewhere, FIFO
* inside a lane, a cancel channel that never overwrites a finished result — but
* it writes nothing: no inbox directory, no result files, no rename claim. What
* the upstream would have read from disk is answered from memory here, and the
* subscribers fed by {@link WorkerEngine.subscribeTask} replace a client polling
* files.
*
* The split from `dispatch.ts` is deliberate. That module decides *where* a task
* runs (which conversation, under which sandbox) and this one decides *whether*
* and *when* it runs. Neither knows about files or sockets, which is what makes
* both testable with a fake port and no host.
*
* Nothing here imports a `@deepseek-ai/*` package at runtime: the host is
* reached only through the {@link SessionPort} the caller supplies.
*
* @module dsh-task-inbox/worker-engine
*/
/** Finished results a worker keeps when configuration does not say. */
const DEFAULT_MAX_FINISHED_TASKS = 200;
/**
* Samples embedded in an approval or question request.
*
* The request exists so an orchestrator can decide without spending a separate
* `task` query, and ten samples is the same budget the directory protocol's
* request files use: enough to see the direction of the work, short enough that
* the request stays readable at a glance.
*/
const REQUEST_PROGRESS_LIMIT = 10;
/** Message recorded for a task the upstream cancelled before it started. */
const CANCELLED_BEFORE_START = "The upstream agent cancelled this task before it started; nothing ran and no conversation was opened. Dispatch it again if it is wanted after all.";
/** The decisions an orchestrator may give a pending approval. */
const ENGINE_APPROVAL_DECISIONS = [
	"allowed-once",
	"rejected",
	"delegate"
];
/** The actions an orchestrator may take on a pending question batch. */
const ENGINE_QUESTION_ACTIONS = [
	"answer",
	"cancel",
	"delegate"
];
/**
* Derive the serial lane key for one task.
*
* Tasks naming the same conversation share a lane so they run one after another;
* tasks that will open a brand new conversation get their own ephemeral lane and
* start immediately without waiting on anything else.
* @param task - task to place.
* @returns lane key.
*/
function laneKey(task) {
	return task.sessionId === "" ? `ephemeral:${task.id}` : `session:${task.sessionId}`;
}
/**
* Clamp a requested sample limit into what the progress block accepts.
* @param requested - value the caller asked for, if any.
* @returns an integer in `[1, PROGRESS_MAX_LIMIT]`.
*/
function clampLimit(requested) {
	if (requested === void 0 || !Number.isFinite(requested)) return 5;
	return Math.min(20, Math.max(1, Math.floor(requested)));
}
/**
* Clamp a requested sample window.
* @param requested - seconds the caller asked for, if any.
* @returns a non-negative integer; `0` means no window.
*/
function clampWindow(requested) {
	if (requested === void 0 || !Number.isFinite(requested)) return 0;
	return Math.max(0, Math.floor(requested));
}
/**
* Repeat the upstream's own explanation under a cancellation body.
*
* Both cancellation paths — dequeued before it started, and stopped mid-turn —
* write fixed prose that says what the state means, and the one thing that makes
* it specific is the reason the request carried.
* @param body - fixed cancellation text.
* @param reason - the request's `reason`; empty or absent when it gave none.
* @returns the body, with the reason below it when there is one.
*/
function withCancelReason(body, reason) {
	if (reason === void 0 || reason === "") return body;
	return `${body}\n\nReason: ${reason}`;
}
/**
* Forward the worker's lifetime abort into one task's controller.
*
* A composite signal would be shorter, but it cannot answer why an attempt
* ended, and `AbortSignal.any` leaves a listener on the long-lived lifetime
* signal for every task ever run.
* @param lifetime - the worker's own signal.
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
* Render a thrown value without trusting its string coercion.
* @param error - thrown value.
* @returns a message safe to log and to report.
*/
function describe$1(error) {
	if (error instanceof Error) return error.message;
	try {
		return String(error);
	} catch {
		return "<unrenderable thrown value>";
	}
}
/** One in-memory worker: lanes, lifecycle, approvals, questions, and events. */
var WorkerEngine = class {
	options;
	lanes = /* @__PURE__ */ new Map();
	running = /* @__PURE__ */ new Map();
	finished = /* @__PURE__ */ new Map();
	pendingApprovals = /* @__PURE__ */ new Map();
	pendingQuestions = /* @__PURE__ */ new Map();
	subscribers = /* @__PURE__ */ new Map();
	executions = /* @__PURE__ */ new Set();
	lifetime = new AbortController();
	last;
	submitted = 0;
	finishedCount = 0;
	cancelledCount = 0;
	/**
	* Bind this worker to its collaborators.
	* @param options - port, configuration source, and logger.
	*/
	constructor(options) {
		this.options = options;
	}
	/**
	* Accept one task, or explain why it cannot be accepted.
	*
	* The id check is deliberate about the difference between "invalid" and
	* "duplicate": a malformed id is the caller's mistake to fix, while a
	* duplicate is a task this worker already knows — queued, running, or holding
	* a cached result — and silently replacing it would lose whichever state the
	* caller did not intend to discard.
	* @param input - the task to accept.
	* @returns the accepted identity and its initial state, or the refusal.
	*/
	submitTask(input) {
		const validated = this.validateSubmission(input);
		if (!validated.ok) return {
			ok: false,
			code: validated.code,
			error: validated.error
		};
		const task = validated.task;
		const lane = this.laneFor(task);
		lane.queue.enqueue(task);
		this.submitted += 1;
		const state = lane.draining || lane.queue.size > 1 ? "queued" : "running";
		this.drainLane(laneKey(task), lane);
		return {
			ok: true,
			taskId: task.id,
			state
		};
	}
	/**
	* Read the worker's observable state.
	* @returns what a status surface reports.
	*/
	getStatus() {
		const runningIds = [...this.running.keys()];
		return {
			running: runningIds[0],
			runningIds,
			queuedIds: this.queuedIds(),
			last: this.last,
			stats: {
				submitted: this.submitted,
				finished: this.finishedCount,
				cancelled: this.cancelledCount
			}
		};
	}
	/**
	* Read where one task stands.
	*
	* The answer order is the lifecycle order: a task this worker is holding is
	* `running` even while its result is being recorded, then one waiting in a
	* lane is `queued`, then a cached result makes it `finished`, and everything
	* else is `unknown` — the signal that a dispatch was lost.
	* @param taskId - task identity.
	* @param options - sample limit and window for a running task's progress.
	* @returns the reported state.
	*/
	getTask(taskId, options = {}) {
		const attempt = this.running.get(taskId);
		if (attempt !== void 0) return {
			state: "running",
			progress: this.snapshotFor(attempt, clampLimit(options.limit), clampWindow(options.windowSec))
		};
		if (this.isQueued(taskId)) return { state: "queued" };
		const result = this.finished.get(taskId);
		if (result !== void 0) return {
			state: "finished",
			result
		};
		return { state: "unknown" };
	}
	/**
	* Read one conversation's live state and context level.
	*
	* A conversation this process holds no Agent for is reported `cold` — the
	* same answer the directory protocol gives — and the measurement may still
	* read it without waking it. A port that cannot measure loses the numbers, not
	* the state.
	* @param sessionId - conversation to read.
	* @param signal - cancellation for the measurement.
	* @returns the reported state and whatever numbers could be read.
	*/
	async getSession(sessionId, signal) {
		const live = this.options.port.status(sessionId);
		let measurement;
		try {
			measurement = await this.options.port.measure?.(sessionId, signal);
		} catch {
			measurement = void 0;
		}
		const tokens = measurement?.contextTokens;
		const window = measurement?.contextWindow;
		const ratio = contextRatio(tokens, window);
		const remote = this.remoteTargetForSession(sessionId);
		return {
			session_id: sessionId,
			state: live ?? "cold",
			...remote === void 0 ? {} : { remote },
			...tokens === void 0 ? {} : { context_tokens: tokens },
			...window === void 0 ? {} : { context_window: window },
			...ratio === void 0 ? {} : { context_ratio: ratio }
		};
	}
	/**
	* List the conversations the port can enumerate.
	*
	* A port with no enumeration has none; the empty list is the honest answer for
	* a deployment that cannot see its own live sessions, not a failure.
	*
	* A conversation rooted under a remote anchor carries that anchor's remote
	* target, derived from its recorded `cwd` on every listing so a hot-reloaded
	* remote service is never stale.
	* @returns one summary per live conversation.
	*/
	listSessions() {
		return (this.options.port.listSessions?.() ?? []).map((summary) => {
			if (summary.remote !== void 0 || summary.cwd === void 0) return summary;
			const remote = this.remoteTargetForPath(summary.cwd);
			return remote === void 0 ? summary : {
				...summary,
				remote
			};
		});
	}
	/**
	* Report the configured remote machines and anchors.
	*
	* Unavailable is a normal answer, not a failure: a composition without the
	* remote-development plugin has no remotes, and a caller asking is told so
	* once, in one boolean, rather than by an error it must special-case.
	* @returns whether remotes exist, and their secret-free summaries.
	*/
	listRemotes() {
		const port = this.options.remoteDevelopment;
		if (port === void 0 || port.isAvailable?.() === false) return {
			available: false,
			machines: [],
			anchors: []
		};
		const machines = port.listMachines();
		const anchors = port.listAnchors();
		return {
			available: true,
			machines: Array.isArray(machines) ? machines : [],
			anchors: Array.isArray(anchors) ? anchors : []
		};
	}
	/**
	* Ensure the anchor for one remote target and report where it landed.
	*
	* Awaited even though the service is synchronous, so a transport resolving
	* a `remote` target before submission accepts either shape. An unmounted
	* service is a {@link RemoteDevelopmentUnavailableError}, which the transport
	* answers as its own refusal rather than a generic invalid request.
	* @param remote - machine query and absolute remote path.
	* @returns the ensured anchor: local directory, remote path, and machine.
	* @throws when the target is malformed, no service is mounted, or the
	*   service refuses the machine or path.
	*/
	async ensureRemoteAnchor(remote) {
		const machine = typeof remote?.machine === "string" ? remote.machine.trim() : "";
		const path = typeof remote?.path === "string" ? remote.path.trim() : "";
		if (machine === "" || path === "") throw new Error("remote must name a non-empty \"machine\" and a non-empty \"path\"");
		const port = this.options.remoteDevelopment;
		if (port === void 0 || port.isAvailable?.() === false) throw new RemoteDevelopmentUnavailableError("remote-development-unavailable: the remote-development service (dsh-remote-development) is not mounted in this composition");
		const ensured = await port.ensureAnchor(machine, path);
		if (ensured === null || typeof ensured !== "object" || typeof ensured.dir !== "string" || ensured.dir === "") throw new Error("remote-development ensureAnchor did not return an anchor directory");
		return ensured;
	}
	/**
	* Map a local directory to the remote anchor it sits under, when it does.
	*
	* Every failure — no service mounted, a refusing port, a path under no
	* anchor — reads as `null`: the callers ask only to annotate a local path,
	* and an annotation that cannot be made must never break the read asking
	* for it.
	* @param localPath - local directory to classify.
	* @returns the anchor summary, or `null` when the path is not remote.
	*/
	anchorForPath(localPath) {
		const port = this.options.remoteDevelopment;
		if (port === void 0 || port.isAvailable?.() === false) return null;
		try {
			const anchor = port.anchorForPath(localPath);
			if (anchor === null || typeof anchor !== "object") return null;
			const candidate = anchor;
			if (typeof candidate.remotePath !== "string") return null;
			if (candidate.kind === "wsl") {
				if (candidate.distro !== void 0 && typeof candidate.distro !== "string") return null;
				if (candidate.host !== void 0 && typeof candidate.host !== "string") return null;
				return anchor;
			}
			if (typeof candidate.username !== "string" || typeof candidate.host !== "string" || typeof candidate.port !== "number") return null;
			return anchor;
		} catch {
			return null;
		}
	}
	/**
	* Render the remote target for a local directory, when it is under an anchor.
	* @param localPath - local directory to classify.
	* @returns `user@host:/path` or `wsl:<distro>:/path` text, or `undefined` for
	*   a local directory.
	*/
	remoteTargetForPath(localPath) {
		const anchor = this.anchorForPath(localPath);
		return anchor === null ? void 0 : formatRemoteTarget(anchor);
	}
	/**
	* Run one command directly through the exec port, with no model turn.
	*
	* The caller's defaults are completed here — `read-only` mode, the default
	* exec timeout — so every port behind this one sees a fully specified
	* request. A result that omits its directory is credited with the requested
	* one, and a result with no remote target of its own gains the anchor target
	* for the directory it ran in.
	* @param input - command, directory, and limits.
	* @returns how the command ended.
	* @throws {@link ShellUnavailableError} when no shell service is mounted.
	*/
	async runExec(input) {
		const port = this.options.exec;
		if (port === void 0 || port.isAvailable?.() === false) throw new ShellUnavailableError("shell-unavailable: cannot execute a command because no shell service (@deepseek-ai/dsh-shell) is mounted in this composition");
		const request = {
			cwd: input.cwd,
			command: input.command,
			mode: input.mode ?? "read-only",
			timeoutMs: input.timeoutMs ?? 3e4,
			...input.remote === void 0 ? {} : { remote: input.remote },
			...input.signal === void 0 ? {} : { signal: input.signal }
		};
		const result = typeof port.execute === "function" ? await port.execute(request) : await port.exec(request);
		const remote = result.remote ?? input.remote ?? this.remoteTargetForPath(input.cwd);
		return {
			...result,
			cwd: typeof result.cwd === "string" && result.cwd !== "" ? result.cwd : input.cwd,
			exitCode: result.exitCode ?? null,
			signal: result.signal ?? null,
			timedOut: result.timedOut === true,
			aborted: result.aborted === true,
			durationMs: typeof result.durationMs === "number" && Number.isFinite(result.durationMs) ? result.durationMs : 0,
			stdout: typeof result.stdout === "string" ? result.stdout : "",
			stderr: typeof result.stderr === "string" ? result.stderr : "",
			...remote === void 0 ? {} : { remote }
		};
	}
	/**
	* Alias of {@link WorkerEngine.runExec} under the exec surface's own verb.
	* @param input - command, directory, and limits.
	* @returns how the command ended.
	*/
	async execCommand(input) {
		return await this.runExec(input);
	}
	requireFsPort() {
		const port = this.options.fs;
		if (port === void 0 || port.isAvailable?.() === false) throw new FsUnavailableError("fs-unavailable: cannot perform file operations because no filesystem service (@deepseek-ai/dsh-fs) is mounted in this composition");
		return port;
	}
	/**
	* Read a line-paginated slice of a file directly through `ctx.fs`.
	* @param input - directory, path, and line/character bounds.
	* @returns the file slice and metadata.
	* @throws {@link FsUnavailableError} when no filesystem service is mounted.
	*/
	async readFile(input) {
		const port = this.requireFsPort();
		const remote = input.remote ?? this.remoteTargetForPath(input.cwd);
		const result = await port.readFile({
			...input,
			...remote === void 0 ? {} : { remote }
		});
		const annotated = result.remote ?? remote;
		return {
			...result,
			...annotated === void 0 ? {} : { remote: annotated }
		};
	}
	/**
	* Apply one or more exact-match edits to a file directly through `ctx.fs`.
	* @param input - directory, path, sandbox mode, and edit items.
	* @returns the new version and compact unified diff.
	* @throws {@link FsUnavailableError} when no filesystem service is mounted.
	*/
	async editFile(input) {
		const port = this.requireFsPort();
		const remote = input.remote ?? this.remoteTargetForPath(input.cwd);
		const result = await port.editFile({
			...input,
			mode: input.mode ?? "edit",
			...remote === void 0 ? {} : { remote }
		});
		const annotated = result.remote ?? remote;
		return {
			...result,
			...annotated === void 0 ? {} : { remote: annotated }
		};
	}
	/**
	* Create or overwrite a UTF-8 text file directly through `ctx.fs`.
	* @param input - directory, path, sandbox mode, and content.
	* @returns operation kind, size summary, and new version.
	* @throws {@link FsUnavailableError} when no filesystem service is mounted.
	*/
	async writeFile(input) {
		const port = this.requireFsPort();
		const remote = input.remote ?? this.remoteTargetForPath(input.cwd);
		const result = await port.writeFile({
			...input,
			mode: input.mode ?? "edit",
			...remote === void 0 ? {} : { remote }
		});
		const annotated = result.remote ?? remote;
		return {
			...result,
			...annotated === void 0 ? {} : { remote: annotated }
		};
	}
	/**
	* Stop one task, or report that there is nothing to stop.
	*
	* The branch order is load-bearing. A queued task is taken out of its lane and
	* recorded as cancelled immediately, because nothing has run and nobody is
	* waiting on a turn. A running task only has its attempt aborted: its own
	* `execute` settles the result, which is what keeps the reason and the
	* 0-tool-call hint in one place. A finished task is never overwritten —
	* overwriting a result the upstream may already have read is worse than
	* reporting that it is too late — and everything else is `unknown`.
	* @param taskId - task to stop.
	* @param reason - the upstream's own explanation, repeated in the result.
	* @returns which branch the task was found in.
	*/
	cancelTask(taskId, reason) {
		const removed = this.removeQueued(taskId);
		if (removed !== void 0) {
			const result = {
				taskId: removed.id,
				status: "error",
				session_id: removed.sessionId,
				cwd: removed.cwd,
				duration_sec: 0,
				error: "cancelled",
				body: this.truncate(withCancelReason(CANCELLED_BEFORE_START, reason))
			};
			this.recordFinished(result);
			this.cancelledCount += 1;
			this.publish(removed.id, {
				type: "finished",
				taskId: removed.id,
				result
			});
			return {
				ok: true,
				outcome: "cancelled_queued"
			};
		}
		const attempt = this.running.get(taskId);
		if (attempt !== void 0) {
			attempt.cancelReason = reason;
			attempt.abort.abort(CANCELLED_ABORT);
			return {
				ok: true,
				outcome: "cancelling_running"
			};
		}
		if (this.finished.has(taskId)) return {
			ok: true,
			outcome: "already_finished"
		};
		return {
			ok: false,
			outcome: "unknown",
			error: `no task or finished result named ${JSON.stringify(taskId)} exists in this worker`
		};
	}
	/**
	* Apply one decision to a pending approval.
	*
	* `delegate` is a real outcome, not a no-op: it hands the request to the
	* host's next answerer, which is how a deployment that does not want the
	* orchestrator deciding keeps its own window in charge.
	* @param approvalId - approval to settle.
	* @param input - the decision.
	* @returns whether the decision was applied.
	*/
	answerApproval(approvalId, input) {
		const decision = input.decision;
		if (!ENGINE_APPROVAL_DECISIONS.some((candidate) => candidate === decision)) return {
			ok: false,
			code: "invalid_decision",
			error: `approval decision must be one of ${ENGINE_APPROVAL_DECISIONS.join(" | ")}, got ${JSON.stringify(String(decision))}`
		};
		const entry = this.pendingApprovals.get(approvalId);
		if (entry === void 0) return {
			ok: false,
			code: "not_found",
			error: `no approval with id ${JSON.stringify(approvalId)} is pending; it was answered, withdrawn, or the task ended`
		};
		this.resolveApproval(approvalId, decision);
		return {
			ok: true,
			outcome: "applied",
			taskId: entry.payload.taskId
		};
	}
	/**
	* Apply one action to a pending question batch.
	*
	* A validation failure is returned *without* settling the question: the
	* orchestrator can fix the batch and try again under the same id, which is the
	* same promise the directory protocol makes when it refuses an answer file.
	* @param questionId - question batch to act on.
	* @param input - the action and, for `answer`, the batch it covers.
	* @returns whether the action was applied.
	*/
	answerQuestion(questionId, input) {
		const action = input.action;
		if (!ENGINE_QUESTION_ACTIONS.some((candidate) => candidate === action)) return {
			ok: false,
			code: "invalid_action",
			error: `question action must be one of ${ENGINE_QUESTION_ACTIONS.join(" | ")}, got ${JSON.stringify(String(action))}`
		};
		const entry = this.pendingQuestions.get(questionId);
		if (entry === void 0) return {
			ok: false,
			code: "not_found",
			error: `no question with id ${JSON.stringify(questionId)} is pending; it was answered, withdrawn, or the task ended`
		};
		if (action === "answer") {
			const answers = input.answers ?? [];
			const invalid = validateQuestionAnswers(entry.questions, answers);
			if (invalid !== void 0) return {
				ok: false,
				code: "invalid_answers",
				error: invalid
			};
			this.resolveQuestion(questionId, {
				kind: "answered",
				answers
			});
			return {
				ok: true,
				outcome: "answered",
				taskId: entry.payload.taskId
			};
		}
		if (action === "cancel") {
			this.resolveQuestion(questionId, {
				kind: "cancelled",
				...input.reason === void 0 ? {} : { reason: input.reason }
			});
			return {
				ok: true,
				outcome: "cancelled",
				taskId: entry.payload.taskId
			};
		}
		this.resolveQuestion(questionId, { kind: "delegate" });
		return {
			ok: true,
			outcome: "delegated",
			taskId: entry.payload.taskId
		};
	}
	/**
	* Read one pending approval without settling it.
	* @param approvalId - approval identity.
	* @returns the payload, or `undefined` when nothing is pending under that id.
	*/
	getPendingApproval(approvalId) {
		return this.pendingApprovals.get(approvalId)?.payload;
	}
	/**
	* Read one pending question batch without settling it.
	* @param questionId - question identity.
	* @returns the payload, or `undefined` when nothing is pending under that id.
	*/
	getPendingQuestion(questionId) {
		return this.pendingQuestions.get(questionId)?.payload;
	}
	/**
	* Watch one task.
	*
	* The initial snapshot is delivered synchronously before this returns, so a
	* client that subscribes right after submitting cannot miss the race between
	* the submission and the event stream: whatever already happened is in the
	* snapshot, and everything later arrives as an event.
	* @param taskId - task to watch.
	* @param listener - sink for the snapshot and every later event.
	* @returns the disposer that stops delivery to this listener.
	*/
	subscribeTask(taskId, listener) {
		let listeners = this.subscribers.get(taskId);
		if (listeners === void 0) {
			listeners = /* @__PURE__ */ new Set();
			this.subscribers.set(taskId, listeners);
		}
		listeners.add(listener);
		listener(this.snapshotEvent(taskId));
		return () => {
			const current = this.subscribers.get(taskId);
			if (current === void 0) return;
			current.delete(listener);
			if (current.size === 0) this.subscribers.delete(taskId);
		};
	}
	/**
	* Stop the worker.
	*
	* Queued lanes are dropped, every running attempt is aborted with
	* {@link ABORT_PLUGIN_STOPPED} so its own `execute` records `plugin-stopped`,
	* and every pending approval or question is withdrawn so no host turn waits on
	* an answer nobody can give anymore. Subscribers are released last, after the
	* aborted attempts settle, so a client still sees the final `finished` event.
	*/
	async stop() {
		this.lifetime.abort();
		for (const lane of this.lanes.values()) lane.queue.clear();
		this.lanes.clear();
		for (const approvalId of [...this.pendingApprovals.keys()]) this.resolveApproval(approvalId, "cancelled");
		this.pendingApprovals.clear();
		for (const questionId of [...this.pendingQuestions.keys()]) this.resolveQuestion(questionId, {
			kind: "cancelled",
			reason: "the worker stopped before the question was answered"
		});
		this.pendingQuestions.clear();
		await Promise.allSettled([...this.executions]);
		this.subscribers.clear();
	}
	/**
	* Check one submission and turn it into the dispatcher's task shape.
	* @param input - the submitted task.
	* @returns the accepted task, or the refusal.
	*/
	validateSubmission(input) {
		const hasCwd = input.cwd !== void 0;
		const hasRemote = input.remote !== void 0;
		if (hasCwd && hasRemote) return {
			ok: false,
			code: "invalid_request",
			error: "cwd and remote are mutually exclusive; pass exactly one of them"
		};
		let cwd;
		if (hasRemote) {
			const remote = input.remote;
			const machine = typeof remote?.machine === "string" ? remote.machine : "";
			const remotePath = typeof remote?.path === "string" ? remote.path : "";
			if (machine.trim() === "" || remotePath.trim() === "") return {
				ok: false,
				code: "invalid_request",
				error: "remote must name a non-empty \"machine\" and a non-empty \"path\""
			};
			const port = this.options.remoteDevelopment;
			if (port === void 0 || port.isAvailable?.() === false) return {
				ok: false,
				code: "remote-development-unavailable",
				error: "remote-development-unavailable: this task names a remote machine but the remote-development service (dsh-remote-development) is not mounted in this composition"
			};
			let dir;
			try {
				dir = port.ensureAnchor(machine, remotePath)?.dir;
			} catch (error) {
				return {
					ok: false,
					code: "invalid_request",
					error: describe$1(error)
				};
			}
			if (typeof dir !== "string" || dir === "") return {
				ok: false,
				code: "invalid_request",
				error: "remote-development ensureAnchor did not return an anchor directory"
			};
			cwd = dir;
		} else {
			const given = input.cwd;
			if (typeof given !== "string" || given === "") return {
				ok: false,
				code: "invalid_request",
				error: "cwd is required and must be a non-empty string"
			};
			cwd = given;
		}
		if (cwd.includes("\0")) return {
			ok: false,
			code: "invalid_request",
			error: "cwd must not contain NUL"
		};
		if (!isAbsolute(cwd)) return {
			ok: false,
			code: "invalid_request",
			error: `cwd must be an absolute path, got ${JSON.stringify(cwd)}`
		};
		const mode = TASK_MODES.find((candidate) => candidate === input.mode);
		if (mode === void 0) return {
			ok: false,
			code: "invalid_request",
			error: `mode must be one of ${TASK_MODES.join(" | ")}, got ${JSON.stringify(String(input.mode))}`
		};
		if (typeof input.body !== "string" || input.body.trim() === "") return {
			ok: false,
			code: "invalid_request",
			error: "body is required and must not be empty"
		};
		const rawSessionId = input.session_id;
		if (rawSessionId !== void 0 && typeof rawSessionId !== "string") return {
			ok: false,
			code: "invalid_request",
			error: "session_id must be a string when present"
		};
		const sessionId = (rawSessionId ?? "").trim();
		if (/\s/u.test(sessionId)) return {
			ok: false,
			code: "invalid_request",
			error: "session_id must not contain whitespace"
		};
		const compact = input.compact;
		if (compact !== void 0 && typeof compact !== "boolean") return {
			ok: false,
			code: "invalid_request",
			error: "compact must be a boolean when present"
		};
		let id;
		if (input.id === void 0) id = this.newTaskId();
		else {
			if (typeof input.id !== "string" || input.id === "") return {
				ok: false,
				code: "invalid_request",
				error: "id must be a non-empty string when present"
			};
			if (!isFileId(input.id)) return {
				ok: false,
				code: "invalid_request",
				error: `id must match [A-Za-z0-9][A-Za-z0-9._-]*, got ${JSON.stringify(input.id)}`
			};
			id = input.id;
		}
		if (this.isKnown(id)) return {
			ok: false,
			code: "duplicate_task_id",
			error: `task ${JSON.stringify(id)} is already queued, running, or finished in this worker; ids must be unique`
		};
		return {
			ok: true,
			task: {
				id,
				cwd,
				sessionId,
				mode,
				compact: compact ?? false,
				body: input.body.trim()
			}
		};
	}
	/**
	* Get or create the lane one task belongs on.
	* @param task - task to place.
	* @returns its lane.
	*/
	laneFor(task) {
		const key = laneKey(task);
		const existing = this.lanes.get(key);
		if (existing !== void 0) return existing;
		const lane = {
			queue: new TaskQueue(),
			draining: false
		};
		this.lanes.set(key, lane);
		return lane;
	}
	/** @returns waiting task ids across all lanes. */
	queuedIds() {
		const ids = [];
		for (const lane of this.lanes.values()) ids.push(...lane.queue.waitingIds());
		return ids;
	}
	/**
	* Test whether one task is waiting in any lane.
	* @param id - task id.
	* @returns whether it is queued.
	*/
	isQueued(id) {
		for (const lane of this.lanes.values()) if (lane.queue.has(id)) return true;
		return false;
	}
	/**
	* Test whether this worker already knows one task id.
	* @param id - candidate task id.
	* @returns whether it is queued, running, or cached.
	*/
	isKnown(id) {
		return this.running.has(id) || this.finished.has(id) || this.isQueued(id);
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
				const execution = this.execute(task);
				this.executions.add(execution);
				try {
					await execution;
				} finally {
					this.executions.delete(execution);
				}
			}
		} finally {
			lane.draining = false;
			if (lane.queue.size === 0 && this.lanes.get(key) === lane) this.lanes.delete(key);
		}
	}
	/**
	* Run one task and record its result.
	*
	* A host failure — no session controller, a refused prompt — is recorded as an
	* `error` result rather than thrown: the caller is waiting for an outcome, and
	* a silently vanished task would leave it waiting forever.
	* @param task - the task to run.
	*/
	async execute(task) {
		const startedAt = Date.now();
		const abort = new AbortController();
		const releaseAbort = forwardAbort(this.lifetime.signal, abort);
		const attempt = {
			task,
			abort,
			progress: new ProgressBuffer(startedAt),
			startedAt,
			cancelReason: void 0,
			pendingApprovalId: void 0,
			pendingQuestionId: void 0
		};
		this.running.set(task.id, attempt);
		let outcome;
		try {
			outcome = await dispatchTask(this.options.port, task, {
				signal: abort.signal,
				onProgress: (event) => {
					attempt.progress.record(event);
					this.publish(task.id, {
						type: "progress",
						taskId: task.id,
						progress: this.snapshotFor(attempt, 5, 0)
					});
				},
				onApproval: (request) => this.requestApproval(attempt, request),
				onQuestion: (request) => this.requestQuestion(attempt, request)
			});
		} catch (error) {
			const message = describe$1(error);
			outcome = {
				sessionId: task.sessionId,
				status: "error",
				body: message,
				error: message
			};
		}
		try {
			const measurement = await this.measuredContext(outcome.sessionId);
			const tokens = measurement?.contextTokens;
			const window = measurement?.contextWindow;
			const ratio = contextRatio(tokens, window);
			const body = outcome.error === "cancelled" ? withCancelReason(outcome.body, attempt.cancelReason) : outcome.body;
			const result = {
				taskId: task.id,
				status: outcome.status,
				session_id: outcome.sessionId,
				cwd: task.cwd,
				duration_sec: Math.max(0, Math.round((Date.now() - startedAt) / 1e3)),
				...outcome.error === void 0 ? {} : { error: outcome.error },
				...tokens === void 0 ? {} : { context_tokens: tokens },
				...window === void 0 ? {} : { context_window: window },
				...ratio === void 0 ? {} : { context_ratio: ratio },
				...outcome.compacted === void 0 ? {} : { compacted: outcome.compacted },
				body: this.truncate(body)
			};
			this.recordFinished(result);
			if (result.error === "cancelled") this.cancelledCount += 1;
			this.publish(task.id, {
				type: "finished",
				taskId: task.id,
				result
			});
		} finally {
			this.settleAttemptApprovals(attempt);
			this.settleAttemptQuestions(attempt);
			releaseAbort();
			if (this.running.get(task.id) === attempt) this.running.delete(task.id);
		}
	}
	/**
	* Read one conversation's context level for a finished result.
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
	* Read one live conversation's context level, without failing the read.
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
	* Render the remote target one conversation was rooted under, when it was.
	*
	* The directory comes from the port's own per-session read when it has one,
	* else from its listing — either way without waking a cold conversation —
	* and a port that refuses both reads simply leaves the session unannotated.
	* @param sessionId - conversation to classify.
	* @returns `user@host:/path` text, or `undefined` for a local conversation.
	*/
	remoteTargetForSession(sessionId) {
		let cwd;
		try {
			cwd = this.options.port.sessionCwd?.(sessionId);
		} catch {
			cwd = void 0;
		}
		if (cwd === void 0) try {
			cwd = (this.options.port.listSessions?.() ?? []).find((summary) => summary.session_id === sessionId)?.cwd;
		} catch {
			cwd = void 0;
		}
		return cwd === void 0 ? void 0 : this.remoteTargetForPath(cwd);
	}
	/**
	* Build one progress snapshot, including the live context level.
	* @param attempt - the attempt whose samples are read.
	* @param limit - samples to report.
	* @param windowSec - sample window in seconds; `0` means unlimited.
	* @returns the snapshot to embed in an answer, request, or event.
	*/
	snapshotFor(attempt, limit, windowSec) {
		const context = this.liveContext(attempt.progress.runningSessionId);
		return attempt.progress.snapshot({
			limit,
			windowSec,
			maxChars: this.options.config().maxProgressChars,
			...context === void 0 ? {} : { context }
		});
	}
	/**
	* Cut a result body to the configured budget.
	* @param body - complete body.
	* @returns the body, or its head plus the truncation marker.
	*/
	truncate(body) {
		return truncateResult(body, this.options.config().maxResultChars);
	}
	/**
	* Store one finished result, evicting the oldest when the cache is full.
	*
	* The cache is a plain insertion-ordered map: a re-recorded id moves to the
	* newest position, and every read leaves the order alone, so eviction is
	* "oldest result first" without a second bookkeeping structure.
	* @param result - result to store.
	*/
	recordFinished(result) {
		this.finished.delete(result.taskId);
		this.finished.set(result.taskId, result);
		this.finishedCount += 1;
		this.last = {
			id: result.taskId,
			status: result.status
		};
		const max = Math.max(1, this.options.config().maxFinishedTasks ?? 200);
		while (this.finished.size > max) {
			const oldest = this.finished.keys().next().value;
			if (oldest === void 0) break;
			this.finished.delete(oldest);
		}
	}
	/**
	* Deliver one event to every subscriber of a task.
	*
	* A listener that throws is reported and skipped: one broken client must not
	* take the event stream of the others down with it.
	* @param taskId - task the event belongs to.
	* @param event - the event.
	*/
	publish(taskId, event) {
		const listeners = this.subscribers.get(taskId);
		if (listeners === void 0) return;
		for (const listener of [...listeners]) try {
			listener(event);
		} catch (error) {
			this.options.logger.warn(`dsh-task-inbox: task listener for ${taskId} threw: ${describe$1(error)}`);
		}
	}
	/**
	* Build the event a new subscriber receives first.
	* @param taskId - task being watched.
	* @returns its current snapshot.
	*/
	snapshotEvent(taskId) {
		const view = this.getTask(taskId);
		const approval = this.pendingApprovalForTask(taskId);
		const question = this.pendingQuestionForTask(taskId);
		return {
			type: "snapshot",
			taskId,
			state: view.state,
			...view.progress === void 0 ? {} : { progress: view.progress },
			...view.result === void 0 ? {} : { result: view.result },
			...approval === void 0 ? {} : { pendingApproval: approval },
			...question === void 0 ? {} : { pendingQuestion: question }
		};
	}
	/**
	* Find the approval one task is blocked on, when one is.
	* @param taskId - task identity.
	* @returns the pending payload, or `undefined`.
	*/
	pendingApprovalForTask(taskId) {
		const approvalId = this.running.get(taskId)?.pendingApprovalId;
		if (approvalId !== void 0) return this.pendingApprovals.get(approvalId)?.payload;
		for (const entry of this.pendingApprovals.values()) if (entry.payload.taskId === taskId) return entry.payload;
	}
	/**
	* Find the question one task is blocked on, when one is.
	* @param taskId - task identity.
	* @returns the pending payload, or `undefined`.
	*/
	pendingQuestionForTask(taskId) {
		const questionId = this.running.get(taskId)?.pendingQuestionId;
		if (questionId !== void 0) return this.pendingQuestions.get(questionId)?.payload;
		for (const entry of this.pendingQuestions.values()) if (entry.payload.taskId === taskId) return entry.payload;
	}
	/**
	* Publish one permission request and wait for the orchestrator's decision.
	*
	* `forwardApprovals: false` delegates every request to the host's own
	* answerers; the switch is read per request, so a settings edit reaches a
	* running worker.
	* @param attempt - the attempt whose turn is blocked.
	* @param request - the host's request.
	* @returns the answer to give the host.
	*/
	requestApproval(attempt, request) {
		if (!this.options.config().forwardApprovals) return Promise.resolve("delegate");
		if (request.signal.aborted) return Promise.resolve("cancelled");
		const progress = this.snapshotFor(attempt, REQUEST_PROGRESS_LIMIT, 0);
		const approvalId = this.newApprovalId();
		const payload = {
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
		attempt.pendingApprovalId = approvalId;
		attempt.progress.setPendingApproval({
			approval_id: approvalId,
			tool_name: request.toolName,
			reason: request.reason ?? null
		});
		return new Promise((resolve) => {
			let detach = () => {};
			const entry = {
				payload,
				attempt,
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
			if (request.signal.aborted) {
				onAbort();
				return;
			}
			this.publish(attempt.task.id, {
				type: "approval_required",
				taskId: attempt.task.id,
				approval: payload
			});
		});
	}
	/**
	* Settle one pending approval exactly once.
	* @param approvalId - approval to settle.
	* @param answer - what to tell the host.
	*/
	resolveApproval(approvalId, answer) {
		const entry = this.pendingApprovals.get(approvalId);
		if (entry === void 0) return;
		this.pendingApprovals.delete(approvalId);
		entry.detach();
		if (entry.attempt.pendingApprovalId === approvalId) {
			entry.attempt.pendingApprovalId = void 0;
			entry.attempt.progress.clearPendingApproval();
		}
		entry.settle(answer);
	}
	/**
	* Withdraw every approval one attempt still has pending.
	* @param attempt - the attempt that ended.
	*/
	settleAttemptApprovals(attempt) {
		for (const [approvalId, entry] of [...this.pendingApprovals]) if (entry.attempt === attempt) this.resolveApproval(approvalId, "cancelled");
	}
	/**
	* Publish one question batch and wait for the orchestrator's answer.
	*
	* `forwardQuestions: false` delegates every batch to the host's own answerers;
	* the switch is read per batch, so a settings edit reaches a running worker.
	* @param attempt - the attempt whose turn is blocked.
	* @param request - the host's request.
	* @returns the answer to give the host.
	*/
	requestQuestion(attempt, request) {
		if (!this.options.config().forwardQuestions) return Promise.resolve({ kind: "delegate" });
		if (request.signal.aborted) return Promise.resolve({ kind: "cancelled" });
		if (request.questions.length === 0) return Promise.resolve({
			kind: "cancelled",
			reason: "dsh-task-inbox was asked to forward an empty question batch"
		});
		const progress = this.snapshotFor(attempt, REQUEST_PROGRESS_LIMIT, 0);
		const questionId = this.newQuestionId();
		const payload = {
			questionId,
			taskId: attempt.task.id,
			sessionId: progress.session_id ?? attempt.task.sessionId,
			questions: request.questions,
			...request.callId === void 0 ? {} : { callId: request.callId },
			...request.timed === true ? { timed: true } : {},
			progress
		};
		const first = request.questions[0];
		attempt.pendingQuestionId = questionId;
		attempt.progress.setPendingQuestion({
			question_id: questionId,
			question_count: request.questions.length,
			first_question: first?.question ?? "",
			intent: first?.intent?.kind ?? null
		});
		return new Promise((resolve) => {
			let detach = () => {};
			const entry = {
				payload,
				attempt,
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
			if (request.signal.aborted) {
				onAbort();
				return;
			}
			this.publish(attempt.task.id, {
				type: "question_required",
				taskId: attempt.task.id,
				question: payload
			});
		});
	}
	/**
	* Settle one pending question exactly once.
	* @param questionId - question to settle.
	* @param answer - what to tell the host.
	*/
	resolveQuestion(questionId, answer) {
		const entry = this.pendingQuestions.get(questionId);
		if (entry === void 0) return;
		this.pendingQuestions.delete(questionId);
		entry.detach();
		if (entry.attempt.pendingQuestionId === questionId) {
			entry.attempt.pendingQuestionId = void 0;
			entry.attempt.progress.clearPendingQuestion();
		}
		entry.settle(answer);
	}
	/**
	* Withdraw every question one attempt still has pending.
	* @param attempt - the attempt that ended.
	*/
	settleAttemptQuestions(attempt) {
		for (const [questionId, entry] of [...this.pendingQuestions]) if (entry.attempt === attempt) this.resolveQuestion(questionId, {
			kind: "cancelled",
			reason: "the task ended before the question was answered"
		});
	}
	/**
	* Generate a task id that is not already known to this worker.
	* @returns the new id.
	*/
	newTaskId() {
		for (;;) {
			const candidate = `t-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
			if (!this.isKnown(candidate)) return candidate;
		}
	}
	/**
	* Generate an approval id that no pending request is using.
	* @returns the new id.
	*/
	newApprovalId() {
		for (;;) {
			const candidate = `ap-${randomBytes(6).toString("hex")}`;
			if (!this.pendingApprovals.has(candidate)) return candidate;
		}
	}
	/**
	* Generate a question id that no pending request is using.
	* @returns the new id.
	*/
	newQuestionId() {
		for (;;) {
			const candidate = `q-${randomBytes(6).toString("hex")}`;
			if (!this.pendingQuestions.has(candidate)) return candidate;
		}
	}
};
// src/approval.ts
/**
* The approval vocabulary: a permission request and the id it travels under.
*
* A task can hit a host permission boundary mid-turn — a command outside its
* sandbox, a write outside its workspace. The host asks its `approval/request`
* answerers, and without one the request fails closed and the task stalls. This
* plugin answers only for tasks it is itself running: it turns the request into
* an `approval_required` event carrying everything the orchestrator needs to
* decide, and the decision comes back as `POST /v1/approvals/:id`.
*
* The shape below is the JSON payload of that event. The transport is JSON now,
* so there is no file to parse and no frontmatter to agree on.
*
* @module dsh-task-inbox/approval
*/
/**
* Build the id one approval travels under.
*
* The task id prefix lets a client waiting on that task recognize its request
* without being woken by another task's; the random tail keeps two requests of
* the same task apart.
* @param taskId - task whose turn is blocked.
* @param random - hex tail source; tests may pin it.
* @returns an id usable as the path segment of a decision.
*/
function makeApprovalId(taskId, random = () => randomBytes(3).toString("hex")) {
	return `${taskId}-${random()}`;
}
// src/cancel.ts
/**
* The cancel vocabulary: the one control operation in the protocol.
*
* A task query asks a question and is safe to repeat, so reading it twice costs
* nothing. Cancelling is not that kind of operation — it changes what the worker
* does — so it has its own endpoint rather than being another query kind:
* `POST /v1/tasks/:id/cancel` with an optional reason, answered by a
* {@link CancelOutcome} that says which branch the task was found in.
*
* The acknowledgement used to repeat a `worst_case_ms` deadline because a file
* answer was eventual. A loopback response is immediate, so only the vocabulary
* remains.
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
// src/index.ts
/** Plugin identity in cordis diagnostics. */
const name = "task-inbox";
/**
* Services this plugin cannot work without.
*
* `commands` is the only way an operator starts and stops the server, so a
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
* Mount the server and its command.
* @param ctx - plugin context.
* @param config - the configuration the loader holds, whose editable fields it
* rewrites in place.
*/
function apply(ctx, config) {
	const resolve = () => plainConfig(config);
	const logger = { warn: (message) => {
		ctx.logger.warn(message);
	} };
	const server = new InboxHttpServer({
		createEngine: () => new WorkerEngine({
			port: createSessionPort(ctx),
			config: resolve,
			logger,
			remoteDevelopment: createRemotePort(ctx),
			exec: createExecPort(ctx),
			fs: createFsPort(ctx)
		}),
		endpointFile: () => resolveEndpointFile(resolve()),
		logger
	});
	ctx.effect(() => () => {
		server.stop();
	}, "dsh-task-inbox: server lifetime");
	ctx.effect(() => ctx.commands.register(inboxCommand(server, resolve)), "dsh-task-inbox: command");
	if (resolve().autoStart) server.start(resolve().port).catch((error) => {
		logger.warn(`dsh-task-inbox: cannot start the HTTP server at load: ${describe(error)}`);
	});
}
/**
* Render a thrown value without trusting its string coercion.
* @param error - thrown value.
* @returns a message safe to log.
*/
function describe(error) {
	if (error instanceof Error) return error.message;
	try {
		return String(error);
	} catch {
		return "<unrenderable thrown value>";
	}
}
export { CANCEL_OUTCOMES, COMPACT_WITHOUT_SESSION, Config, DEFAULT_EXEC_TIMEOUT_MS, DEFAULT_FS_READ_LINES, DEFAULT_FS_READ_MAX_CHARS, DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_FINISHED_TASKS, ENDPOINT_VERSION, ENGINE_APPROVAL_DECISIONS, ENGINE_QUESTION_ACTIONS, EVENT_STREAM_PING_INTERVAL_MS, FsOperationError, FsUnavailableError, InboxHttpServer, MAX_EXEC_TIMEOUT_MS, MAX_FS_READ_MAX_CHARS, MIN_EXEC_TIMEOUT_MS, MIN_FS_READ_MAX_CHARS, NO_COMPACTION_BACKEND_MESSAGE, PROGRESS_BUFFER_CAPACITY, PROGRESS_DEFAULT_LIMIT, PROGRESS_ENTRY_CHARS, PROGRESS_MAX_LIMIT, PROGRESS_PHASES, PROGRESS_RECENT_TOOLS_CAPACITY, PROGRESS_TOOL_HINT_CHARS, ProgressBuffer, QUESTION_ACTIONS, RESULT_STATUSES, RemoteDevelopmentUnavailableError, ShellUnavailableError, TASK_MODES, WorkerEngine, apply, buildCompactUnifiedDiff, compactionFor, composePrompt, contextRatio, createExecPort, createFsPort, createRemotePort, defaultEndpointFile, dispatchTask, formatRemoteTarget, fsErrorCode, inject, isFileId, isFsUnavailableError, isRemoteDevelopmentUnavailable, isShellUnavailableError, liveContextLevel, makeApprovalId, makeQuestionId, measureSession, measurementFromMeter, measurementFromProjection, name, plainConfig, readProjectionMeasurement, resolveEndpointFile, splitLines, truncateResult, validateQuestionAnswers };

//# sourceMappingURL=index.js.map