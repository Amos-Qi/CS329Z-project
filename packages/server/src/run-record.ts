/**
 * One record per run (A-run-records): what it ran under, what it did, what it cost, read from its trace and pi's
 * session stats. Pure, except the small file helpers at the end.
 *
 * Usage has three parts. The session's (pi's SessionStats: the agent's own model calls) is in stats.json's
 * top-level fields, as before. The planner's model calls (the BFS goal tree for plan_modules, and goal repairs)
 * are not session messages, so pi never counts them; the trace records them on planning_step / planning_ended
 * (TRACE_VERSION 3), and they are added here. A trace older than that could not have recorded them: its planning
 * usage is null (unknown), never 0, so an older run is not shown as cheaper than it was. The one exception is a
 * trace with planning events but no traceVersion (servers that recorded the planner before run_started carried a
 * version): its planning events are the complete record, so they count.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionStats } from "@earendil-works/pi-coding-agent";
import {
	computeFlags,
	type InterventionKind,
	legacyGoalEdit,
	type ModelUsage,
	type ProtocolInfo,
	planModules,
	type RunEndReason,
	type RunSettings,
	type RunState,
	type RunStatus,
	reduceTrace,
	type TokenCounts,
	type TraceEvent,
	UNASSIGNED,
} from "@vcm/protocol";

/** The first TRACE_VERSION whose traces record planner usage (planning_started / _step / _ended). */
export const PLANNING_TRACE_VERSION = 3;

/** Model usage and how many model calls it took. */
export interface UsageBlock extends ModelUsage {
	calls: number;
}

/** Planner usage by source: the plan_modules goal tree ("planning") and goal repairs ("repair"). */
export interface PlanningUsage {
	planning: UsageBlock;
	repair: UsageBlock;
}

/** What tasks/grade.py --json prints (the parts a record keeps). */
export interface GradeCounts {
	passed: number;
	failed: number;
	errors: number;
}
export interface Grade {
	ok: boolean;
	visible?: GradeCounts;
	/** null: the task has no hidden tests (it is graded on its own). */
	hidden?: GradeCounts | null;
}

/** What a run needs from pi's SessionStats (stats.json read back may be partial). */
export type SessionUsageSource = Pick<SessionStats, "tokens" | "cost">;

/** stats.json: pi's SessionStats unchanged (session usage only, as before), plus the planner's usage and the sum. */
export type RunStats<S extends SessionUsageSource = SessionStats> = S & {
	/** Planner calls (plan and repair), absent when the trace could not have recorded them (planningUsage null). */
	planning?: { calls: number; tokens: TokenCounts; cost: number; bySource: PlanningUsage };
	/** Session + planning + repair. */
	combined?: ModelUsage;
};

export interface RunCompliance {
	/** Modules on the current plan. */
	modules: number;
	planVersions: number;
	attempts: number;
	/** Every recorded action, blocked calls included (the formulas below are the record CLI's, unchanged). */
	actions: number;
	/**
	 * Share of actions inside a module; actions before the first plan count as orientation, not misses.
	 * null when the agent never planned (nothing could be assigned: the protocol was not followed).
	 */
	assigned: number | null;
	unassignedAfterPlan: number;
	meanActionsPerAttempt: number;
	/** Modules on the current plan whose latest attempt (not replaced, not abandoned) completed. */
	completedModules: number;
	flags: string[];
	missingActions: number;
	unattributedChanges: number;
	/** Calls the module gate refused (they never ran). Older traces: host actions that failed with the gate's text. */
	blockedCalls: number;
	/** Module tool calls the extension rejected (module_tool_error); 0 before servers recorded them. */
	moduleToolErrors: number;
	/** Planner runs (plan and repair), the failed ones, and their model calls. */
	plannings: number;
	failedPlannings: number;
	planningCalls: number;
}

export interface RunUsage {
	/** The agent session's own model calls (stats.json); null when there are no stats. */
	session: ModelUsage | null;
	/** null: the trace predates TRACE_VERSION 3 (and has no planning events), so it could not have recorded them. */
	planning: UsageBlock | null;
	repair: UsageBlock | null;
	/** session + planning + repair; null when either part is unknown. */
	total: ModelUsage | null;
	/** (planning + repair) cost / total cost; null when the total is unknown or cost nothing. */
	planningShare: number | null;
}

/** runs/<id>/record.json. */
export interface RunRecord {
	recordVersion: 1;
	runId: string;
	taskId: string;
	variant?: string;
	model: string;
	/** From run_started.settings; "model" / "modules" in traces recorded before it. */
	agent: RunSettings["agent"];
	arm: RunSettings["arm"];
	/** run_started.protocol: the protocol version, the knobs, the code's git sha. null: not recorded. */
	protocol: ProtocolInfo | null;
	thinking?: string;
	pauseAfterPlan?: boolean;
	/** run_started.run.traceVersion; 1 when absent. */
	traceVersion: number;
	status: RunStatus;
	error?: string;
	/** run_ended.reason (older traces: incomplete_plan from the error text) and the host's words. */
	reason?: RunEndReason;
	detail?: string;
	/** run_started and the last run_ended (wall clock, ms). */
	startedAt: number;
	endedAt?: number;
	/** run_started → the last run_ended, held time included. */
	wallSeconds?: number;
	/** Time held at a boundary (boundary_paused → boundary_resumed, or → run_ended). */
	heldSeconds: number;
	/** Time the planner ran (planning_started → its end). */
	planningSeconds: number;
	compliance: RunCompliance;
	usage: RunUsage;
	interventions: Record<InterventionKind, number>;
	/** Set by the record CLI: the grade (null when the grader's output could not be read), and the suite. */
	grade?: Grade | null;
	suite?: string;
}

// ---- usage ------------------------------------------------------------------------------------

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const TOKEN_KEYS = [
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"total",
] as const satisfies readonly (keyof TokenCounts)[];

function tokens(source: Partial<TokenCounts> | undefined): TokenCounts {
	return {
		input: num(source?.input),
		output: num(source?.output),
		cacheRead: num(source?.cacheRead),
		cacheWrite: num(source?.cacheWrite),
		total: num(source?.total),
	};
}

const zero = (): UsageBlock => ({ tokens: tokens(undefined), cost: 0, calls: 0 });

/** a + b (missing numbers count as 0). */
function add(a: ModelUsage, b: ModelUsage | undefined): ModelUsage {
	const sum = tokens(a.tokens);
	for (const key of TOKEN_KEYS) sum[key] += num(b?.tokens?.[key]);
	return { tokens: sum, cost: num(a.cost) + num(b?.cost) };
}

function addBlock(a: UsageBlock, b: ModelUsage | undefined, calls: number): UsageBlock {
	return { ...add(a, b), calls: a.calls + calls };
}

/** The session's usage from SessionStats (or stats.json read back); null when it has none. */
export function sessionUsage(stats: Partial<SessionUsageSource> | undefined): ModelUsage | null {
	if (!stats || typeof stats.tokens !== "object" || stats.tokens === null || typeof stats.cost !== "number")
		return null;
	return { tokens: tokens(stats.tokens), cost: num(stats.cost) };
}

/** run_started.run.traceVersion (1 when absent, or with no run_started). */
function traceVersionOf(state: RunState): number {
	return state.run?.traceVersion ?? 1;
}

/**
 * Whether the trace recorded the planner's usage: written as TRACE_VERSION 3 or later, or by a server that already
 * emitted planning events but did not yet write traceVersion (every planner call went through a recorded planning
 * there, so its events are complete). Without either, the planner may have run unrecorded.
 */
function recordsPlanning(state: RunState): boolean {
	return traceVersionOf(state) >= PLANNING_TRACE_VERSION || state.planning.length > 0;
}

function planningUsageOf(state: RunState): PlanningUsage | null {
	if (!recordsPlanning(state)) return null;
	const usage: PlanningUsage = { planning: zero(), repair: zero() };
	// the reducer keeps planning_ended's total for an ended planning, and the sum of its steps for one with no end
	for (const run of state.planning) {
		const source = run.kind === "repair" ? "repair" : "planning";
		usage[source] = addBlock(usage[source], run.usage, run.calls);
	}
	return usage;
}

/**
 * Planning and repair usage from the trace: per planning, planning_ended.usage, or the sum of its steps when it has
 * no end. null when the trace predates TRACE_VERSION 3 and has no planning events (not recorded).
 */
export function planningUsage(events: readonly TraceEvent[]): PlanningUsage | null {
	return planningUsageOf(reduceTrace(events));
}

/**
 * stats.json for a run: pi's SessionStats with every field unchanged (they stay the session's, so older readers
 * keep working), plus `planning` (plan and repair calls) and `combined` (session + planning + repair). A trace
 * that could not have recorded the planner (planningUsage is null) gets neither.
 */
export function runStats<S extends SessionUsageSource>(stats: S, events: readonly TraceEvent[]): RunStats<S> {
	const planner = planningUsage(events);
	if (!planner) return stats;
	const both = add(planner.planning, planner.repair);
	const session = sessionUsage(stats);
	return {
		...stats,
		planning: { calls: planner.planning.calls + planner.repair.calls, ...both, bySource: planner },
		...(session ? { combined: add(session, both) } : {}),
	};
}

// ---- the record -------------------------------------------------------------------------------

/** Seconds from milliseconds, to the millisecond. */
const seconds = (ms: number): number => Math.round(ms) / 1000;

/** The record CLI's compliance numbers (record.ts before A-run-records), formulas unchanged. */
function compliance(state: RunState, events: readonly TraceEvent[]): RunCompliance {
	const unassigned = state.actionsByAttempt[UNASSIGNED]?.length ?? 0;
	const beforePlan = (state.actionsByAttempt[UNASSIGNED] ?? []).filter(
		(id) => (state.actionSeq[id] ?? 0) < (state.firstPlanSeq ?? Number.POSITIVE_INFINITY),
	).length;
	const actions = state.actionOrder.length;
	const attempts = state.attemptOrder.length;
	return {
		modules: planModules(state).length,
		planVersions: state.plans.length,
		attempts,
		actions,
		assigned:
			state.firstPlanSeq === undefined
				? null
				: actions - beforePlan > 0
					? (actions - unassigned) / (actions - beforePlan)
					: 1,
		unassignedAfterPlan: unassigned - beforePlan,
		meanActionsPerAttempt: attempts ? (actions - unassigned) / attempts : 0,
		completedModules: completedModules(state),
		flags: computeFlags(state).map((f) => f.text),
		missingActions: state.audit?.missingActions.length ?? 0,
		unattributedChanges: state.audit?.unattributedChanges.length ?? 0,
		blockedCalls: state.actionOrder.filter((id) => state.actions[id]?.blocked).length,
		moduleToolErrors: events.filter((e) => e.type === "module_tool_error").length,
		plannings: state.planning.length,
		failedPlannings: state.planning.filter((p) => p.status === "failed").length,
		planningCalls: state.planning.reduce((sum, p) => sum + p.calls, 0),
	};
}

/** The benchmark summary's count (benchmark.ts before A-run-records), formula unchanged. */
function completedModules(state: RunState): number {
	const plan = state.plans.at(-1);
	return (
		plan?.moduleOrder.filter(
			(id) =>
				state.attemptOrder
					.map((key) => state.attempts[key])
					.filter(
						(attempt) => attempt?.moduleId === id && attempt.status !== "invalidated" && attempt.status !== "abandoned",
					)
					.at(-1)?.status === "completed",
		).length ?? 0
	);
}

/** Time held at a boundary: each boundary_paused until its boundary_resumed, or until the run ended. */
function heldMs(events: readonly TraceEvent[]): number {
	const since = new Map<string, number>();
	let held = 0;
	for (const event of events) {
		if (event.type === "boundary_paused") since.set(event.boundaryId, event.t);
		else if (event.type === "boundary_resumed") {
			const t = since.get(event.boundaryId);
			if (t !== undefined) held += event.t - t;
			since.delete(event.boundaryId);
		} else if (event.type === "run_ended") {
			for (const t of since.values()) held += event.t - t;
			since.clear();
		}
	}
	return held;
}

function interventionCounts(state: RunState): Record<InterventionKind, number> {
	const counts: Record<InterventionKind, number> = {
		pause: 0,
		resume: 0,
		edit_instructions: 0,
		edit_goal: 0,
		note: 0,
		correct: 0,
		revise: 0,
		stop: 0,
	};
	// a goal change recorded the older way (the edit_instructions with the fixed note, written after its repair) is
	// a goal change, as the reducer and the panel read it
	for (const intervention of state.interventions) {
		const kind = legacyGoalEdit(intervention) ? "edit_goal" : intervention.kind;
		if (Object.hasOwn(counts, kind)) counts[kind]++;
	}
	return counts;
}

/**
 * The run's record from its trace and pi's session stats (absent: session usage unknown). `extra` adds the
 * record CLI's grade and suite. Throws when the trace has no run_started.
 */
export function buildRunRecord(
	events: readonly TraceEvent[],
	stats: Partial<SessionUsageSource> | undefined,
	extra: { grade?: Grade | null; suite?: string } = {},
): RunRecord {
	const state = reduceTrace(events);
	const run = state.run;
	if (!run || state.startedAt === undefined) throw new Error("The trace has no run_started");
	const settings = run.settings;
	const session = sessionUsage(stats);
	const planner = planningUsageOf(state);
	const total = session && planner ? add(add(session, planner.planning), planner.repair) : null;
	const plannerCost = planner ? planner.planning.cost + planner.repair.cost : 0;
	return {
		recordVersion: 1,
		runId: run.runId,
		taskId: run.taskId,
		...(run.variant !== undefined && { variant: run.variant }),
		model: run.model,
		agent: settings?.agent ?? "model",
		arm: settings?.arm ?? "modules",
		protocol: run.protocol ?? null,
		...(settings?.thinking !== undefined && { thinking: settings.thinking }),
		...(settings && { pauseAfterPlan: settings.pauseAfterPlan }),
		traceVersion: traceVersionOf(state),
		status: state.status,
		...(state.error !== undefined && { error: state.error }),
		...(state.endReason !== undefined && { reason: state.endReason }),
		...(state.endDetail !== undefined && { detail: state.endDetail }),
		startedAt: state.startedAt,
		...(state.endedAt !== undefined && {
			endedAt: state.endedAt,
			wallSeconds: seconds(state.endedAt - state.startedAt),
		}),
		heldSeconds: seconds(heldMs(events)),
		planningSeconds: seconds(
			state.planning.reduce((sum, p) => sum + (p.endedAt === undefined ? 0 : p.endedAt - p.startedAt), 0),
		),
		compliance: compliance(state, events),
		usage: {
			session,
			planning: planner?.planning ?? null,
			repair: planner?.repair ?? null,
			total,
			planningShare: total && total.cost > 0 ? plannerCost / total.cost : null,
		},
		interventions: interventionCounts(state),
		...(extra.grade !== undefined && { grade: extra.grade }),
		...(extra.suite !== undefined && { suite: extra.suite }),
	};
}

// ---- files ------------------------------------------------------------------------------------

/** The record's file in a run folder. */
export const RECORD_FILE = "record.json";

/** A run folder's stats.json, or undefined when it is missing or unreadable. */
export function readStats(runDir: string): (Partial<SessionUsageSource> & Record<string, unknown>) | undefined {
	try {
		const stats: unknown = JSON.parse(readFileSync(join(runDir, "stats.json"), "utf8"));
		return typeof stats === "object" && stats !== null && !Array.isArray(stats)
			? (stats as Partial<SessionUsageSource> & Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

export function writeRecordFile(runDir: string, record: RunRecord): void {
	writeFileSync(join(runDir, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
}

const isCounts = (value: unknown): value is GradeCounts =>
	typeof value === "object" &&
	value !== null &&
	!Array.isArray(value) &&
	(["passed", "failed", "errors"] as const).every((key) => typeof (value as Record<string, unknown>)[key] === "number");

/**
 * `tasks/grade.py --json`'s output as a Grade (its count objects are kept whole, extra keys included), or null when
 * it is not one (the grader crashed, printed something else, or its shape changed).
 */
export function parseGrade(stdout: string): Grade | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const { ok, visible, hidden } = parsed as Record<string, unknown>;
	if (typeof ok !== "boolean") return null;
	if (visible !== undefined && !isCounts(visible)) return null;
	if (hidden !== undefined && hidden !== null && !isCounts(hidden)) return null;
	return {
		ok,
		...(visible !== undefined && { visible }),
		...(hidden !== undefined && { hidden }),
	};
}

/** A suite name for results/<suite>.jsonl: a file name, no folders, not hidden. */
export const isSuiteName = (name: string): boolean => /^[A-Za-z0-9][\w.-]{0,99}$/.test(name);

/** Appends the record as one line to `<resultsDir>/<suite>.jsonl` (the folder is created); returns the file. */
export function appendToSuite(resultsDir: string, suite: string, record: RunRecord): string {
	if (!isSuiteName(suite))
		throw new Error(`Invalid suite name ${JSON.stringify(suite)}: use letters, digits, '.', '_' and '-'`);
	mkdirSync(resultsDir, { recursive: true });
	const file = join(resultsDir, `${suite}.jsonl`);
	appendFileSync(file, `${JSON.stringify(record)}\n`);
	return file;
}

/** "$0.142": a cost in USD, to the tenth of a cent. */
export const usd = (cost: number): string => `$${cost.toFixed(3)}`;

/**
 * The record CLI's cost line: `session $0.142 + planning $0.031 (23 calls, 18%) = $0.173` (planning: the planner's
 * calls for the plan and for goal repairs).
 */
export function costLine(usage: RunUsage): string {
	const session = usage.session ? usd(usage.session.cost) : "$?";
	if (!usage.planning || !usage.repair) return `session ${session} + planning not recorded (older trace)`;
	const calls = usage.planning.calls + usage.repair.calls;
	const share = usage.planningShare === null ? "" : `, ${Math.round(usage.planningShare * 100)}%`;
	const planner = `planning ${usd(usage.planning.cost + usage.repair.cost)} (${calls} call${calls === 1 ? "" : "s"}${share})`;
	return `session ${session} + ${planner} = ${usage.total ? usd(usage.total.cost) : "$?"}`;
}
