/**
 * reduceTrace(): the one function both UI conditions use to turn a trace into state.
 * Keeping a single reducer is part of the equivalence contract (docs/design.md §6.3):
 * the views may only differ in how they organize this state, not in what it contains.
 */

import type { AuditReport, GoalRepairOutcome, RunEndReason, RunInfo, TraceEvent } from "./events.ts";
import {
	blockKindOf,
	legacyCloseCause,
	legacyGoalEdit,
	legacyIncomplete,
	legacyInvalidationCause,
	legacyPlanCause,
} from "./legacy.ts";
import type {
	Action,
	Attempt,
	BoundaryKind,
	Checkpoint,
	Dependency,
	GoalContract,
	HoldCause,
	Intervention,
	ModuleId,
	ModuleVersion,
	PlanVersion,
} from "./model.ts";
import type { ModelUsage } from "./version.ts";

/** stopped: its latest attempt (not replaced by a redo) was closed without finish_module. */
export type ModuleStatus =
	| "pending"
	| "active"
	| "paused"
	| "completed"
	| "failed"
	| "stopped"
	| "invalidated"
	| "dropped";

export interface ModuleState {
	id: ModuleId;
	versions: ModuleVersion[];
	latest: ModuleVersion;
	attemptIds: string[];
	inPlan: boolean;
	status: ModuleStatus;
}

export interface Narration {
	seq: number;
	t: number;
	attemptId: string | null;
	text: string;
}

export type RunStatus = "idle" | "running" | "paused" | "completed" | "aborted" | "error";

export const UNASSIGNED = "unassigned";

/** One goal change by the overseer and the repair it started. */
export interface GoalRepair {
	interventionId: string;
	nodeId: string;
	/** Trace position and time of the edit_goal intervention (legacy: of the post-success intervention). */
	seq: number;
	at: number;
	/** The contract before and after (absent for legacy records: the trace has only the trees). */
	before?: GoalContract;
	after?: GoalContract;
	/** The plan version the edit was made against, and the one the repair produced. */
	fromPlan?: number;
	planVersion?: number;
	/** Absent while the repair runs. */
	outcome?: GoalRepairOutcome;
	endSeq?: number;
	error?: string;
	/** Modules whose attempts the repair invalidated. */
	affected: ModuleId[];
	/** Recorded by a server without edit_goal: the change is known only after it succeeded. */
	legacy?: boolean;
}

/** One planner run (planning_started … planning_ended). */
export interface PlanningRun {
	planningId: string;
	kind: "plan" | "repair";
	nodeId?: string;
	toolCallId?: string;
	startSeq: number;
	startedAt: number;
	endedAt?: number;
	/** aborted: also when run_ended came while it was still running. */
	status: "running" | "completed" | "failed" | "aborted";
	checked: number;
	pending: number;
	calls: number;
	lastGoal?: string;
	error?: string;
	/** While running: the sum of its steps so far; once ended: planning_ended's total. */
	usage?: ModelUsage;
	planVersion?: number;
}

export interface RunState {
	run?: RunInfo;
	prompt?: string;
	plans: PlanVersion[];
	modules: Record<ModuleId, ModuleState>;
	/** Current plan order, followed by dropped modules. */
	moduleOrder: ModuleId[];
	attempts: Record<string, Attempt>;
	attemptOrder: string[];
	actions: Record<string, Action>;
	actionOrder: string[];
	/** Action ids per attempt id; unassigned actions are under UNASSIGNED. */
	actionsByAttempt: Record<string, string[]>;
	activeAttemptId: string | null;
	narration: Narration[];
	checkpoints: Checkpoint[];
	/**
	 * The boundary the agent is held at; `since` is when it started waiting; `cause` when the host held the run
	 * itself (the review after a goal repair).
	 */
	pendingBoundary?: {
		boundaryId: string;
		boundary: BoundaryKind;
		moduleId?: ModuleId;
		since: number;
		cause?: HoldCause;
	};
	interventions: Intervention[];
	/** Goal changes and their repairs, in trace order. */
	goalRepairs: GoalRepair[];
	/** Planner runs, in trace order. */
	planning: PlanningRun[];
	dependencies: Dependency[];
	/** Trace position of each action's start, attempt start/end and the first plan (for ordering). */
	actionSeq: Record<string, number>;
	attemptSeq: Record<string, { start: number; end?: number }>;
	firstPlanSeq?: number;
	/** Trace position of the latest attempt start or end, plan version or redo (what the Now bar's action is "since"). */
	boundarySeq?: number;
	/** Trace spans a redo discarded: from the start of the first replaced attempt to the invalidation. */
	discarded: { from: number; to: number }[];
	audit?: AuditReport;
	status: RunStatus;
	error?: string;
	/** Why the run ended (run_ended.reason; older traces: "incomplete_plan" from the error text, else absent). */
	endReason?: RunEndReason;
	/** reason "incomplete_plan": the first unfinished module. */
	endNext?: ModuleId;
	/** The host's words for the end (run_ended.detail), e.g. "The server shut down (SIGTERM)". */
	endDetail?: string;
	lastSeq: number;
	startedAt?: number;
	endedAt?: number;
}

export function emptyRunState(): RunState {
	return {
		plans: [],
		modules: {},
		moduleOrder: [],
		attempts: {},
		attemptOrder: [],
		actions: {},
		actionOrder: [],
		actionsByAttempt: { [UNASSIGNED]: [] },
		activeAttemptId: null,
		narration: [],
		checkpoints: [],
		interventions: [],
		goalRepairs: [],
		planning: [],
		dependencies: [],
		actionSeq: {},
		attemptSeq: {},
		discarded: [],
		status: "idle",
		lastSeq: -1,
	};
}

export function reduceTrace(events: readonly TraceEvent[]): RunState {
	const state = emptyRunState();
	const ctx: ReduceContext = { tracker: new FileDependencyTracker() };
	for (const event of events) applyEvent(state, event, ctx);
	finalize(state, ctx.tracker);
	return state;
}

/** What the reducer keeps between events besides the state. */
interface ReduceContext {
	tracker: FileDependencyTracker;
	/** Modules of the last goal-edit invalidation no repair claimed yet (a legacy goal edit records them after). */
	goalEditAffected?: ModuleId[];
}

function addModuleVersion(state: RunState, version: ModuleVersion): void {
	const existing = state.modules[version.moduleId];
	if (existing) {
		existing.versions.push(version);
		existing.latest = version;
	} else {
		state.modules[version.moduleId] = {
			id: version.moduleId,
			versions: [version],
			latest: version,
			attemptIds: [],
			inPlan: false,
			status: "pending",
		};
	}
}

function applyEvent(state: RunState, event: TraceEvent, ctx: ReduceContext): void {
	const tracker = ctx.tracker;
	state.lastSeq = event.seq;
	switch (event.type) {
		case "run_started":
			state.run = event.run;
			state.prompt = event.prompt;
			state.status = "running";
			state.startedAt = event.t;
			break;
		case "plan_version": {
			state.firstPlanSeq ??= event.seq;
			state.boundarySeq = event.seq;
			// copies only: the panel re-reads the events
			const cause = event.plan.cause ?? legacyPlanCause(event.plan, event.modules);
			state.plans.push(cause ? { ...event.plan, cause } : event.plan);
			const repair = cause?.kind === "goal_edit";
			for (const version of event.modules) {
				// instructions a goal repair wrote are the planner's, not the overseer's (older servers wrote "user")
				addModuleVersion(state, repair && version.author === "user" ? { ...version, author: "repair" } : version);
			}
			const inPlan = new Set(event.plan.moduleOrder);
			for (const module of Object.values(state.modules)) module.inPlan = inPlan.has(module.id);
			const dropped = state.moduleOrder.filter((id) => !inPlan.has(id));
			state.moduleOrder = [...event.plan.moduleOrder, ...dropped];
			break;
		}
		case "module_version":
			addModuleVersion(state, event.module);
			break;
		case "attempt_started": {
			const attempt = { ...event.attempt };
			state.attempts[attempt.attemptId] = attempt;
			state.attemptOrder.push(attempt.attemptId);
			state.attemptSeq[attempt.attemptId] = { start: event.seq };
			state.boundarySeq = event.seq;
			state.actionsByAttempt[attempt.attemptId] = [];
			state.modules[attempt.moduleId]?.attemptIds.push(attempt.attemptId);
			state.activeAttemptId = attempt.attemptId;
			break;
		}
		case "attempt_ended": {
			const attempt = state.attempts[event.attemptId];
			if (!attempt) break;
			attempt.status = event.status;
			attempt.endedAt = event.t;
			attempt.summary = event.summary;
			attempt.outputs = event.outputs;
			attempt.validation = event.validation;
			attempt.endCheckpoint = event.endCheckpoint;
			attempt.fileChanges = event.fileChanges;
			const closedBy = event.cause ?? legacyCloseCause(event.status, event.summary);
			if (closedBy) attempt.closedBy = closedBy;
			if (event.protocolWarnings) attempt.protocolWarnings = event.protocolWarnings;
			const seqs = state.attemptSeq[event.attemptId];
			if (seqs) seqs.end = event.seq;
			state.boundarySeq = event.seq;
			if (state.activeAttemptId === event.attemptId) state.activeAttemptId = null;
			break;
		}
		case "attempts_invalidated": {
			const cause = event.cause ?? legacyInvalidationCause(event.reason);
			// the end state of attempts that were still running when they were cut off
			for (const end of event.ends ?? []) {
				const attempt = state.attempts[end.attemptId];
				if (!attempt || attempt.endCheckpoint) continue;
				attempt.endCheckpoint = end.endCheckpoint;
				attempt.fileChanges = end.fileChanges;
			}
			const starts: number[] = [];
			const modules: ModuleId[] = [];
			for (const id of event.attemptIds) {
				const attempt = state.attempts[id];
				if (!attempt) continue;
				attempt.status = "invalidated";
				attempt.statusReason = event.reason;
				attempt.invalidatedBy = cause;
				// an attempt replaced while it ran never gets attempt_ended: it ended here
				attempt.endedAt ??= event.t;
				if (state.activeAttemptId === id) state.activeAttemptId = null;
				const start = state.attemptSeq[id]?.start;
				if (start !== undefined) starts.push(start);
				if (!modules.includes(attempt.moduleId)) modules.push(attempt.moduleId);
			}
			state.boundarySeq = event.seq;
			if (cause === "redo") {
				// a redo restored the workspace: the work in the span is gone, and so are its writes
				if (starts.length) state.discarded.push({ from: Math.min(...starts), to: event.seq });
				tracker.onInvalidate(event.attemptIds);
				break;
			}
			// a goal edit keeps the files: no discarded span, the last writers stay valid
			const repair = event.interventionId
				? state.goalRepairs.findLast((r) => r.interventionId === event.interventionId)
				: state.goalRepairs.findLast((r) => !r.outcome && !r.legacy);
			if (repair) repair.affected = union(repair.affected, modules);
			else ctx.goalEditAffected = union(ctx.goalEditAffected ?? [], modules);
			break;
		}
		case "action_started": {
			const action = { ...event.action };
			state.actions[action.actionId] = action;
			state.actionOrder.push(action.actionId);
			state.actionSeq[action.actionId] = event.seq;
			const key = action.attemptId ?? UNASSIGNED;
			state.actionsByAttempt[key] = [...(state.actionsByAttempt[key] ?? []), action.actionId];
			// a refused call touched nothing
			if (!action.blocked) tracker.onAccess(state, action);
			break;
		}
		case "action_ended": {
			const action = state.actions[event.actionId];
			if (!action) break;
			action.endedAt = event.t;
			action.isError = event.isError;
			action.resultPreview = event.resultPreview;
			action.fileChanges = event.fileChanges;
			action.test = event.test;
			// a command that looked like a test run but printed no test summary was not one
			if (action.isTest && !event.test) action.isTest = false;
			// older servers recorded the gate's refusals as host actions that failed with the gate's text
			if (!action.blocked && action.source === "host" && event.isError) {
				const blocked = blockKindOf(event.resultPreview);
				if (blocked) action.blocked = blocked;
			}
			if (!event.isError) tracker.onWrite(state, action);
			break;
		}
		case "assistant_text":
			state.narration.push({ seq: event.seq, t: event.t, attemptId: event.attemptId, text: event.text });
			break;
		case "checkpoint":
			state.checkpoints.push(event.checkpoint);
			break;
		case "boundary_paused":
			state.pendingBoundary = {
				boundaryId: event.boundaryId,
				boundary: event.boundary,
				moduleId: event.moduleId,
				since: event.t,
				...(event.cause ? { cause: event.cause } : {}),
			};
			state.status = "paused";
			break;
		case "boundary_resumed":
			if (state.pendingBoundary?.boundaryId === event.boundaryId) state.pendingBoundary = undefined;
			if (state.status === "paused") state.status = "running";
			break;
		case "intervention": {
			const i = event.intervention;
			state.interventions.push({ ...i });
			if (i.kind === "revise") state.status = "running";
			if (i.kind === "edit_goal" && i.goal) {
				state.goalRepairs.push({
					interventionId: i.interventionId,
					nodeId: i.goal.nodeId,
					seq: event.seq,
					at: i.at,
					before: i.goal.before,
					after: i.goal.after,
					fromPlan: i.goal.planVersion,
					affected: [],
				});
			}
			const legacy = legacyGoalEdit(i);
			if (legacy) {
				// an older server: the change is recorded only after the repair succeeded (plan and invalidation came first)
				state.goalRepairs.push({
					interventionId: i.interventionId,
					nodeId: legacy.nodeId,
					seq: event.seq,
					at: i.at,
					fromPlan: state.plans.at(-2)?.version,
					planVersion: state.plans.at(-1)?.version,
					outcome: "applied",
					endSeq: event.seq,
					affected: ctx.goalEditAffected ?? [],
					legacy: true,
				});
				ctx.goalEditAffected = undefined;
			}
			break;
		}
		case "intervention_delivered": {
			const intervention = state.interventions.find((i) => i.interventionId === event.interventionId);
			if (intervention) {
				intervention.deliveredAt = event.t;
				intervention.deliveredVia = event.via ?? "steer";
			}
			break;
		}
		case "intervention_dropped": {
			const intervention = state.interventions.find((i) => i.interventionId === event.interventionId);
			if (intervention) {
				intervention.droppedAt = event.t;
				intervention.dropReason = event.reason;
			}
			break;
		}
		case "goal_repair_ended": {
			const repair = state.goalRepairs.findLast((r) => r.interventionId === event.interventionId);
			if (repair && !repair.outcome) {
				repair.outcome = event.outcome;
				repair.endSeq = event.seq;
				if (event.planVersion !== undefined) repair.planVersion = event.planVersion;
				if (event.affected) repair.affected = union(repair.affected, event.affected);
				if (event.error !== undefined) repair.error = event.error;
			}
			state.boundarySeq = event.seq;
			break;
		}
		case "planning_started":
			state.planning.push({
				planningId: event.planningId,
				kind: event.kind,
				...(event.nodeId !== undefined ? { nodeId: event.nodeId } : {}),
				...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
				startSeq: event.seq,
				startedAt: event.t,
				status: "running",
				checked: 0,
				pending: 0,
				calls: 0,
			});
			break;
		case "planning_step": {
			const planning = runningPlanning(state, event.planningId);
			if (!planning) break;
			planning.checked = event.checked;
			planning.pending = event.pending;
			planning.calls++;
			if (event.goal !== undefined) planning.lastGoal = event.goal;
			if (event.usage) planning.usage = addUsage(planning.usage, event.usage);
			break;
		}
		case "planning_ended": {
			const planning = runningPlanning(state, event.planningId);
			if (!planning) break;
			planning.status = event.status;
			planning.endedAt = event.t;
			planning.checked = event.checked;
			planning.calls = event.calls;
			planning.usage = event.usage;
			if (event.error !== undefined) planning.error = event.error;
			if (event.planVersion !== undefined) planning.planVersion = event.planVersion;
			break;
		}
		case "module_tool_error":
			// no state: the views read these from the events
			break;
		case "audit":
			state.audit = event.report;
			break;
		case "run_ended": {
			state.status = event.status;
			state.error = event.error;
			state.endedAt = event.t;
			state.pendingBoundary = undefined;
			const incomplete = event.reason ? undefined : legacyIncomplete(event.error);
			state.endReason = event.reason ?? (incomplete ? "incomplete_plan" : undefined);
			state.endNext = event.nextModule ?? incomplete?.next;
			state.endDetail = event.detail;
			// a planner the run ended under never finished
			for (const planning of state.planning) {
				if (planning.status !== "running") continue;
				planning.status = "aborted";
				planning.endedAt = event.t;
			}
			break;
		}
	}
}

function union<T>(a: readonly T[], b: readonly T[]): T[] {
	return [...a, ...b.filter((x) => !a.includes(x))];
}

function runningPlanning(state: RunState, planningId: string): PlanningRun | undefined {
	return state.planning.findLast((p) => p.planningId === planningId && p.status === "running");
}

function addUsage(a: ModelUsage | undefined, b: ModelUsage): ModelUsage {
	if (!a) return { tokens: { ...b.tokens }, cost: b.cost };
	return {
		tokens: {
			input: a.tokens.input + b.tokens.input,
			output: a.tokens.output + b.tokens.output,
			cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
			cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
			total: a.tokens.total + b.tokens.total,
		},
		cost: a.cost + b.cost,
	};
}

function finalize(state: RunState, tracker: FileDependencyTracker): void {
	const deps = new Map<string, Dependency>();
	for (const module of Object.values(state.modules)) {
		for (const from of module.latest.dependsOn) {
			if (!state.modules[from]) continue;
			deps.set(`declared:${from}->${module.id}`, { from, to: module.id, kind: "declared" });
		}
	}
	for (const dep of tracker.recorded.values()) {
		if (!deps.has(`declared:${dep.from}->${dep.to}`)) deps.set(`recorded:${dep.from}->${dep.to}`, dep);
	}
	state.dependencies = [...deps.values()];

	for (const module of Object.values(state.modules)) module.status = moduleStatus(state, module);
}

function moduleStatus(state: RunState, module: ModuleState): ModuleStatus {
	const attempts = module.attemptIds.map((id) => state.attempts[id]).filter((a): a is Attempt => !!a);
	// the latest attempt a redo or goal edit did not replace
	const last = attempts.filter((a) => a.status !== "invalidated").at(-1);
	if (last?.status === "running") {
		return state.pendingBoundary && state.pendingBoundary.moduleId === module.id ? "paused" : "active";
	}
	if (state.pendingBoundary?.boundary === "before_start" && state.pendingBoundary.moduleId === module.id) {
		return "paused";
	}
	if (!module.inPlan) return "dropped";
	if (last?.status === "completed") return "completed";
	if (last?.status === "failed") return "failed";
	if (last?.status === "abandoned") return "stopped";
	if (attempts.length > 0) return "invalidated";
	return "pending";
}

/** Derives "recorded" dependencies: module B touched a file last written by module A. */
class FileDependencyTracker {
	readonly recorded = new Map<string, Dependency>();
	private lastWriter = new Map<string, { moduleId: ModuleId; attemptId: string }>();

	onAccess(state: RunState, action: Action): void {
		const reader = moduleOf(state, action);
		const path = actionPath(state, action);
		if (!reader || !path) return;
		const writer = this.lastWriter.get(path)?.moduleId;
		if (writer && writer !== reader) {
			this.recorded.set(`${writer}->${reader}`, { from: writer, to: reader, kind: "recorded", label: path });
		}
	}

	onWrite(state: RunState, action: Action): void {
		const writer = moduleOf(state, action);
		if (!writer || !action.attemptId) return;
		for (const change of action.fileChanges ?? []) {
			this.lastWriter.set(normalizePath(state, change.path), { moduleId: writer, attemptId: action.attemptId });
		}
	}

	/** A redo restored the workspace: what replaced attempts wrote is gone. */
	onInvalidate(attemptIds: string[]): void {
		const gone = new Set(attemptIds);
		for (const [path, writer] of this.lastWriter) if (gone.has(writer.attemptId)) this.lastWriter.delete(path);
	}
}

function moduleOf(state: RunState, action: Action): ModuleId | undefined {
	return action.attemptId ? state.attempts[action.attemptId]?.moduleId : undefined;
}

function actionPath(state: RunState, action: Action): string | undefined {
	const path = action.args.path ?? action.args.file_path;
	return typeof path === "string" ? normalizePath(state, path) : undefined;
}

export function normalizePath(state: Pick<RunState, "run">, path: string): string {
	let p = path;
	const ws = state.run?.workspace;
	if (ws && p.startsWith(`${ws}/`)) p = p.slice(ws.length + 1);
	if (p.startsWith("./")) p = p.slice(2);
	return p;
}
