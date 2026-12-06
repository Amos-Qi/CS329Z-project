/**
 * run-record.ts on synthetic traces (pure): planner usage summed from planning_ended (or its steps), null for traces
 * that could not have recorded it, stats.json's added blocks, the record's times and counts, and the compliance
 * numbers the record CLI printed before (same formulas).
 */

import {
	type Action,
	computeFlags,
	DEFAULT_KNOBS,
	GATE_TEXT,
	goalRepairRationale,
	legacyGoalEditNote,
	type ModelUsage,
	PROTOCOL_VERSION,
	planModules,
	type RunState,
	reduceTrace,
	TRACE_VERSION,
	type TraceEvent,
	type TraceEventBody,
	UNASSIGNED,
} from "@vcm/protocol";
import { describe, expect, it } from "vitest";
import {
	buildRunRecord,
	costLine,
	PLANNING_TRACE_VERSION,
	parseGrade,
	planningUsage,
	type RunUsage,
	runStats,
	sessionUsage,
} from "../src/run-record.ts";

/** Events at the given times (ms), numbered in order. */
function trace(...items: [number, TraceEventBody][]): TraceEvent[] {
	return items.map(([t, body], seq) => ({ ...body, seq, t }) as TraceEvent);
}

const usage = (input: number, output: number, cost: number): ModelUsage => ({
	tokens: { input, output, cacheRead: 0, cacheWrite: 0, total: input + output },
	cost,
});

const PROTOCOL = { version: PROTOCOL_VERSION, knobs: { ...DEFAULT_KNOBS }, sha: "a".repeat(40), dirty: false };

/** run_started as a server of this version writes it (traceVersion null: an older server, which wrote none of it). */
function started(traceVersion: number | null = TRACE_VERSION): TraceEventBody {
	return {
		type: "run_started",
		run: {
			runId: "r1",
			taskId: "toy",
			model: "faux/faux-1",
			workspace: "/w",
			...(traceVersion !== null && {
				traceVersion,
				protocol: PROTOCOL,
				settings: { agent: "scripted", arm: "modules", pauseAfterPlan: true },
			}),
		},
		prompt: "Do it.",
	};
}

const planningStarted = (planningId: string, kind: "plan" | "repair" = "plan"): TraceEventBody => ({
	type: "planning_started",
	planningId,
	kind,
	limits: { maxDepth: 8, maxNodes: 200 },
});

const step = (planningId: string, spent: ModelUsage | undefined, checked = 1): TraceEventBody => ({
	type: "planning_step",
	planningId,
	purpose: "plan-node",
	path: "root",
	outcome: "leaf",
	checked,
	pending: 0,
	...(spent && { usage: spent }),
	durationMs: 5,
});

const planningEnded = (
	planningId: string,
	status: "completed" | "failed" | "aborted",
	calls: number,
	spent: ModelUsage,
): TraceEventBody => ({
	type: "planning_ended",
	planningId,
	status,
	checked: calls,
	calls,
	usage: spent,
	durationMs: 9,
});

const SESSION = {
	sessionFile: "/runs/r1/session/s.jsonl",
	sessionId: "s",
	userMessages: 1,
	assistantMessages: 3,
	toolCalls: 2,
	toolResults: 2,
	totalMessages: 6,
	tokens: { input: 1000, output: 100, cacheRead: 50, cacheWrite: 10, total: 1160 },
	cost: 0.142,
};

describe("planningUsage", () => {
	it("sums planning_ended's totals per source, failed plannings included (calls without a step too)", () => {
		const events = trace(
			[1000, started()],
			[1001, planningStarted("p1")],
			[1002, step("p1", usage(10, 1, 0.01))],
			[1003, step("p1", usage(20, 2, 0.02), 2)],
			// a third call got no step (its answer was rejected): only the end's total has it
			[1004, planningEnded("p1", "failed", 3, usage(40, 4, 0.04))],
			[1005, planningStarted("p2")],
			[1006, step("p2", usage(5, 1, 0.005))],
			[1007, planningEnded("p2", "completed", 1, usage(5, 1, 0.005))],
			[1008, planningStarted("p3", "repair")],
			[1009, planningEnded("p3", "completed", 2, usage(7, 0, 0.007))],
		);
		const result = planningUsage(events);
		expect(result?.planning).toMatchObject({
			tokens: { input: 45, output: 5, cacheRead: 0, cacheWrite: 0, total: 50 },
			calls: 4,
		});
		expect(result?.planning.cost).toBeCloseTo(0.045, 10);
		expect(result?.repair).toMatchObject({ tokens: { input: 7, total: 7 }, calls: 2 });
		expect(result?.repair.cost).toBeCloseTo(0.007, 10);
	});

	it("sums the steps of a planning with no end (the run ended under it, or the process died)", () => {
		const steps: [number, TraceEventBody][] = [
			[1000, started()],
			[1001, planningStarted("p1")],
			[1002, step("p1", usage(10, 1, 0.01))],
			[1003, step("p1", undefined, 2)],
			[1004, step("p1", usage(20, 2, 0.02), 3)],
		];
		for (const events of [trace(...steps), trace(...steps, [1005, { type: "run_ended", status: "aborted" }])]) {
			const result = planningUsage(events);
			expect(result?.planning).toMatchObject({ tokens: { input: 30, output: 3, total: 33 }, calls: 3 });
			expect(result?.planning.cost).toBeCloseTo(0.03, 10);
			expect(result?.repair).toEqual({ ...usage(0, 0, 0), calls: 0 });
		}
	});

	it("is zero for a trace of this version without planning (no planning calls were made)", () => {
		expect(planningUsage(trace([1000, started()]))).toEqual({
			planning: { ...usage(0, 0, 0), calls: 0 },
			repair: { ...usage(0, 0, 0), calls: 0 },
		});
	});

	it("is null (unknown, not zero) for a trace older than TRACE_VERSION 3", () => {
		expect(PLANNING_TRACE_VERSION).toBe(3);
		expect(planningUsage(trace([1000, started(null)]))).toBeNull();
		expect(planningUsage(trace([1000, started(2)]))).toBeNull();
		expect(planningUsage([])).toBeNull();
	});

	it("counts a trace with planning events but no traceVersion (servers that recorded the planner before it)", () => {
		const events = trace(
			[1000, started(null)],
			[1001, planningStarted("p1")],
			[1002, planningEnded("p1", "completed", 2, usage(30, 3, 0.03))],
		);
		expect(planningUsage(events)?.planning).toMatchObject({ calls: 2, tokens: { total: 33 } });
		const record = buildRunRecord(events, SESSION);
		// the trace version stays what the trace says
		expect(record.traceVersion).toBe(1);
		expect(record.usage.planning).toMatchObject({ calls: 2, cost: 0.03 });
		expect(record.usage.total?.cost).toBeCloseTo(0.172, 10);
		expect(runStats(SESSION, events).planning).toMatchObject({ calls: 2 });
	});
});

describe("runStats (stats.json)", () => {
	it("keeps every session field and adds the planner's usage and the combined total", () => {
		const events = trace(
			[1000, started()],
			[1001, planningStarted("p1")],
			[1002, planningEnded("p1", "completed", 3, usage(300, 60, 0.003))],
			[1003, planningStarted("p2", "repair")],
			[1004, planningEnded("p2", "completed", 1, usage(10, 0, 0.001))],
		);
		const stats = runStats(SESSION, events);
		const { planning, combined, ...session } = stats;
		expect(session).toEqual(SESSION);
		expect(planning).toMatchObject({
			calls: 4,
			tokens: { input: 310, output: 60, total: 370 },
			bySource: { planning: { calls: 3, tokens: { total: 360 } }, repair: { calls: 1, tokens: { total: 10 } } },
		});
		expect(planning?.cost).toBeCloseTo(0.004, 10);
		expect(combined?.tokens).toEqual({ input: 1310, output: 160, cacheRead: 50, cacheWrite: 10, total: 1530 });
		expect(combined?.cost).toBeCloseTo(0.146, 10);
	});

	it("leaves an older trace's stats as pi wrote them", () => {
		expect(runStats(SESSION, trace([1000, started(null)]))).toEqual(SESSION);
	});
});

describe("buildRunRecord", () => {
	it("records what the run ran under, its end, its usage and its interventions", () => {
		const events = trace(
			[1000, started()],
			[1100, planningStarted("p1")],
			[1400, planningEnded("p1", "completed", 2, usage(100, 20, 0.002))],
			[1500, { type: "intervention", intervention: { interventionId: "i1", kind: "pause", at: 1500 } }],
			[1600, { type: "intervention", intervention: { interventionId: "i2", kind: "note", note: "hi", at: 1600 } }],
			[1700, { type: "intervention", intervention: { interventionId: "i3", kind: "stop", at: 1700 } }],
			[1800, { type: "run_ended", status: "aborted", reason: "stopped" }],
		);
		const record = buildRunRecord(events, SESSION);
		expect(record).toMatchObject({
			recordVersion: 1,
			runId: "r1",
			taskId: "toy",
			model: "faux/faux-1",
			agent: "scripted",
			arm: "modules",
			protocol: PROTOCOL,
			pauseAfterPlan: true,
			traceVersion: TRACE_VERSION,
			status: "aborted",
			reason: "stopped",
			startedAt: 1000,
			endedAt: 1800,
			wallSeconds: 0.8,
			planningSeconds: 0.3,
			interventions: {
				pause: 1,
				resume: 0,
				edit_instructions: 0,
				edit_goal: 0,
				note: 1,
				correct: 0,
				revise: 0,
				stop: 1,
			},
		});
		expect(record).not.toHaveProperty("variant");
		expect(record).not.toHaveProperty("thinking");
		expect(record).not.toHaveProperty("grade");
		expect(record).not.toHaveProperty("suite");
		expect(record.usage.session).toEqual({ tokens: SESSION.tokens, cost: SESSION.cost });
		expect(record.usage.planning).toMatchObject({ calls: 2, tokens: { total: 120 } });
		expect(record.usage.repair).toMatchObject({ calls: 0, cost: 0 });
		expect(record.usage.total?.tokens.total).toBe(1280);
		expect(record.usage.total?.cost).toBeCloseTo(0.144, 10);
		expect(record.usage.planningShare).toBeCloseTo(0.002 / 0.144, 10);
		expect(record.compliance).toMatchObject({ plannings: 1, failedPlannings: 0, planningCalls: 2 });
	});

	it("counts a goal change as edit_goal, also one recorded the older way (edit_instructions with the fixed note)", () => {
		const events = trace(
			[1000, started()],
			[
				1100,
				{
					type: "plan_version",
					plan: { version: 1, moduleOrder: ["M1", "M2"], author: "agent", createdAt: 1100 },
					modules: [],
				},
			],
			[
				1200,
				{
					type: "plan_version",
					plan: {
						version: 2,
						moduleOrder: ["M1", "M2"],
						author: "user",
						rationale: goalRepairRationale("M2"),
						createdAt: 1200,
					},
					modules: [],
				},
			],
			[
				1300,
				{
					type: "intervention",
					intervention: {
						interventionId: "i1",
						kind: "edit_instructions",
						moduleId: "M2",
						note: legacyGoalEditNote("M2"),
						at: 1300,
					},
				},
			],
			[
				1400,
				{
					type: "intervention",
					intervention: { interventionId: "i2", kind: "edit_instructions", moduleId: "M1", note: "Shorter", at: 1400 },
				},
			],
			[1800, { type: "run_ended", status: "completed", reason: "done" }],
		);
		expect(buildRunRecord(events, SESSION).interventions).toMatchObject({ edit_instructions: 1, edit_goal: 1 });
	});

	it("reads an older trace: defaults for the settings, no protocol, unknown planner usage and total", () => {
		const events = trace(
			[1000, started(null)],
			[3000, { type: "run_ended", status: "error", error: "The agent stopped before completing the plan." }],
		);
		const record = buildRunRecord(events, SESSION);
		expect(record).toMatchObject({
			agent: "model",
			arm: "modules",
			protocol: null,
			traceVersion: 1,
			status: "error",
			reason: "incomplete_plan",
		});
		expect(record).not.toHaveProperty("pauseAfterPlan");
		expect(record.usage).toEqual({
			session: { tokens: SESSION.tokens, cost: SESSION.cost },
			planning: null,
			repair: null,
			total: null,
			planningShare: null,
		});
	});

	it("has no session usage (nor total) without stats, and no share when nothing cost anything", () => {
		const events = trace(
			[1000, started()],
			[1001, planningStarted("p1")],
			[1002, planningEnded("p1", "completed", 4, usage(0, 0, 0))],
		);
		expect(buildRunRecord(events, undefined).usage).toMatchObject({ session: null, total: null, planningShare: null });
		expect(buildRunRecord(events, { tokens: SESSION.tokens, cost: 0 }).usage).toMatchObject({
			planning: { calls: 4, cost: 0 },
			total: { cost: 0 },
			planningShare: null,
		});
		// a stats.json without usage fields
		expect(sessionUsage({} as never)).toBeNull();
	});

	it("measures wall, held and planning time (a hold the run ended under counts until run_ended)", () => {
		const events = trace(
			[1000, started()],
			[1500, planningStarted("p1")],
			[1800, planningEnded("p1", "completed", 1, usage(1, 1, 0))],
			[2000, { type: "boundary_paused", boundaryId: "b1", boundary: "after_plan" }],
			[5000, { type: "boundary_resumed", boundaryId: "b1", decision: "continue" }],
			[6000, { type: "boundary_paused", boundaryId: "b2", boundary: "before_start", moduleId: "M1" }],
			[10_000, { type: "run_ended", status: "aborted", reason: "stopped" }],
			// a redo after the end: the record is rewritten at its end, and the wall clock runs to it
			[11_000, planningStarted("p2", "repair")],
			[11_250, planningEnded("p2", "completed", 1, usage(1, 1, 0))],
			[12_500, { type: "run_ended", status: "completed", reason: "done" }],
		);
		const record = buildRunRecord(events, SESSION);
		expect(record).toMatchObject({
			endedAt: 12_500,
			wallSeconds: 11.5,
			heldSeconds: 7,
			planningSeconds: 0.55,
			status: "completed",
		});
	});

	it("leaves out the end of a run that has not ended, and adds the grade (null kept) and the suite", () => {
		const events = trace([1000, started()]);
		const record = buildRunRecord(events, SESSION, { grade: null, suite: "bakeoff" });
		expect(record).not.toHaveProperty("endedAt");
		expect(record).not.toHaveProperty("wallSeconds");
		expect(record).toMatchObject({ status: "running", grade: null, suite: "bakeoff", heldSeconds: 0 });
		const grade = { ok: true, visible: { passed: 3, failed: 0, errors: 0 }, hidden: null };
		expect(buildRunRecord(events, SESSION, { grade }).grade).toEqual(grade);
	});

	it("throws for a trace without run_started", () => {
		expect(() => buildRunRecord([], SESSION)).toThrow("run_started");
	});
});

// ---- compliance: the record CLI's numbers, same formulas ------------------------------------------

/** record.ts's compliance numbers before A-run-records (copied verbatim), for comparison. */
function oldRecordNumbers(state: RunState) {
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
		flags: computeFlags(state).map((f) => f.text),
		missingActions: state.audit?.missingActions.length ?? 0,
		unattributedChanges: state.audit?.unattributedChanges.length ?? 0,
	};
}

/** benchmark.ts's completedModules before A-run-records (the store's current plan is the trace's last plan). */
function oldCompletedModules(state: RunState): number {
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

const version = (moduleId: string, title: string) => ({
	moduleId,
	version: 1,
	title,
	purpose: title,
	instructions: title,
	skills: [],
	inputs: [],
	outputs: [],
	validation: [],
	dependsOn: [],
	author: "agent" as const,
	createdAt: 0,
});

const action = (
	actionId: string,
	attemptId: string | null,
	tool: string,
	args: Record<string, unknown>,
	extra: Pick<Action, "blocked" | "source"> = {},
): TraceEventBody => ({
	type: "action_started",
	action: { actionId, attemptId, tool, args, startedAt: 0, ...extra },
});

const ended = (actionId: string, extra: { isError?: boolean; resultPreview?: string; path?: string } = {}) => ({
	type: "action_ended" as const,
	actionId,
	isError: extra.isError ?? false,
	...(extra.resultPreview !== undefined && { resultPreview: extra.resultPreview }),
	...(extra.path && { fileChanges: [{ path: extra.path, kind: "write" as const }] }),
});

/** A run: orientation before the plan, a refused call, work outside and inside modules, a redo, an open module. */
function fixture(): TraceEvent[] {
	const bodies: TraceEventBody[] = [
		started(),
		action("a1", null, "read", { path: "README.md" }),
		ended("a1"),
		action("a2", null, "bash", { command: "ls" }),
		ended("a2"),
		action("a3", null, "read", { path: "x.py" }, { blocked: "plan_required" }),
		ended("a3", { isError: true, resultPreview: `${GATE_TEXT.plan_required} more than 2 tool calls` }),
		{
			type: "plan_version",
			plan: { version: 1, moduleOrder: ["M1", "M2", "M3"], author: "agent", createdAt: 0 },
			modules: [version("M1", "One"), version("M2", "Two"), version("M3", "Three")],
		},
		// an older server's record of a refused call: a host action that failed with the gate's text
		action("a4", null, "read", { path: "README.md" }, { source: "host" }),
		ended("a4", { isError: true, resultPreview: `${GATE_TEXT.no_module} Call start_module first.` }),
		action("a5", null, "write", { path: "stray.txt" }),
		ended("a5", { path: "stray.txt" }),
		{
			type: "attempt_started",
			attempt: { attemptId: "M1.1", moduleId: "M1", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
		},
		action("a6", "M1.1", "write", { path: "a.txt" }),
		ended("a6", { path: "a.txt" }),
		{ type: "attempt_ended", attemptId: "M1.1", status: "completed", summary: "ok" },
		{
			type: "attempt_started",
			attempt: { attemptId: "M2.1", moduleId: "M2", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
		},
		action("a7", "M2.1", "write", { path: "b.txt" }),
		ended("a7", { path: "b.txt" }),
		{ type: "attempt_ended", attemptId: "M2.1", status: "completed", summary: "ok" },
		{ type: "attempts_invalidated", attemptIds: ["M2.1"], reason: "The overseer revised M2", cause: "redo" },
		{
			type: "attempt_started",
			attempt: { attemptId: "M2.2", moduleId: "M2", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
		},
		action("a8", "M2.2", "write", { path: "b.txt" }),
		ended("a8", { path: "b.txt" }),
		{ type: "attempt_ended", attemptId: "M2.2", status: "failed", summary: "no" },
		{
			type: "attempt_started",
			attempt: { attemptId: "M3.1", moduleId: "M3", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
		},
		{ type: "attempt_ended", attemptId: "M3.1", status: "abandoned", cause: "stop" },
		{
			type: "module_tool_error",
			tool: "finish_module",
			toolCallId: "t9",
			moduleId: "M3",
			code: "wrong_module",
			message: "M3 is not active",
		},
		{
			type: "audit",
			report: {
				missingActions: ["raw1"],
				unattributedChanges: [{ attemptId: null, path: "stray.txt" }],
				assignedActions: 3,
				unassignedActions: 3,
				blockedActions: 2,
			},
		},
		{ type: "run_ended", status: "aborted", reason: "stopped" },
	];
	return bodies.map((body, seq) => ({ ...body, seq, t: 1000 + seq }) as TraceEvent);
}

describe("compliance", () => {
	it("gives the record CLI's numbers (same formulas) and the benchmark's completed modules", () => {
		const events = fixture();
		const state = reduceTrace(events);
		const { compliance } = buildRunRecord(events, SESSION);
		const { completedModules, blockedCalls, moduleToolErrors, plannings, failedPlannings, planningCalls, ...moved } =
			compliance;
		expect(moved).toEqual(oldRecordNumbers(state));
		expect(completedModules).toBe(oldCompletedModules(state));
		// the fixture exercises each part: orientation, refusals, outside work, a redo, a failed and a stopped module
		expect(moved).toMatchObject({ modules: 3, planVersions: 1, attempts: 4, actions: 8, unassignedAfterPlan: 2 });
		// 3 of the 5 actions after the plan were inside a module (the refused ones count, as before)
		expect(moved.assigned).toBeCloseTo(3 / 5, 10);
		expect(completedModules).toBe(1);
		// both shapes of a refused call: action.blocked, and an older server's host action with the gate's text
		expect(blockedCalls).toBe(2);
		expect(moduleToolErrors).toBe(1);
		expect({ plannings, failedPlannings, planningCalls }).toEqual({
			plannings: 0,
			failedPlannings: 0,
			planningCalls: 0,
		});
	});

	it("says n/a (null) for a run that never planned", () => {
		const events = trace([1000, started()], [1001, action("a1", null, "read", { path: "x" })], [1002, ended("a1")]);
		expect(buildRunRecord(events, SESSION).compliance).toMatchObject({ assigned: null, completedModules: 0 });
	});
});

describe("parseGrade (tasks/grade.py --json)", () => {
	const counts = { exit_code: 0, passed: 3, failed: 0, errors: 0, skipped: 0, failures: [] };

	it("keeps ok and the count objects whole (extra keys included); hidden null for a task without hidden tests", () => {
		const out = JSON.stringify({ task: "toy", workspace: "/w", ok: true, visible: counts, hidden: null });
		expect(parseGrade(out)).toEqual({ ok: true, visible: counts, hidden: null });
		expect(parseGrade(JSON.stringify({ ok: false, visible: counts, hidden: counts }))).toEqual({
			ok: false,
			visible: counts,
			hidden: counts,
		});
	});

	it("is null for output that is not a grade", () => {
		for (const bad of [
			"",
			"Traceback (most recent call last):",
			"null",
			"[]",
			"3",
			JSON.stringify({ visible: counts }),
			JSON.stringify({ ok: "yes", visible: counts }),
			JSON.stringify({ ok: true, visible: { passed: "3" } }),
			JSON.stringify({ ok: true, visible: counts, hidden: [] }),
		])
			expect(parseGrade(bad)).toBeNull();
	});
});

describe("costLine", () => {
	const block = (cost: number, calls: number) => ({ ...usage(0, 0, cost), calls });
	it("prints session + planning = total, with the planner's calls and share", () => {
		const line: RunUsage = {
			session: usage(0, 0, 0.142),
			planning: block(0.031, 23),
			repair: block(0, 0),
			total: usage(0, 0, 0.173),
			planningShare: 0.031 / 0.173,
		};
		expect(costLine(line)).toBe("session $0.142 + planning $0.031 (23 calls, 18%) = $0.173");
		const free: RunUsage = { ...line, session: usage(0, 0, 0), planning: block(0, 4), total: usage(0, 0, 0) };
		expect(costLine({ ...free, planningShare: null })).toBe("session $0.000 + planning $0.000 (4 calls) = $0.000");
		// repair calls are planner calls too
		expect(costLine({ ...line, repair: block(0.01, 1), planningShare: 0.041 / 0.183, total: usage(0, 0, 0.183) })).toBe(
			"session $0.142 + planning $0.041 (24 calls, 22%) = $0.183",
		);
	});

	it("says when the trace could not record the planner's usage, and when there are no stats", () => {
		const old: RunUsage = { session: usage(0, 0, 0.5), planning: null, repair: null, total: null, planningShare: null };
		expect(costLine(old)).toBe("session $0.500 + planning not recorded (older trace)");
		expect(costLine({ ...old, session: null, planning: block(0, 1), repair: block(0, 0) })).toBe(
			"session $? + planning $0.000 (1 call) = $?",
		);
	});
});
