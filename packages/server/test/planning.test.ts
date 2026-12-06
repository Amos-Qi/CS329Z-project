/** Planning progress in a Run's trace: planning_started / planning_step / planning_ended (PR17-8 Track A). */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import type { PlanScript } from "@vcm/extension/testing";
import { reduceTrace, type TraceEvent } from "@vcm/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_TASK, demoSessionFactory } from "../src/demo-agent.ts";
import { Run } from "../src/run.ts";
import { loadTask } from "../src/tasks.ts";
import { call, fauxFactory, makeTask, PLAN, waitFor } from "./helpers.ts";

type Of<K extends TraceEvent["type"]> = Extract<TraceEvent, { type: K }>;
const ofType = <K extends TraceEvent["type"]>(events: TraceEvent[], type: K) =>
	events.filter((e): e is Of<K> => e.type === type);
const indexOf = (events: TraceEvent[], predicate: (e: TraceEvent) => boolean) => events.findIndex(predicate);
const spec = (goal: string) => ({ goal, description: goal, input: [], output: [goal] });
const M1_EDIT = { planVersion: 1, nodeId: "M1", goal: "New draft", description: "New contract", input: [], output: [] };

/** A scripted planner answer that waits until its call is aborted; `entered` resolves once it is waiting. */
function held(): { answer: PlanScript<never>; entered: Promise<void> } {
	let enter!: () => void;
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const answer: PlanScript<never> = (_prompt, signal) =>
		new Promise((_resolve, reject) => {
			enter();
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	return { answer, entered };
}

/** Every planning_started has exactly one planning_ended. */
function expectBalanced(events: TraceEvent[]): void {
	const started = ofType(events, "planning_started").map((e) => e.planningId);
	const ended = ofType(events, "planning_ended").map((e) => e.planningId);
	expect(ended).toEqual(started);
}

describe("planning events in a run", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	/** A run held after its plan (PLAN: two drafted modules). raw: the run's raw.jsonl. */
	async function heldAfterPlan(
		runId: string,
		planning: Parameters<typeof fauxFactory>[2] = {},
	): Promise<{ run: Run; raw: string }> {
		const root = makeTask(cleanups);
		const runDir = join(root, "runs", runId);
		const run = await Run.create({
			runId,
			runDir,
			task: loadTask(join(root, "tasks", "toy")),
			pauseAfterPlan: true,
			createSession: fauxFactory(
				[call("plan_modules", PLAN), call("start_module", { id: "M1" }), fauxAssistantMessage(fauxText("..."))],
				cleanups,
				planning,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "after_plan");
		return { run, raw: join(runDir, "raw.jsonl") };
	}

	it("ends the plan's planning before the after_plan checkpoint and hold, then records a goal repair", async () => {
		const { run, raw } = await heldAfterPlan("planning-repair", {
			planDecisions: [
				{ splittable: false },
				{ splittable: false },
				{ splittable: true, children: [spec("Write a.txt"), spec("Write c.txt")] },
				{ splittable: false },
				{ splittable: false },
			],
			planUsage: { input: 3, output: 2, totalTokens: 5 },
		});
		const events = run.trace.events;

		// the plan: the root came from the draft, so two steps; ended before the checkpoint and the hold
		const ended = indexOf(events, (e) => e.type === "planning_ended" && e.planningId === "p1");
		expect(events[ended]).toMatchObject({ status: "completed", checked: 3, calls: 2, planVersion: 1 });
		expect(ended).toBeLessThan(indexOf(events, (e) => e.type === "checkpoint"));
		expect(ended).toBeLessThan(indexOf(events, (e) => e.type === "boundary_paused"));
		// toolCallId correlates the planning with the plan_modules call in raw.jsonl
		const toolCallId = ofType(events, "planning_started")[0]?.toolCallId;
		const rawStart = readFileSync(raw, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.find((e) => e.type === "tool_execution_start" && e.toolName === "plan_modules");
		expect(toolCallId).toBe(rawStart?.toolCallId);
		expect(toolCallId).toEqual(expect.any(String));

		await run.handle({ type: "edit_goal", runId: run.runId, edit: { ...M1_EDIT, output: ["a.txt", "c.txt"] } });
		await waitFor(events, run, (e) => e.type === "planning_ended" && e.planningId === "p2");
		const started = ofType(events, "planning_started").find((e) => e.planningId === "p2");
		expect(started).toMatchObject({ kind: "repair", nodeId: "M1", limits: { maxDepth: 8, maxNodes: 200 } });
		const steps = ofType(events, "planning_step").filter((e) => e.planningId === "p2");
		expect(steps.map((s) => [s.purpose, s.outcome, s.path, s.children])).toEqual([
			["repair-review", "review", undefined, undefined],
			["repair-decompose", "split", "root", 2],
			["repair-decompose", "leaf", "root.1", undefined],
			["repair-decompose", "leaf", "root.2", undefined],
		]);
		expect(ofType(events, "planning_ended").find((e) => e.planningId === "p2")).toMatchObject({
			status: "completed",
			checked: 3,
			calls: 4,
			usage: { tokens: { input: 12, output: 8, total: 20 }, cost: 0 },
			planVersion: 2,
		});
		expect(reduceTrace(events).planning.map((p) => [p.planningId, p.kind, p.status, p.planVersion])).toEqual([
			["p1", "plan", "completed", 1],
			["p2", "repair", "completed", 2],
		]);
		await run.stop();
		expectBalanced(events);
	});

	it("ends a failed goal repair's planning as failed, with the call counted", async () => {
		const { run } = await heldAfterPlan("planning-repair-failed", {
			goalReviews: [new Error("Repair provider unavailable")],
		});
		await expect(run.editGoal(M1_EDIT)).rejects.toThrow("Repair provider unavailable");
		const events = run.trace.events;
		expect(ofType(events, "planning_step").filter((e) => e.planningId === "p2")).toEqual([]);
		expect(ofType(events, "planning_ended").find((e) => e.planningId === "p2")).toMatchObject({
			status: "failed",
			error: "Repair provider unavailable",
			calls: 1,
		});
		await run.stop();
		expectBalanced(events);
	});

	it("a Stop during a goal repair ends its planning as aborted before run_ended", async () => {
		const review = held();
		const { run } = await heldAfterPlan("planning-repair-stop", { goalReviews: [review.answer] });
		const repair = run.editGoal(M1_EDIT);
		await review.entered;
		await run.stop();
		await repair;
		const events = run.trace.events;
		const ended = indexOf(events, (e) => e.type === "planning_ended" && e.planningId === "p2");
		expect(events[ended]).toMatchObject({ status: "aborted", calls: 1 });
		expect(events[ended]).not.toHaveProperty("error");
		expect(ended).toBeLessThan(indexOf(events, (e) => e.type === "run_ended"));
		expect(run.store.currentPlan?.version).toBe(1);
		expectBalanced(events);
	});

	it("a Stop during the plan's planning ends it as aborted before run_ended", async () => {
		const decision = held();
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "planning-stop",
			runDir: join(root, "runs", "planning-stop"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory([call("plan_modules", PLAN), fauxAssistantMessage(fauxText("..."))], cleanups, {
				planDecisions: [decision.answer],
			}),
		});
		run.start();
		await decision.entered;
		await run.stop();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		const events = run.trace.events;
		const ended = indexOf(events, (e) => e.type === "planning_ended");
		expect(events[ended]).toMatchObject({ planningId: "p1", status: "aborted", checked: 1, calls: 1 });
		expect(ended).toBeLessThan(indexOf(events, (e) => e.type === "run_ended"));
		expect(ofType(events, "planning_step")).toEqual([]);
		expect(ofType(events, "plan_version")).toEqual([]);
		const state = reduceTrace(events);
		expect(state.status).toBe("aborted");
		expect(state.planning).toMatchObject([{ planningId: "p1", status: "aborted" }]);
		expectBalanced(events);
	});

	it("a Stop while a planner answer is delayed (planDelayMs) ends the wait and the planning at once", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "planning-delay-stop",
			runDir: join(root, "runs", "planning-delay-stop"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory([call("plan_modules", PLAN), fauxAssistantMessage(fauxText("..."))], cleanups, {
				planDelayMs: 600_000,
			}),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "planning_started");
		// the seeded root is reported at once; root.1's answer is now waiting out the delay
		await new Promise((resolve) => setTimeout(resolve, 20));
		const stoppedAt = Date.now();
		await run.stop();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		expect(Date.now() - stoppedAt).toBeLessThan(5_000);
		const events = run.trace.events;
		expect(ofType(events, "planning_ended")).toMatchObject([{ status: "aborted", checked: 1, calls: 1 }]);
		expect(ofType(events, "planning_step")).toEqual([]);
		expectBalanced(events);
	});

	it("the scripted demo records one planning with a zero-usage step per drafted module", async () => {
		const repo = join(import.meta.dirname, "../../..");
		const root = mkdtempSync(join(tmpdir(), "vcm-demo-planning-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const planDelayMs = 20;
		const run = await Run.create({
			runId: "demo-planning",
			runDir: join(root, "demo-planning"),
			task: loadTask(join(repo, "tasks", DEMO_TASK)),
			pauseAfterPlan: true,
			createSession: demoSessionFactory(1_000_000, planDelayMs * 2),
		});
		cleanups.push(() => run.dispose());
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "after_plan");
		const events = run.trace.events;
		expect(ofType(events, "planning_started")).toHaveLength(1);
		const steps = ofType(events, "planning_step");
		expect(steps.map((s) => [s.path, s.outcome, s.checked, s.pending])).toEqual([
			["root.1", "leaf", 2, 3],
			["root.2", "leaf", 3, 2],
			["root.3", "leaf", 4, 1],
			["root.4", "leaf", 5, 0],
		]);
		for (const s of steps) {
			expect(s.usage).toEqual({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 });
			// demoSessionFactory passes half the step delay to the planner
			expect(s.durationMs).toBeGreaterThanOrEqual(planDelayMs - 5);
		}
		expect(ofType(events, "planning_ended")).toMatchObject([
			{ status: "completed", checked: 5, calls: 4, usage: { cost: 0 }, planVersion: 1 },
		]);
		await run.stop();
	});
});
