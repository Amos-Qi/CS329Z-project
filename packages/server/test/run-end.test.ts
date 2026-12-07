/**
 * How a run ends (Run.endRun): one run_end checkpoint, every open attempt closed as abandoned with a cause and
 * that end state, the audit against the same commit, and exactly one run_ended with a machine-readable reason,
 * whatever fails on the way. Faux model only (no network).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import {
	computeFlags,
	displayStatus,
	endedInAttempt,
	GOAL_REVISION_SUMMARY,
	reduceTrace,
	type TraceEvent,
} from "@vcm/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Run } from "../src/run.ts";
import { loadTask } from "../src/tasks.ts";
import { call, done, type FauxPlanning, fauxFactory, makeTask, PLAN, untilAborted, waitFor } from "./helpers.ts";

type Of<K extends TraceEvent["type"]> = Extract<TraceEvent, { type: K }>;

const ofType = <K extends TraceEvent["type"]>(events: TraceEvent[], type: K): Of<K>[] =>
	events.filter((e): e is Of<K> => e.type === type);

/** The run_end checkpoints of a trace. */
const runEnds = (events: TraceEvent[]) => ofType(events, "checkpoint").filter((e) => e.checkpoint.kind === "run_end");

/** The refs the shadow repo keeps (one per snapshot label). */
function snapshotRefs(run: Run, runDir: string): string[] {
	const out = execFileSync("git", ["--git-dir", join(runDir, "snapshots.git"), "for-each-ref", "--format=%(refname)"], {
		cwd: run.workspace,
		encoding: "utf8",
	});
	return out.split("\n").filter(Boolean);
}

/** The goal edit the goal-repair tests save (M1 is a leaf goal of the two-module plan). */
const GOAL_EDIT = {
	planVersion: 1,
	nodeId: "M1",
	goal: "New draft",
	description: "New contract",
	input: [],
	output: [],
};

describe("Run end", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (cleanups.length) cleanups.pop()?.();
	});

	/** A run on the toy task whose agent plans, starts M1, writes a.txt, changes b.txt by a command, then thinks. */
	async function midModule(runId: string, planning: FauxPlanning = {}, after = [fauxAssistantMessage(fauxText("x"))]) {
		const root = makeTask(cleanups);
		const runDir = join(root, "runs", runId);
		const thinking = untilAborted();
		const run = await Run.create({
			runId,
			runDir,
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "draft" }),
					call("bash", { command: "echo x > b.txt" }),
					thinking.step,
					...after,
				],
				cleanups,
				planning,
			),
		});
		run.start();
		await thinking.called;
		return { run, runDir };
	}

	it("closes the open attempt on Stop with a final checkpoint and diff", async () => {
		const { run, runDir } = await midModule("stop-mid-module");
		await run.stop();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		const events = run.trace.events;

		// run_end checkpoint → attempt_ended(abandoned, stop) → audit → run_ended(aborted, stopped)
		expect(events.slice(-4).map((e) => e.type)).toEqual(["checkpoint", "attempt_ended", "audit", "run_ended"]);
		const [checkpoint, closed, , ended] = events.slice(-4) as [
			Of<"checkpoint">,
			Of<"attempt_ended">,
			Of<"audit">,
			Of<"run_ended">,
		];
		expect(checkpoint.checkpoint).toMatchObject({ kind: "run_end", attemptId: "M1.1" });
		expect(checkpoint.checkpoint.boundary).toBeUndefined();
		expect(checkpoint.checkpoint.sessionEntryId).toBeTypeOf("string");
		expect(closed).toMatchObject({ attemptId: "M1.1", status: "abandoned", cause: "stop" });
		expect(closed.summary).toBeUndefined();
		expect(closed.endCheckpoint).toBe(checkpoint.checkpoint.commit);
		expect(closed.fileChanges?.map((c) => c.path).sort()).toEqual(["a.txt", "b.txt"]);
		expect(ended).toMatchObject({ status: "aborted", reason: "stopped" });
		expect(ended.error).toBeUndefined();
		expect(ofType(events, "run_ended")).toHaveLength(1);

		const state = reduceTrace(events);
		expect(Object.values(state.attempts).filter((a) => a.status === "running")).toEqual([]);
		expect(state.attempts["M1.1"]?.closedBy).toBe("stop");
		expect(state.endReason).toBe("stopped");
		expect(displayStatus(state, "M1")).toBe("stopped");
		expect(endedInAttempt(state)?.attemptId).toBe("M1.1");
		// the bash change is the closed attempt's, not a change outside any module
		expect(state.audit?.unattributedChanges).not.toContainEqual(expect.objectContaining({ attemptId: null }));
		const flags = computeFlags(state).map((f) => f.id);
		expect(flags).toContain("command_change:M1.1:b.txt");
		expect(flags).not.toContain("unverified:M1.1");

		// the final workspace is addressable: the run_end ref replaces the audit's own final-* snapshot
		const refs = snapshotRefs(run, runDir);
		expect(refs.some((r) => r.startsWith("refs/vcm/run_end-M1.1-"))).toBe(true);
		expect(refs.some((r) => r.startsWith("refs/vcm/final-"))).toBe(false);
	});

	it("closes the open attempt when the model call fails: stopped, not failed", async () => {
		const root = makeTask(cleanups);
		const factory = fauxFactory(
			[
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("write", { path: "a.txt", content: "draft" }),
				fauxAssistantMessage([], { stopReason: "error", errorMessage: "Connection error." }),
			],
			cleanups,
		);
		const run = await Run.create({
			runId: "model-error-mid-module",
			runDir: join(root, "runs", "model-error-mid-module"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
		// the call has failed for good: what pi reports after its retries (here without their backoff)
		factory.sessions[0]?.session.setAutoRetryEnabled(false);
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const events = run.trace.events;
		const closed = ofType(events, "attempt_ended").at(-1);
		expect(closed).toMatchObject({ attemptId: "M1.1", status: "abandoned", cause: "error" });
		expect(closed?.endCheckpoint).toBe(runEnds(events)[0]?.checkpoint.commit);
		const ended = ofType(events, "run_ended");
		expect(ended).toHaveLength(1);
		expect(ended[0]).toMatchObject({ status: "error", reason: "model_error" });
		expect(ended[0]?.error).toBe("Model call failed: Connection error.");
		expect(ended[0]?.nextModule).toBeUndefined();

		const state = reduceTrace(events);
		expect(displayStatus(state, "M1")).toBe("stopped");
		expect(computeFlags(state).map((f) => f.id)).not.toContain("unverified:M1.1");
	});

	it("ends a run whose modules all finished as done, with a run_end checkpoint and nothing to close", async () => {
		const root = makeTask(cleanups);
		const runDir = join(root, "runs", "all-done");
		const run = await Run.create({
			runId: "all-done",
			runDir,
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "draft" }),
					done("M1", "Draft written"),
					call("start_module", { id: "M2" }),
					call("write", { path: "b.txt", content: "finished" }),
					done("M2", "Finished"),
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const events = run.trace.events;
		expect(events.slice(-3).map((e) => e.type)).toEqual(["checkpoint", "audit", "run_ended"]);
		const [end] = runEnds(events);
		expect(end?.checkpoint.attemptId).toBeUndefined();
		expect(ofType(events, "attempt_ended").filter((e) => e.cause)).toEqual([]);
		expect(events.at(-1)).toMatchObject({ type: "run_ended", status: "completed", reason: "done" });
		// boundary checkpoints are written exactly as before: a boundary, no kind
		const boundaries = ofType(events, "checkpoint").filter((e) => e.checkpoint.boundary);
		expect(boundaries.length).toBeGreaterThan(0);
		expect(boundaries.every((e) => !("kind" in e.checkpoint))).toBe(true);
		expect(reduceTrace(events).audit?.unattributedChanges).toEqual([]);
		expect(snapshotRefs(run, runDir).filter((r) => r.startsWith("refs/vcm/run_end-"))).toHaveLength(1);
	});

	it("a module the agent finished, started again and left open: an incomplete plan, not done", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "restarted-open",
			runDir: join(root, "runs", "restarted-open"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "draft" }),
					done("M1", "Draft written"),
					call("start_module", { id: "M2" }),
					call("write", { path: "b.txt", content: "v1" }),
					done("M2", "Finished"),
					// one more fix needs an active module: the agent starts M2 again and never finishes it
					call("start_module", { id: "M2" }),
					call("write", { path: "b.txt", content: "v2" }),
					fauxAssistantMessage(fauxText("Done.")),
					fauxAssistantMessage(fauxText("Still unfinished after recovery one.")),
					fauxAssistantMessage(fauxText("Still unfinished after recovery two.")),
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const events = run.trace.events;
		expect(ofType(events, "attempt_ended").at(-1)).toMatchObject({
			attemptId: "M2.2",
			status: "abandoned",
			cause: "unfinished",
		});
		expect(events.at(-1)).toMatchObject({
			type: "run_ended",
			status: "error",
			reason: "incomplete_plan",
			nextModule: "M2",
		});
		const state = reduceTrace(events);
		// the module and the run say the same: M2 was never finished
		expect(displayStatus(state, "M2")).toBe("unverified");
		expect(computeFlags(state).map((f) => f.id)).toContain("unverified:M2.2");
	});

	it("writes run_ended even when the run-end checkpoint fails", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		cleanups.push(() => process.off("unhandledRejection", onRejection));
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		const { run } = await midModule("checkpoint-fails");
		run.checkpointer.snapshot = () => Promise.reject(new Error("disk full"));
		await run.stop();
		await new Promise((resolve) => setTimeout(resolve, 10));

		const events = run.trace.events;
		expect(runEnds(events)).toEqual([]);
		const closed = ofType(events, "attempt_ended").at(-1);
		expect(closed).toMatchObject({ attemptId: "M1.1", status: "abandoned", cause: "stop" });
		expect(closed?.endCheckpoint).toBeUndefined();
		expect(closed?.fileChanges).toBeUndefined();
		// the audit still runs (without the final diff), and the run still ends
		expect(events.slice(-3).map((e) => e.type)).toEqual(["attempt_ended", "audit", "run_ended"]);
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ status: "aborted", reason: "stopped" });
		expect(logged.mock.calls.flat().join(" ")).toContain("run-end checkpoint failed for checkpoint-fails: disk full");
		expect(rejections).toEqual([]);
	});

	it("writes run_ended even when the audit fails", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const { run } = await midModule("audit-fails");
		run.checkpointer.diff = () => Promise.reject(new Error("git diff died"));
		await run.stop();

		const events = run.trace.events;
		expect(events.slice(-3).map((e) => e.type)).toEqual(["checkpoint", "attempt_ended", "run_ended"]);
		const closed = ofType(events, "attempt_ended").at(-1);
		// the end checkpoint is recorded; only its diff is missing
		expect(closed?.endCheckpoint).toBe(runEnds(events)[0]?.checkpoint.commit);
		expect(closed?.fileChanges).toBeUndefined();
		expect(events.at(-1)).toMatchObject({ type: "run_ended", status: "aborted", reason: "stopped" });
		expect(logged.mock.calls.flat().map(String).join(" ")).toContain("audit failed for audit-fails");
	});

	it("a Stop during a goal repair closes the interrupted attempt with cause stop", async () => {
		let entered!: () => void;
		const reviewing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const { run } = await midModule("goal-stop-mid-module", {
			goalReviews: [
				(_prompt: string, signal: AbortSignal) =>
					new Promise((_resolve, reject) => {
						entered();
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			],
		});
		const repair = run.editGoal(GOAL_EDIT);
		await reviewing;
		await run.stop();
		await repair;

		const events = run.trace.events;
		const closes = ofType(events, "attempt_ended").filter((e) => e.attemptId === "M1.1");
		expect(closes).toHaveLength(1);
		expect(closes[0]).toMatchObject({ status: "abandoned", cause: "stop" });
		expect(closes[0]?.summary).toBeUndefined();
		expect(closes[0]?.endCheckpoint).toBe(runEnds(events)[0]?.checkpoint.commit);
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "run_ended", status: "aborted", reason: "stopped" });
		expect(run.store.currentPlan?.version).toBe(1);
		expect(displayStatus(reduceTrace(events), "M1")).toBe("stopped");
	});

	it("a redo sent while a Stop during a goal repair is still ending the run is refused, not ended by the old end", async () => {
		let entered!: () => void;
		const reviewing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const { run } = await midModule("goal-stop-then-redo", {
			goalReviews: [
				(_prompt: string, signal: AbortSignal) =>
					new Promise((_resolve, reject) => {
						entered();
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			],
		});
		// a slow run_end snapshot (a large repository) holds the end open
		const snapshot = run.checkpointer.snapshot.bind(run.checkpointer);
		let snapshotting!: () => void;
		const ending = new Promise<void>((resolve) => {
			snapshotting = resolve;
		});
		run.checkpointer.snapshot = async (label: string) => {
			if (label.startsWith("run_end")) {
				snapshotting();
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
			return snapshot(label);
		};
		const repair = run.editGoal(GOAL_EDIT);
		await reviewing;
		await run.stop();
		await ending;
		// still busy until run_ended is written: the redo cannot reopen the run under the end being written
		expect(run.controlState().busy).toBe(true);
		await expect(run.revise("M1.1", [], "again")).rejects.toThrow("A revision is already in progress");
		await run.settled();
		await repair;

		const events = run.trace.events;
		expect(events.at(-1)).toMatchObject({ type: "run_ended", status: "aborted", reason: "stopped" });
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(ofType(events, "intervention").map((e) => e.intervention.kind)).not.toContain("revise");
		expect(Object.values(reduceTrace(events).attempts).filter((a) => a.status === "running")).toEqual([]);
		expect(run.controlState().busy).toBe(false);
	});

	it("refuses a goal change while a Stop is on its way or the run is ending, so the Stop is not undone", async () => {
		const { run } = await midModule("goal-edit-while-ending");
		let duringEnd: Promise<unknown> | undefined;
		run.trace.subscribe((e) => {
			if (e.type === "checkpoint" && e.checkpoint.kind === "run_end")
				duringEnd ??= run.editGoal(GOAL_EDIT).then(
					() => "accepted",
					(error: Error) => error.message,
				);
		});
		const stopping = run.stop();
		// the Stop is pressed, its end not yet begun
		await expect(run.editGoal(GOAL_EDIT)).rejects.toThrow("Goal changes require a live run.");
		await stopping;
		await run.settled();
		// saved while endRun was writing the end (run_end checkpoint written, run_ended not yet)
		expect(await duringEnd).toBe("Goal changes require a live run.");

		const events = run.trace.events;
		expect(events.at(-1)).toMatchObject({ type: "run_ended", status: "aborted", reason: "stopped" });
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(ofType(events, "planning_started").filter((e) => e.seq > (runEnds(events)[0]?.seq ?? 0))).toEqual([]);
		expect(run.store.currentPlan?.version).toBe(1);
	});

	it("refuses a goal change while the run ends because the agent ended its turn", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "goal-edit-at-turn-end",
			runDir: join(root, "runs", "goal-edit-at-turn-end"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					fauxAssistantMessage(fauxText("Done.")),
					fauxAssistantMessage(fauxText("Still unfinished after recovery one.")),
					fauxAssistantMessage(fauxText("Still unfinished after recovery two.")),
					fauxAssistantMessage(fauxText("prompted again after the end")),
				],
				cleanups,
			),
		});
		let duringEnd: Promise<unknown> | undefined;
		run.trace.subscribe((e) => {
			if (e.type === "checkpoint" && e.checkpoint.kind === "run_end")
				duringEnd ??= run.editGoal(GOAL_EDIT).then(
					() => "accepted",
					(error: Error) => error.message,
				);
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		expect(await duringEnd).toBe("Goal changes require a live run.");
		const events = run.trace.events;
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "run_ended", reason: "incomplete_plan", nextModule: "M1" });
		expect(ofType(events, "assistant_text").map((e) => e.text)).not.toContain("prompted again after the end");
	});

	it("a goal repair that fails closes the interrupted attempt as goal_revision, and the run goes on", async () => {
		const { run } = await midModule(
			"goal-fails-mid-module",
			{ goalReviews: [new Error("Repair provider unavailable")] },
			[call("start_module", { id: "M1" }), fauxAssistantMessage(fauxText("never while paused"))],
		);
		await expect(run.editGoal(GOAL_EDIT)).rejects.toThrow("Repair provider unavailable");
		let events = run.trace.events;
		const closed = ofType(events, "attempt_ended").filter((e) => e.attemptId === "M1.1");
		expect(closed).toHaveLength(1);
		expect(closed[0]).toMatchObject({ status: "abandoned", cause: "goal_revision", summary: GOAL_REVISION_SUMMARY });
		// the run is still live: it re-prompts and holds before M1 starts again
		await waitFor(events, run, (e) => e.type === "boundary_paused" && e.boundary === "before_start");
		expect(ofType(events, "run_ended")).toEqual([]);
		await run.stop();

		events = run.trace.events;
		expect(ofType(events, "attempt_ended").filter((e) => e.attemptId === "M1.1")).toHaveLength(1);
		const state = reduceTrace(events);
		expect(state.attempts["M1.1"]?.closedBy).toBe("goal_revision");
		// a goal repair's close is not the attempt the run ended in
		expect(endedInAttempt(state)).toBeUndefined();
	});

	it("a Stop while a redo after the end is set up ends the redo with its own run_ended", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "redo-stopped",
			runDir: join(root, "runs", "redo-stopped"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "draft" }),
					done("M1", "Draft written"),
					call("start_module", { id: "M2" }),
					done("M2", "Second step checked"),
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const first = run.trace.events.length;

		const redo = run.revise("M1.1", [], "again");
		const stop = run.stop();
		await Promise.all([redo, stop]);

		// the Stop came before the redo's snapshot and restore: nothing is invalidated or rewound (the code is kept)
		const after = run.trace.events.slice(first);
		expect(after.map((e) => e.type)).toEqual(expect.arrayContaining(["checkpoint", "audit", "run_ended"]));
		expect(after.map((e) => e.type)).not.toContain("attempts_invalidated");
		expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("draft");
		expect(ofType(run.trace.events, "run_ended").map((e) => `${e.status}:${e.reason}`)).toEqual([
			"completed:done",
			"aborted:stopped",
		]);
		expect(runEnds(run.trace.events)).toHaveLength(2);
		expect(reduceTrace(run.trace.events).status).toBe("aborted");
	});

	it("a prompt that throws ends the run with reason exception", async () => {
		const root = makeTask(cleanups);
		const factory = fauxFactory([call("plan_modules", PLAN)], cleanups);
		const run = await Run.create({
			runId: "prompt-throws",
			runDir: join(root, "runs", "prompt-throws"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
		const session = factory.sessions[0]?.session;
		if (session) session.prompt = () => Promise.reject(new Error("session closed"));
		run.start();
		await run.settled();
		expect(run.trace.events.slice(-3).map((e) => e.type)).toEqual(["checkpoint", "audit", "run_ended"]);
		expect(run.trace.events.at(-1)).toMatchObject({ status: "error", reason: "exception", error: "session closed" });
	});

	it("writes one run_ended per opening, also when two callers end the run at once", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "end-once",
			runDir: join(root, "runs", "end-once"),
			task: loadTask(join(root, "tasks", "toy")),
			pauseAfterPlan: true,
			createSession: fauxFactory([call("plan_modules", PLAN), fauxAssistantMessage(fauxText("never"))], cleanups),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused");
		// what H-shutdown's fallback and a Stop of an idle run will do: end the run from outside the prompt
		const ender = run as unknown as { endRun(): Promise<void> };
		await Promise.all([ender.endRun(), ender.endRun()]);
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		// the held prompt ends later: the run has already ended, so nothing more is written
		await run.stop();
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		expect(runEnds(run.trace.events)).toHaveLength(1);
		expect(ofType(run.trace.events, "audit")).toHaveLength(1);
	});
});
