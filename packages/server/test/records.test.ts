/**
 * What a Run records about itself (faux model, no network): run_started's trace version, protocol and settings, the
 * knobs the manager passes, planner usage in stats.json and record.json, the audit's blocked-call count, and the
 * record files (record.json at every end, results/<suite>.jsonl).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import {
	DEFAULT_KNOBS,
	PROTOCOL_VERSION,
	reduceTrace,
	resolveKnobs,
	TRACE_VERSION,
	type TraceEvent,
} from "@vcm/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codeVersion, config } from "../src/config.ts";
import { DEMO_TASK, demoSessionFactory } from "../src/demo-agent.ts";
import { RunManager } from "../src/manager.ts";
import { Run, type RunOptions } from "../src/run.ts";
import { appendToSuite, buildRunRecord, isSuiteName, type RunRecord } from "../src/run-record.ts";
import { loadTask } from "../src/tasks.ts";
import { call, type FauxPlanning, fauxFactory, makeTask, PLAN, waitFor } from "./helpers.ts";

/**
 * A completed finish_module with one result and its evidence (protocol 2.2 rejects a completed finish without
 * evidence). A single-criterion module matches the result by position, so it needs no criterion text.
 */
function done(id: string, summary: string, evidence = "checked by the fixture") {
	return call("finish_module", {
		id,
		status: "completed",
		summary,
		validation: [{ criterion: `${id} is done`, met: true, evidence }],
	});
}

type Of<K extends TraceEvent["type"]> = Extract<TraceEvent, { type: K }>;
const ofType = <K extends TraceEvent["type"]>(events: TraceEvent[], type: K): Of<K>[] =>
	events.filter((e): e is Of<K> => e.type === type);

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** Three drafted modules: the planner assesses each (the root comes from the draft), three model calls. */
const PLAN3 = {
	rationale: "Three steps.",
	modules: [
		{ title: "One", purpose: "Write a.txt", instructions: "Write a.txt" },
		{ title: "Two", purpose: "Write b.txt", instructions: "Write b.txt" },
		{ title: "Three", purpose: "Write c.txt", instructions: "Write c.txt" },
	],
};

/** A planner answer's usage: 120 tokens and $0.001 per call. */
const PLAN_USAGE = {
	input: 100,
	output: 20,
	totalTokens: 120,
	cost: { input: 0.0008, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.001 },
};

describe("run records", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (cleanups.length) cleanups.pop()?.();
	});

	/** A run on the toy task with these scripted answers, run until it has ended and settled. */
	async function finishedRun(
		runId: string,
		steps: Parameters<typeof fauxFactory>[0],
		options: Partial<RunOptions> = {},
		planning: FauxPlanning = {},
	) {
		const root = makeTask(cleanups);
		const runDir = join(root, "runs", runId);
		const run = await Run.create({
			runId,
			runDir,
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(steps, cleanups, planning),
			...options,
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		return { run, runDir, root };
	}

	it("run_started records the trace version, the protocol version, the effective knobs and the settings", async () => {
		const { run } = await finishedRun("started-fields", [fauxAssistantMessage(fauxText("Done."))], {
			knobs: { prePlanCalls: 3 },
			settings: { agent: "model", thinking: "low" },
			pauseAfterPlan: true,
		});
		const started = run.trace.events[0];
		expect(started?.type).toBe("run_started");
		if (started?.type !== "run_started") return;
		expect(started.run.traceVersion).toBe(TRACE_VERSION);
		expect(started.run.protocol?.version).toBe(PROTOCOL_VERSION);
		// merged over the production defaults (gate "all"), not the extension library's (gate "off")
		expect(started.run.protocol?.knobs).toEqual({ ...DEFAULT_KNOBS, prePlanCalls: 3 });
		expect(started.run.protocol).toMatchObject(codeVersion());
		expect(started.run.settings).toEqual({ agent: "model", arm: "modules", thinking: "low", pauseAfterPlan: true });
	});

	it("defaults to the production knobs and a model agent, and refuses an invalid knob", async () => {
		const { run } = await finishedRun("started-defaults", [fauxAssistantMessage(fauxText("Done."))]);
		const started = ofType(run.trace.events, "run_started")[0];
		expect(started?.run.protocol?.knobs).toEqual(DEFAULT_KNOBS);
		expect(started?.run.settings).toEqual({ agent: "model", arm: "modules", pauseAfterPlan: false });

		const root = makeTask(cleanups);
		await expect(
			Run.create({
				runId: "bad-knob",
				runDir: join(root, "runs", "bad-knob"),
				task: loadTask(join(root, "tasks", "toy")),
				createSession: fauxFactory([], cleanups),
				knobs: { maxNodes: 0 },
			}),
		).rejects.toThrow("maxNodes");
		// refused before anything was made: no run folder for the run list to find
		expect(existsSync(join(root, "runs", "bad-knob"))).toBe(false);
	});

	it("counts planning usage in stats.json and record.json", async () => {
		const { run, runDir } = await finishedRun(
			"planning-usage",
			[call("plan_modules", PLAN3), fauxAssistantMessage(fauxText("Planned only."))],
			{},
			{ planUsage: PLAN_USAGE },
		);
		const stats = readJson(join(runDir, "stats.json"));
		// pi's session fields keep their meaning: the session only
		expect(stats.sessionId).toEqual(expect.any(String));
		expect(stats.planning).toMatchObject({
			calls: 3,
			tokens: { input: 300, output: 60, total: 360 },
			bySource: { planning: { calls: 3 }, repair: { calls: 0, cost: 0 } },
		});
		expect(stats.planning.cost).toBeCloseTo(0.003, 10);
		expect(stats.combined.tokens.total).toBe(stats.tokens.total + 360);
		expect(stats.combined.cost).toBeCloseTo(stats.cost + 0.003, 10);

		const record: RunRecord = readJson(join(runDir, "record.json"));
		expect(record).toMatchObject({
			recordVersion: 1,
			runId: "planning-usage",
			taskId: "toy",
			model: "faux/faux-1",
			agent: "model",
			arm: "modules",
			traceVersion: TRACE_VERSION,
			status: "error",
			reason: "incomplete_plan",
			protocol: { version: PROTOCOL_VERSION, knobs: DEFAULT_KNOBS },
			compliance: { modules: 3, plannings: 1, failedPlannings: 0, planningCalls: 3 },
		});
		expect(record.usage.session).toEqual({ tokens: stats.tokens, cost: stats.cost });
		expect(record.usage.planning).toMatchObject({ calls: 3, tokens: { total: 360 } });
		expect(record.usage.total?.cost).toBeCloseTo(stats.cost + 0.003, 10);
		expect(record.usage.planningShare).toBeCloseTo(0.003 / (stats.cost + 0.003), 10);
		// the same record the builder makes from the trace and the session stats
		expect(record).toEqual(buildRunRecord(run.trace.events, stats));
	});

	it("the audit counts calls the gate refused apart, in neither the assigned nor the unassigned number", async () => {
		const { run, runDir } = await finishedRun("blocked-audit", [
			call("read", { path: "README.md" }),
			call("bash", { command: "ls" }),
			// the third direct call before a plan is refused
			call("read", { path: "README.md" }),
			call("plan_modules", PLAN),
			// after the plan, with no module active
			call("read", { path: "README.md" }),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			done("M1", "Draft written"),
			call("start_module", { id: "M2" }),
			call("write", { path: "b.txt", content: "done" }),
			done("M2", "Finished"),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const state = reduceTrace(run.trace.events);
		expect(state.status).toBe("completed");
		expect(state.actionOrder.map((id) => state.actions[id]?.blocked)).toEqual([
			undefined,
			undefined,
			"plan_required",
			"no_module",
			undefined,
			undefined,
		]);
		expect(state.audit).toMatchObject({ assignedActions: 2, unassignedActions: 2, blockedActions: 2 });
		const record: RunRecord = readJson(join(runDir, "record.json"));
		expect(record.compliance).toMatchObject({ actions: 6, blockedCalls: 2, completedModules: 2 });
	});

	it("rewrites record.json when a redo after the end ends again", async () => {
		const { run, runDir } = await finishedRun("redo-record", [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			done("M1", "Draft written"),
			call("start_module", { id: "M2" }),
			call("write", { path: "b.txt", content: "done" }),
			done("M2", "Finished"),
			fauxAssistantMessage(fauxText("Done.")),
			// the redo of M2
			call("start_module", { id: "M2" }),
			call("write", { path: "b.txt", content: "again" }),
			done("M2", "Finished again"),
			fauxAssistantMessage(fauxText("Done again.")),
		]);
		const first: RunRecord = readJson(join(runDir, "record.json"));
		expect(first).toMatchObject({ status: "completed", compliance: { attempts: 2 }, interventions: { revise: 0 } });
		const ends = ofType(run.trace.events, "run_ended").length;
		await run.revise("M2.1", [], "Once more");
		await waitFor(run.trace.events, run, () => ofType(run.trace.events, "run_ended").length > ends);
		await run.settled();
		const second: RunRecord = readJson(join(runDir, "record.json"));
		expect(second).toMatchObject({
			status: "completed",
			compliance: { attempts: 3, completedModules: 2 },
			interventions: { revise: 1 },
		});
		expect(second.endedAt).toBeGreaterThan(first.endedAt ?? 0);
	});

	it("shutdown's fallback, which ends the run itself, writes record.json too", async () => {
		const root = makeTask(cleanups);
		const runDir = join(root, "runs", "idle-live");
		const run = await Run.create({
			runId: "idle-live",
			runDir,
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory([fauxAssistantMessage(fauxText("never"))], cleanups),
		});
		// a trace that started but has no prompt behind it (an older server's run_started)
		run.trace.append({
			type: "run_started",
			run: { runId: run.runId, taskId: "toy", model: run.model, workspace: run.workspace },
			prompt: run.prompt,
		});
		expect(await run.shutdown("The server shut down (SIGTERM)", 1000)).toBe("ended");
		const record: RunRecord = readJson(join(runDir, "record.json"));
		expect(record).toMatchObject({
			status: "aborted",
			reason: "shutdown",
			detail: "The server shut down (SIGTERM)",
			traceVersion: 1,
			usage: { planning: null, total: null },
		});
	});

	it("a record that cannot be written does not keep run_ended out of the trace", async () => {
		const root = makeTask(cleanups);
		const runDir = join(root, "runs", "no-record");
		// a folder where record.json would go
		mkdirSync(join(runDir, "record.json"), { recursive: true });
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const run = await Run.create({
			runId: "no-record",
			runDir,
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory([fauxAssistantMessage(fauxText("Done."))], cleanups),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		expect(run.trace.events.at(-1)).toMatchObject({ type: "run_ended", status: "completed" });
		expect(error).toHaveBeenCalledWith(expect.stringContaining("record.json"), expect.anything());
		expect(existsSync(join(runDir, "stats.json"))).toBe(true);
	});
});

describe("the manager's runs", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("run with config.knobs (VCM_GATE=edits lets a read through) and record the agent and thinking level", async () => {
		const root = makeTask(cleanups);
		const manager = new RunManager(
			{ ...config, runsDir: join(root, "runs"), tasksDir: join(root, "tasks"), knobs: resolveKnobs({ gate: "edits" }) },
			{
				model: fauxFactory(
					[
						call("plan_modules", PLAN),
						// no module active: gate "edits" refuses only edit and write
						call("read", { path: "README.md" }),
						fauxAssistantMessage(fauxText("Stopping here.")),
					],
					cleanups,
				),
			},
		);
		const run = await manager.startRun({ taskId: "toy", agent: "model", pauseAfterPlan: false });
		cleanups.push(() => run.dispose());
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const started = ofType(run.trace.events, "run_started")[0];
		expect(started?.run.protocol?.knobs).toEqual({ ...DEFAULT_KNOBS, gate: "edits" });
		expect(started?.run.settings).toEqual({
			agent: "model",
			arm: "modules",
			thinking: config.thinkingLevel,
			pauseAfterPlan: false,
		});
		const state = reduceTrace(run.trace.events);
		const read = state.actions[state.actionOrder[0] ?? ""];
		expect(read).toMatchObject({ tool: "read", isError: false });
		expect(read?.blocked).toBeUndefined();
		expect(state.audit).toMatchObject({ unassignedActions: 1, blockedActions: 0 });
	});

	const repo = join(import.meta.dirname, "../../..");
	const python = join(repo, "tasks", ".venv", "bin");
	const hasPython = existsSync(join(python, "pytest"));

	it.skipIf(!hasPython)(
		"the scripted demo (as demo:record runs it): record.json, four zero-cost planner calls, agent scripted",
		async () => {
			if (!process.env.PATH?.startsWith(python)) process.env.PATH = `${python}:${process.env.PATH}`;
			const runsDir = mkdtempSync(join(tmpdir(), "vcm-records-demo-"));
			cleanups.push(() => rmSync(runsDir, { recursive: true, force: true }));
			const manager = new RunManager(
				{ ...config, runsDir, tasksDir: join(repo, "tasks") },
				{ scripted: demoSessionFactory(1_000_000) },
			);
			const run = await manager.startRun({ taskId: DEMO_TASK, agent: "scripted", pauseAfterPlan: false });
			cleanups.push(() => run.dispose());
			await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
			await run.settled();
			const runDir = join(runsDir, run.runId);
			const stats = readJson(join(runDir, "stats.json"));
			expect(stats.planning).toMatchObject({ calls: 4, cost: 0 });
			const record: RunRecord = readJson(join(runDir, "record.json"));
			expect(record).toMatchObject({
				agent: "scripted",
				status: "completed",
				reason: "done",
				usage: { planning: { calls: 4, cost: 0 }, repair: { calls: 0 }, planningShare: null },
			});
			expect(record).not.toHaveProperty("thinking");
			const started = ofType(run.trace.events, "run_started")[0];
			expect(started?.run.settings).toEqual({ agent: "scripted", arm: "modules", pauseAfterPlan: false });
			expect(started?.run.protocol?.knobs).toEqual(config.knobs);
		},
	);
});

describe("results/<suite>.jsonl", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("appends one JSON line per record, creating the folder", () => {
		const root = mkdtempSync(join(tmpdir(), "vcm-suite-"));
		dirs.push(root);
		const record = { recordVersion: 1, runId: "r1" } as RunRecord;
		const file = appendToSuite(join(root, "results"), "bakeoff-12.5", record);
		expect(file).toBe(join(root, "results", "bakeoff-12.5.jsonl"));
		appendToSuite(join(root, "results"), "bakeoff-12.5", { ...record, runId: "r2" });
		expect(
			readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).runId),
		).toEqual(["r1", "r2"]);
	});

	it("takes only a file name: no folders, nothing hidden", () => {
		for (const bad of ["", "../x", "a/b", ".hidden", "a b", "x".repeat(101)]) {
			expect(isSuiteName(bad)).toBe(false);
			expect(() => appendToSuite("/nonexistent", bad, {} as RunRecord)).toThrow("Invalid suite name");
		}
		for (const good of ["bakeoff", "m1.sonnet_v2", "2026-12-05"]) expect(isSuiteName(good)).toBe(true);
	});
});
