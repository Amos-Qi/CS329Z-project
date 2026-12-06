/**
 * Controls while the run is busy (PR17-3, steering §4): while a redo is being set up or a goal repair runs, the
 * controls that need a settled run (Continue, an edit, a goal change, another redo) are refused with code "busy"
 * and a message per reason; a note is held for the next prompt; Stop and the pause toggle always pass. Also the
 * redo's safety (attempts §3, X11): a Stop seen before the restore keeps the code, and a redo that fails after
 * the agent was stopped ends the run once. Faux model only (no network).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { type GoalEdit, isLive, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, toServerError } from "../src/errors.ts";
import { busyMessage, Run } from "../src/run.ts";
import { loadTask } from "../src/tasks.ts";
import { call, done, type FauxPlanning, fauxFactory, makeTask, PLAN, untilAborted, waitFor } from "./helpers.ts";

type Of<K extends TraceEvent["type"]> = Extract<TraceEvent, { type: K }>;
const ofType = <K extends TraceEvent["type"]>(events: TraceEvent[], type: K): Of<K>[] =>
	events.filter((e): e is Of<K> => e.type === type);

/** A promise with its resolve. */
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

/** The boundary the run is held at, once it holds at `boundary` (and `moduleId`). */
async function heldAt(run: Run, boundary: string, moduleId?: string): Promise<string> {
	const match = (e: TraceEvent) =>
		e.type === "boundary_paused" && e.boundary === boundary && (moduleId === undefined || e.moduleId === moduleId);
	await waitFor(run.trace.events, run, match);
	const paused = run.trace.events.findLast(match);
	return paused?.type === "boundary_paused" ? paused.boundaryId : "";
}

const EDIT: GoalEdit = {
	planVersion: 1,
	nodeId: "M1",
	goal: "Write a short draft",
	description: "Write a.txt, short",
	input: [],
	output: ["a.txt"],
};

/** The text of a session message (string content or text blocks). */
function textOf(message: unknown): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block: { type?: string; text?: string }) => (block.type === "text" ? block.text : "")).join("");
}

describe("controls while busy", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	async function create(
		runId: string,
		responses: Parameters<typeof fauxFactory>[0],
		options: { pauseAfterPlan?: boolean; planning?: FauxPlanning } = {},
	) {
		const root = makeTask(cleanups);
		const factory = fauxFactory(responses, cleanups, options.planning);
		const run = await Run.create({
			runId,
			runDir: join(root, "runs", runId),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
			pauseAfterPlan: options.pauseAfterPlan,
		});
		return { run, factory };
	}

	const interventions = (run: Run) => reduceTrace(run.trace.events).interventions;

	it("while a goal repair runs: busy with its reason and start; Continue, edit, redo and goal change are refused; a note is held", async () => {
		const reviewing = deferred();
		const review = deferred();
		const { run } = await create(
			"busy-goal-repair",
			[
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }), // holds at before_start (the repair arms a pause)
				fauxAssistantMessage(fauxText("never")),
			],
			{
				pauseAfterPlan: true,
				planning: {
					goalReviews: [
						async () => {
							reviewing.resolve();
							await review.promise;
							return { updates: [] };
						},
					],
				},
			},
		);
		run.start();
		const boundaryId = await heldAt(run, "after_plan");
		const before = Date.now();
		const repair = run.editGoal(EDIT);
		await reviewing.promise;

		const state = run.controlState();
		expect(state).toMatchObject({ busy: true, busyReason: "goal_repair" });
		expect(state.busySince).toBeGreaterThanOrEqual(before);
		expect(state.busySince).toBeLessThanOrEqual(Date.now());

		const recorded = interventions(run).length;
		const busy = { code: "busy", message: busyMessage("goal_repair") };
		const runId = run.runId;
		await expect(run.handle({ type: "resume", runId, boundaryId })).rejects.toMatchObject(busy);
		await expect(run.handle({ type: "resume", runId, boundaryId, note: "x" })).rejects.toMatchObject(busy);
		await expect(
			run.handle({ type: "edit", runId, edits: [{ moduleId: "M2", changes: { instructions: "Write B.TXT" } }] }),
		).rejects.toMatchObject(busy);
		// the guard comes before any check of the request (there is no M1.1 yet)
		await expect(run.handle({ type: "revise", runId, attemptId: "M1.1", edits: [] })).rejects.toMatchObject(busy);
		await expect(run.handle({ type: "edit_goal", runId, edit: EDIT })).rejects.toMatchObject(busy);
		await expect(run.handle({ type: "note", runId, text: "x", moduleId: "M1" })).rejects.toMatchObject(busy);
		const refused = await run.handle({ type: "resume", runId, boundaryId }).catch((e: unknown) => e);
		expect(refused).toBeInstanceOf(ApiError);
		expect(refused).toMatchObject({ status: 409 });
		// the refusals recorded nothing and changed nothing
		expect(interventions(run)).toHaveLength(recorded);
		expect(run.store.latest("M2")?.instructions).toBe("Write b.txt");

		// a note is held for the prompt after the repair; the pause toggle passes
		await run.handle({ type: "note", runId, text: "Mention the goal change." });
		await run.handle({ type: "set_pause_at_boundary", runId, value: true });
		expect(
			interventions(run)
				.map((i) => i.kind)
				.slice(recorded),
		).toEqual(["note", "pause"]);

		review.resolve();
		await repair;
		await heldAt(run, "before_start", "M1");
		const after = run.controlState();
		expect(after.busy).toBe(false);
		expect(after).not.toHaveProperty("busyReason");
		expect(after).not.toHaveProperty("busySince");
		// carried into the prompt after the repair (wave 7 moves this to the review hold)
		expect(interventions(run).find((i) => i.kind === "note")?.deliveredVia).toBe("prompt");
		await run.stop();
	});

	it("a Continue while a Stop ends a goal repair is refused as not running", async () => {
		const reviewing = deferred();
		const { run } = await create("busy-stopping", [call("plan_modules", PLAN)], {
			pauseAfterPlan: true,
			planning: {
				goalReviews: [
					(_prompt: string, signal: AbortSignal) =>
						new Promise((_resolve, reject) => {
							reviewing.resolve();
							signal.addEventListener("abort", () => reject(signal.reason), { once: true });
						}),
				],
			},
		});
		run.start();
		const boundaryId = await heldAt(run, "after_plan");
		const repair = run.editGoal(EDIT);
		await reviewing.promise;
		const stopping = run.stop();
		await expect(run.handle({ type: "resume", runId: run.runId, boundaryId })).rejects.toMatchObject({
			code: "not_running",
		});
		await stopping;
		await repair;
		await run.settled();
		expect(ofType(run.trace.events, "run_ended")).toEqual([
			expect.objectContaining({ status: "aborted", reason: "stopped" }),
		]);
		expect(run.controlState().busy).toBe(false);
	});

	/** A run that finished M1 and M2 and ended, then a redo of M1.1 held inside its workspace restore. */
	async function redoInSetup(runId: string) {
		const { run, factory } = await create(runId, [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			done("M1", "Wrote v1."),
			call("start_module", { id: "M2" }),
			call("write", { path: "b.txt", content: "done" }),
			done("M2", "Wrote b."),
			fauxAssistantMessage(fauxText("Finished.")),
			// the redo
			fauxAssistantMessage(fauxText("Redone.")),
		]);
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const restore = run.checkpointer.restore.bind(run.checkpointer);
		const restoring = deferred();
		const gate = deferred();
		run.checkpointer.restore = async (commit) => {
			restoring.resolve();
			await gate.promise;
			return restore(commit);
		};
		const before = run.trace.events.at(-1)!.seq;
		const startedAt = Date.now();
		const redo = run.revise("M1.1", [], undefined);
		await restoring.promise;
		return { run, factory, redo, release: gate.resolve, before, startedAt };
	}

	it("a redo setup is busy with reason redo: every Continue (also a bare one), an edit, a goal change and another redo are refused", async () => {
		const { run, redo, release, before, startedAt } = await redoInSetup("busy-redo");
		const state = run.controlState();
		expect(state).toMatchObject({ busy: true, busyReason: "redo" });
		expect(state.busySince).toBeGreaterThanOrEqual(startedAt);

		const busy = { code: "busy", message: busyMessage("redo") };
		const runId = run.runId;
		const recorded = interventions(run).length;
		await expect(run.handle({ type: "resume", runId, boundaryId: "b-gone" })).rejects.toMatchObject(busy);
		await expect(run.handle({ type: "resume", runId, boundaryId: "b-gone", note: "Lost?" })).rejects.toMatchObject(
			busy,
		);
		await expect(
			run.handle({ type: "edit", runId, edits: [{ moduleId: "M2", changes: { instructions: "Write B.TXT" } }] }),
		).rejects.toMatchObject(busy);
		await expect(run.handle({ type: "edit_goal", runId, edit: EDIT })).rejects.toMatchObject(busy);
		await expect(run.handle({ type: "revise", runId, attemptId: "M2.1", edits: [] })).rejects.toMatchObject(busy);
		expect(interventions(run)).toHaveLength(recorded);
		expect(run.store.latest("M2")?.version).toBe(1);

		release();
		await redo;
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended" && e.seq > before);
		await run.settled();
		expect(run.controlState().busy).toBe(false);
		expect(run.controlState()).not.toHaveProperty("busyReason");
		// M1.1 was replaced: redoing it again is stale
		await expect(run.handle({ type: "revise", runId, attemptId: "M1.1", edits: [] })).rejects.toMatchObject({
			code: "stale",
		});
	});

	it("the goal change and redo pre-checks answer stale or invalid", async () => {
		const { run } = await create("busy-prechecks", [call("plan_modules", PLAN), fauxAssistantMessage(fauxText("x"))], {
			pauseAfterPlan: true,
		});
		run.start();
		await heldAt(run, "after_plan");
		await expect(run.editGoal({ ...EDIT, planVersion: 7 })).rejects.toMatchObject({ code: "stale" });
		await expect(run.revise("M9.1", [], undefined)).rejects.toMatchObject({ code: "invalid" });
		await run.stop();
		await expect(run.editGoal(EDIT)).rejects.toMatchObject({
			code: "invalid",
			message: "Goal changes require a live run.",
		});
		expect(run.controlState().busy).toBe(false);
	});

	it("toServerError keeps a control's code and echoes the request", () => {
		expect(toServerError(new ApiError(409, "stale", "x"), "edit_goal")).toEqual({
			type: "error",
			message: "x",
			code: "stale",
			request: "edit_goal",
		});
		expect(toServerError(new ApiError(409, "busy", busyMessage("redo")), "resume")).toEqual({
			type: "error",
			message: "A redo is being set up. Wait until it has started, or Stop.",
			code: "busy",
			request: "resume",
		});
	});
});

describe("redo safety", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	/** A live run in M2 (M1 wrote a.txt, M2 wrote b.txt), the agent thinking until it is aborted. */
	async function inM2(runId: string) {
		const root = makeTask(cleanups);
		const thinking = untilAborted();
		const factory = fauxFactory(
			[
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("write", { path: "a.txt", content: "v1" }),
				done("M1", "Wrote v1."),
				call("start_module", { id: "M2" }),
				call("write", { path: "b.txt", content: "draft" }),
				thinking.step,
				fauxAssistantMessage(fauxText("never")),
			],
			cleanups,
		);
		const run = await Run.create({
			runId,
			runDir: join(root, "runs", runId),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
		run.start();
		await thinking.called;
		return { run, factory };
	}

	/** The work the Stop kept: nothing invalidated or rewound, M2.1 closed by the Stop with its files. */
	function expectCodeKept(run: Run) {
		const events = run.trace.events;
		expect(ofType(events, "attempts_invalidated")).toEqual([]);
		expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("v1");
		expect(readFileSync(join(run.workspace, "b.txt"), "utf8")).toBe("draft");
		expect(ofType(events, "run_ended")).toEqual([expect.objectContaining({ status: "aborted", reason: "stopped" })]);
		const state = reduceTrace(events);
		expect(state.attempts["M1.1"]?.status).toBe("completed");
		expect(state.attempts["M2.1"]).toMatchObject({ status: "abandoned", closedBy: "stop" });
		expect(state.attempts["M2.1"]?.fileChanges?.map((c) => c.path)).toEqual(["b.txt"]);
		expect(state.interventions.map((i) => i.kind)).toEqual(["revise", "stop"]);
		expect(run.controlState().busy).toBe(false);
	}

	it("a Stop while the redo stops the agent ends the run and keeps the code (no snapshot, no rewind)", async () => {
		const { run } = await inM2("redo-stop-early");
		const redo = run.revise("M1.1", [], undefined);
		const stopping = run.stop();
		await Promise.all([redo, stopping]);
		await run.settled();
		expect(ofType(run.trace.events, "checkpoint").filter((e) => e.checkpoint.kind === "before_redo")).toEqual([]);
		expectCodeKept(run);
	});

	it("a Stop while the redo takes its snapshot ends the run before the restore: the code is kept", async () => {
		const { run } = await inM2("redo-stop-snapshot");
		const snapshot = run.checkpointer.snapshot.bind(run.checkpointer);
		const snapshotting = deferred();
		const gate = deferred();
		run.checkpointer.snapshot = async (label: string) => {
			if (label.startsWith("before_redo")) {
				snapshotting.resolve();
				await gate.promise;
			}
			return snapshot(label);
		};
		let restored = false;
		const restore = run.checkpointer.restore.bind(run.checkpointer);
		run.checkpointer.restore = async (commit) => {
			restored = true;
			return restore(commit);
		};
		const redo = run.revise("M1.1", [], undefined);
		await snapshotting.promise;
		expect(run.controlState()).toMatchObject({ busy: true, busyReason: "redo" });
		const stopping = run.stop();
		gate.resolve();
		await Promise.all([redo, stopping]);
		await run.settled();
		expect(restored).toBe(false);
		// the snapshot was written; nothing after it
		expect(ofType(run.trace.events, "checkpoint").filter((e) => e.checkpoint.kind === "before_redo")).toHaveLength(1);
		expectCodeKept(run);
	});

	it("a redo that fails after the agent was stopped ends the run once and drops the notes it held", async () => {
		const { run, factory } = await inM2("redo-fails");
		await run.handle({ type: "note", runId: run.runId, text: "Keep b.txt short." });
		run.checkpointer.restore = async () => {
			throw new Error("restore broke");
		};
		await expect(run.revise("M1.1", [], undefined)).rejects.toThrow("restore broke");
		await run.settled();

		const events = run.trace.events;
		const ended = ofType(events, "run_ended");
		expect(ended).toEqual([
			expect.objectContaining({ status: "error", reason: "exception", error: "Redo failed: restore broke" }),
		]);
		const dropped = ofType(events, "intervention_dropped");
		expect(dropped).toEqual([expect.objectContaining({ reason: "run_ended" })]);
		expect(dropped[0]!.seq).toBeLessThan(ended[0]!.seq);
		expect(ofType(events, "intervention_delivered")).toEqual([]);
		// it got as far as the snapshot and the invalidation
		const [pre] = ofType(events, "checkpoint").filter((e) => e.checkpoint.kind === "before_redo");
		expect(ofType(events, "attempts_invalidated")).toEqual([
			expect.objectContaining({ attemptIds: ["M1.1", "M2.1"], cause: "redo", checkpoint: pre?.checkpoint.commit }),
		]);
		expect(run.controlState().busy).toBe(false);
		expect(factory.sessions[0]!.session.messages.some((m) => textOf(m).includes("Keep b.txt short."))).toBe(false);
		// a later control on the ended run adds no second end
		await run.stop();
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
	});

	const interventions = (run: Run) => reduceTrace(run.trace.events).interventions;

	/** A run that finishes M1 and M2 (then `after`, the redo's turns), not started yet. */
	async function finishing(runId: string, after: Parameters<typeof fauxFactory>[0] = []) {
		const root = makeTask(cleanups);
		const factory = fauxFactory(
			[
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("write", { path: "a.txt", content: "v1" }),
				done("M1", "Wrote v1."),
				call("start_module", { id: "M2" }),
				call("write", { path: "b.txt", content: "done" }),
				done("M2", "Wrote b."),
				fauxAssistantMessage(fauxText("Finished.")),
				...after,
			],
			cleanups,
		);
		return Run.create({
			runId,
			runDir: join(root, "runs", runId),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
	}

	/** Holds the first run_end snapshot until `release` (endRun waits there before its audit and run_ended). */
	function holdRunEnd(run: Run) {
		const snapshot = run.checkpointer.snapshot.bind(run.checkpointer);
		const holding = deferred();
		const gate = deferred();
		let held = false;
		run.checkpointer.snapshot = async (label: string) => {
			if (label.startsWith("run_end") && !held) {
				held = true;
				holding.resolve();
				await gate.promise;
			}
			return snapshot(label);
		};
		return { holding: holding.promise, release: gate.resolve };
	}

	it("while a failed redo ends the run, a note and a Continue are refused as not running (no note without an outcome)", async () => {
		const { run } = await inM2("redo-fails-ending");
		run.checkpointer.restore = async () => {
			throw new Error("restore broke");
		};
		const { holding, release } = holdRunEnd(run);
		const redo = run.revise("M1.1", [], undefined);
		const failed = expect(redo).rejects.toThrow("restore broke");
		await holding;
		const runId = run.runId;
		const recorded = interventions(run).length;
		await expect(run.handle({ type: "note", runId, text: "Late note." })).rejects.toMatchObject({
			code: "not_running",
		});
		await expect(run.handle({ type: "resume", runId, boundaryId: "b-gone" })).rejects.toMatchObject({
			code: "not_running",
		});
		expect(interventions(run)).toHaveLength(recorded);
		release();
		await failed;
		await run.settled();
		expect(ofType(run.trace.events, "run_ended")).toEqual([
			expect.objectContaining({ status: "error", reason: "exception", error: "Redo failed: restore broke" }),
		]);
		// every note has an outcome
		for (const i of interventions(run).filter((x) => x.kind === "note"))
			expect(i.deliveredAt ?? i.droppedAt).toBeDefined();
		expect(run.controlState().busy).toBe(false);
	});

	it("a redo asked for while the run's end is written comes after that run_ended, and the redo runs live", async () => {
		const redoTurn = untilAborted();
		// the redo's prompt: M1 again, then thinking
		const run = await finishing("redo-while-ending", [
			call("start_module", { id: "M1" }),
			redoTurn.step,
			fauxAssistantMessage(fauxText("never")),
		]);
		const { holding, release } = holdRunEnd(run);
		run.start();
		await holding;
		// the trace has no run_ended yet: the panel still offers Redo
		const redo = run.handle({ type: "revise", runId: run.runId, attemptId: "M1.1", edits: [] });
		expect(run.controlState()).toMatchObject({ busy: true, busyReason: "redo" });
		release();
		await redo;
		await redoTurn.called;
		const events = run.trace.events;
		const firstEnd = events.findIndex((e) => e.type === "run_ended");
		const revise = events.findIndex((e) => e.type === "intervention" && e.intervention.kind === "revise");
		expect(firstEnd).toBeGreaterThan(-1);
		expect(revise).toBeGreaterThan(firstEnd);
		// the redo's agent works in M1.2 under a live run (Stop, notes and goal changes stay available)
		expect(reduceTrace(events).attempts["M1.2"]?.status).toBe("running");
		expect(isLive(reduceTrace(events))).toBe(true);
		await run.stop();
		await run.settled();
		expect(ofType(run.trace.events, "run_ended").map((e) => e.status)).toEqual(["completed", "aborted"]);
	});

	it("a Stop while a redo waits for the run's end cancels the redo: nothing is rewound, a note held meanwhile is dropped", async () => {
		const run = await finishing("redo-wait-stop");
		const { holding, release } = holdRunEnd(run);
		run.start();
		await holding;
		const redo = run.revise("M1.1", [], undefined);
		await run.handle({ type: "note", runId: run.runId, text: "For the redo." });
		const stopping = run.stop();
		release();
		await Promise.all([redo, stopping]);
		await run.settled();
		const events = run.trace.events;
		expect(ofType(events, "run_ended")).toEqual([expect.objectContaining({ status: "completed" })]);
		expect(ofType(events, "attempts_invalidated")).toEqual([]);
		expect(interventions(run).map((i) => i.kind)).toEqual(["note", "stop"]);
		expect(interventions(run)[0]?.droppedAt).toBeDefined();
		expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("v1");
		expect(run.controlState().busy).toBe(false);
	});

	it("a redo whose abort fails does not end the run under the agent still running; its turn ends it later", async () => {
		const { run, factory } = await inM2("redo-abort-fails");
		const session = factory.sessions[0]!.session;
		const abort = session.abort.bind(session);
		session.abort = async () => {
			throw new Error("abort broke");
		};
		await expect(run.revise("M1.1", [], undefined)).rejects.toThrow("abort broke");
		// the agent is still thinking: no run_ended (it would come before the rest of its turn), nothing rewound
		expect(ofType(run.trace.events, "run_ended")).toEqual([]);
		expect(ofType(run.trace.events, "attempts_invalidated")).toEqual([]);
		expect(run.controlState().busy).toBe(false);

		session.abort = abort;
		await run.stop();
		await run.settled();
		expect(ofType(run.trace.events, "run_ended")).toEqual([
			expect.objectContaining({ status: "aborted", reason: "stopped" }),
		]);
		expect(reduceTrace(run.trace.events).attempts["M2.1"]).toMatchObject({ status: "abandoned", closedBy: "stop" });
	});
});
