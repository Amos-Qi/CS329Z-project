/**
 * WebSocket / HTTP messages between the web UI and the server, and the checks the server runs on them.
 * The checks are browser-safe (no node imports), so the web UI and a later guest-mode server can share
 * them.
 */

import type { TraceEvent } from "./events.ts";
import type { BoundaryKind, ModuleId, ModuleSpec } from "./model.ts";

/** A user's change to one module's definition. Unset fields keep their current value. */
export interface ModuleEdit {
	moduleId: ModuleId;
	changes: Partial<Pick<ModuleSpec, "instructions" | "validation" | "purpose">>;
	note?: string;
}

/** Edit a goal's contract, then repair its subtree and affected workflow. */
export interface GoalEdit {
	planVersion: number;
	nodeId: string;
	goal: string;
	description: string;
	input: string[];
	output: string[];
}

export interface PendingBoundary {
	boundaryId: string;
	boundary: BoundaryKind;
	moduleId?: ModuleId;
}

export type ClientMessage =
	| { type: "subscribe"; runId: string }
	/** Arms (or disarms) a one-shot pause: the agent waits at the next module boundary. */
	| { type: "set_pause_at_boundary"; runId: string; value: boolean }
	| { type: "resume"; runId: string; boundaryId: string; edits?: ModuleEdit[]; note?: string }
	/** Edit modules while the agent runs. Edits to the active module are also sent as a steering message. */
	| { type: "edit"; runId: string; edits: ModuleEdit[]; note?: string }
	| { type: "edit_goal"; runId: string; edit: GoalEdit }
	| { type: "revise"; runId: string; attemptId: string; edits: ModuleEdit[]; note?: string }
	/** Note to the agent, or a correction for the running module (moduleId). Delivered with steer(). */
	| { type: "note"; runId: string; text: string; moduleId?: ModuleId }
	| { type: "stop"; runId: string };

/** Why a live run is busy: a redo is being set up, or the plan is being revised after a goal change. */
export type BusyReason = "redo" | "goal_repair";

export interface RunControlState {
	runId: string;
	live: boolean;
	pauseAtBoundary: boolean;
	/** The run will hold after its first plan (StartRunRequest.pauseAfterPlan), until that plan or a disarm. */
	pauseAfterPlan?: boolean;
	pending?: PendingBoundary;
	/**
	 * A redo is being set up (the agent is stopped, the workspace and conversation are being rewound), or
	 * the plan is being revised after a goal change; busyReason says which.
	 */
	busy: boolean;
	/** Why busy is set (absent when not busy, and from older servers). */
	busyReason?: BusyReason;
	/** Wall-clock ms when busy started, for the Now bar's elapsed clock. */
	busySince?: number;
}

/**
 * The machine-readable half of every error the server sends, over HTTP (ApiErrorBody, with the status
 * in the comment) and over the WebSocket (the ServerMessage error).
 */
export type ApiErrorCode =
	// access (guard.ts): 403, 403, 401
	| "bad_host"
	| "bad_origin"
	| "unauthorized"
	// the request body: 415, 413, 400
	| "unsupported_media_type"
	| "body_too_large"
	| "bad_json"
	// field validation, a malformed run id: 400, 400
	| "bad_request"
	| "bad_run_id"
	// no such route (404), a known route with another method (405, with an Allow header)
	| "not_found"
	| "method_not_allowed"
	// no such run, task or variant: 404
	| "unknown_run"
	| "unknown_task"
	| "unknown_variant"
	// the requested agent is not configured on this server: 400
	| "agent_unavailable"
	// the server is shutting down: 503
	| "shutting_down"
	// anything else: 500
	| "internal"
	// WebSocket only (ServerMessage error): a frame that is no ClientMessage, a run that is not live,
	// and an error the run raised that has no code of its own
	| "bad_message"
	| "not_live"
	| "run_error"
	// run controls (WebSocket): the run is busy (BusyReason), the request is based on an outdated state,
	// the agent is not running, the request cannot apply
	| "busy"
	| "stale"
	| "not_running"
	| "invalid";

/** Every non-2xx JSON answer: `error` is for people (the panel shows it), `code` is for code. */
export interface ApiErrorBody {
	error: string;
	code: ApiErrorCode;
}

export type ServerMessage =
	| { type: "events"; runId: string; events: TraceEvent[] }
	| { type: "control"; state: RunControlState }
	/** `request`: the type of the client message this answers, when the server could tell. */
	| { type: "error"; message: string; code?: ApiErrorCode; request?: ClientMessage["type"] };

export interface TaskSummary {
	id: string;
	title: string;
	split: "pilot" | "eval" | "dev";
	variants: string[];
	/** The scripted demo agent (no API key) can run this task. */
	scripted: boolean;
}

/** GET /api/info */
export interface ServerInfo {
	/** provider/model the "model" agent uses. */
	model: string;
	hasApiKey: boolean;
	/** Default for StartRunRequest.pauseAfterPlan. */
	pauseAfterPlan: boolean;
	/** host: the app's own server (starts runs). guest: a panel server next to another harness. Absent from older servers. */
	mode?: "host" | "guest";
}

/** Which agent drives a new run: the configured model, or the scripted demo agent. */
export type AgentKind = "model" | "scripted";

export interface StartRunRequest {
	taskId: string;
	variant?: string;
	agent?: AgentKind;
	/** Wait for the overseer after the first plan. */
	pauseAfterPlan?: boolean;
}

/** A benchmark trial a run belongs to (a Harbor SWE-bench trial). */
export interface BenchmarkInfo {
	dataset: "swebench";
	job: string;
	trial: string;
	/** Instance id: result.json task_name, else the trial dir name without a trailing `__<suffix>`. */
	instance: string;
	/** verifier_result.rewards.reward (else the first numeric reward); null when the verifier gave none. */
	reward: number | null;
}

export interface RunSummary {
	runId: string;
	taskId: string;
	variant?: string;
	model: string;
	startedAt: number;
	live: boolean;
	status?: string;
	/** A name to list the run by, when the task id says little (a benchmark run: the instance id). */
	title?: string;
	/** Set for a benchmark trial. */
	benchmark?: BenchmarkInfo;
}

// ---------------------------------------------------------------------------------------------------
// Checks for untrusted input (HTTP bodies, WebSocket frames)

/** A run id: letters, digits, '.', '_', '-'; starts with a letter or digit (so never "." or ".."); at most 200 chars. */
export const RUN_ID = /^[A-Za-z0-9][\w.-]{0,199}$/;

/** Whether `id` is a run id (RUN_ID): safe to use as one folder name. */
export const isRunId = (id: unknown): id is string => typeof id === "string" && RUN_ID.test(id);

/** The longest task or variant id a StartRunRequest may carry. */
const MAX_ID = 200;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** null and undefined both mean "not given" for optional fields. */
const absent = (value: unknown): value is null | undefined => value === undefined || value === null;

/**
 * The StartRunRequest in an untrusted body, or why it is not one. An empty or null `variant` means
 * none (Home sends `variantId || undefined`). Unknown keys are ignored.
 */
export function checkStartRunRequest(value: unknown): { request: StartRunRequest } | { error: string } {
	if (!isObject(value)) return { error: "body is an object" };
	const { taskId, variant, agent, pauseAfterPlan } = value;
	if (typeof taskId !== "string" || !taskId || taskId.length > MAX_ID)
		return { error: `taskId is a task id (a string of 1 to ${MAX_ID} characters)` };
	if (!absent(variant) && (typeof variant !== "string" || variant.length > MAX_ID))
		return { error: `variant is a variant id (a string of at most ${MAX_ID} characters)` };
	if (!absent(agent) && agent !== "model" && agent !== "scripted") return { error: "agent is model or scripted" };
	if (!absent(pauseAfterPlan) && typeof pauseAfterPlan !== "boolean") return { error: "pauseAfterPlan is a boolean" };
	const request: StartRunRequest = { taskId };
	if (typeof variant === "string" && variant) request.variant = variant;
	if (agent === "model" || agent === "scripted") request.agent = agent;
	if (typeof pauseAfterPlan === "boolean") request.pauseAfterPlan = pauseAfterPlan;
	return { request };
}

/** Thrown inside the field readers below; checkClientMessage turns it into `{ error }`. */
class FieldError extends Error {}

function needString(value: unknown, name: string): string {
	if (typeof value !== "string") throw new FieldError(`${name} is a string`);
	return value;
}

function optString(value: unknown, name: string): string | undefined {
	return absent(value) ? undefined : needString(value, name);
}

function needStrings(value: unknown, name: string): string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
		throw new FieldError(`${name} is a list of strings`);
	return [...value];
}

/** Copies `fields` without the undefined ones, so a checked message has no empty keys. */
function defined<T extends object>(fields: T): T {
	return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T;
}

/** One ModuleEdit: the known `changes` keys are checked, unknown ones are dropped. */
function moduleEdit(value: unknown, at: string): ModuleEdit {
	if (!isObject(value)) throw new FieldError(`${at} is an object`);
	const moduleId = needString(value.moduleId, `${at}.moduleId`);
	if (!isObject(value.changes)) throw new FieldError(`${at}.changes is an object`);
	const { instructions, purpose, validation } = value.changes;
	const changes: ModuleEdit["changes"] = defined({
		instructions: optString(instructions, `${at}.changes.instructions`),
		purpose: optString(purpose, `${at}.changes.purpose`),
		validation: absent(validation) ? undefined : needStrings(validation, `${at}.changes.validation`),
	});
	return defined({ moduleId, changes, note: optString(value.note, `${at}.note`) });
}

function moduleEdits(value: unknown, name = "edits"): ModuleEdit[] {
	if (!Array.isArray(value)) throw new FieldError(`${name} is a list of module edits`);
	return value.map((edit, i) => moduleEdit(edit, `${name}[${i}]`));
}

function goalEdit(value: unknown): GoalEdit {
	if (!isObject(value)) throw new FieldError("edit is an object");
	const { planVersion } = value;
	if (typeof planVersion !== "number" || !Number.isFinite(planVersion))
		throw new FieldError("edit.planVersion is a number");
	return {
		planVersion,
		nodeId: needString(value.nodeId, "edit.nodeId"),
		goal: needString(value.goal, "edit.goal"),
		description: needString(value.description, "edit.description"),
		input: needStrings(value.input, "edit.input"),
		output: needStrings(value.output, "edit.output"),
	};
}

type MessageOf<K extends ClientMessage["type"]> = Extract<ClientMessage, { type: K }>;

/**
 * One reader per ClientMessage variant: it builds the normalised message (known fields only) or throws
 * a FieldError. The mapped type makes TypeScript require a reader for every variant, so a new variant
 * cannot go unchecked.
 */
const CHECKS: { [K in ClientMessage["type"]]: (m: Fields, runId: string) => MessageOf<K> } = {
	subscribe: (_m, runId) => ({ type: "subscribe", runId }),
	stop: (_m, runId) => ({ type: "stop", runId }),
	set_pause_at_boundary: (m, runId) => {
		if (typeof m.value !== "boolean") throw new FieldError("value is a boolean");
		return { type: "set_pause_at_boundary", runId, value: m.value };
	},
	resume: (m, runId) =>
		defined({
			type: "resume" as const,
			runId,
			boundaryId: needString(m.boundaryId, "boundaryId"),
			edits: absent(m.edits) ? undefined : moduleEdits(m.edits),
			note: optString(m.note, "note"),
		}),
	edit: (m, runId) =>
		defined({ type: "edit" as const, runId, edits: moduleEdits(m.edits), note: optString(m.note, "note") }),
	edit_goal: (m, runId) => ({ type: "edit_goal", runId, edit: goalEdit(m.edit) }),
	revise: (m, runId) =>
		defined({
			type: "revise" as const,
			runId,
			attemptId: needString(m.attemptId, "attemptId"),
			edits: moduleEdits(m.edits),
			note: optString(m.note, "note"),
		}),
	note: (m, runId) =>
		defined({
			type: "note" as const,
			runId,
			text: needString(m.text, "text"),
			moduleId: optString(m.moduleId, "moduleId"),
		}),
};

/** The ClientMessage types, in CHECKS order. */
export const CLIENT_MESSAGE_TYPES = Object.keys(CHECKS) as ClientMessage["type"][];

/** `value.type` when it names a ClientMessage type (so an error can say which request it answers). */
export function clientMessageType(value: unknown): ClientMessage["type"] | undefined {
	if (!isObject(value) || typeof value.type !== "string") return undefined;
	return Object.hasOwn(CHECKS, value.type) ? (value.type as ClientMessage["type"]) : undefined;
}

/**
 * A ClientMessage from an untrusted WebSocket frame (already JSON-parsed): a normalised copy with only
 * the known fields, or why it is not one. Unknown keys inside a module edit's `changes` are dropped,
 * not refused, so a panel that sends extra fields still works. Strings have no length cap beyond the
 * frame size limit.
 */
export function checkClientMessage(value: unknown): { message: ClientMessage } | { error: string } {
	if (!isObject(value)) return { error: "a message is an object" };
	const type = clientMessageType(value);
	if (!type) return { error: `type is one of ${CLIENT_MESSAGE_TYPES.join(", ")}` };
	if (!isRunId(value.runId)) return { error: "runId is a run id" };
	try {
		return { message: CHECKS[type](value, value.runId) };
	} catch (error) {
		if (error instanceof FieldError) return { error: error.message };
		throw error;
	}
}
