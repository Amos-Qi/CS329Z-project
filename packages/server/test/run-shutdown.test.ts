/**
 * The host ending a run (Run.shutdown): no overseer Stop is recorded, run_ended says reason "shutdown" with the
 * host's words in `detail`, it finishes within its budget, and a run nothing ended in time still gets exactly
 * one run_ended. Faux model only (no network).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { displayStatus, reduceTrace, stoppedByYou, type TraceEvent } from "@vcm/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBenchmark } from "../src/benchmark.ts";
import { ApiError } from "../src/errors.ts";
import { Run } from "../src/run.ts";
import { loadTask } from "../src/tasks.ts";
import { call, type FauxPlanning, fauxFactory, makeTask, PLAN, untilAborted, waitFor } from "./helpers.ts";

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

/** The run_end checkpoints of a trace. */
const runEnds = (events: TraceEvent[]) => ofType(events, "checkpoint").filter((e) => e.checkpoint.kind === "run_end");

const REASON = "The server shut down (SIGTERM)";

/** A promise with its resolve. */
function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

describe("Run.shutdown", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (cleanups.length) cleanups.pop()?.();
	});

	/** A run on the toy task whose agent plans, starts M1, writes a.txt, then thinks until it is aborted. */
	async function midModule(runId: string, planning: FauxPlanning = {}) {
		const root = makeTask(cleanups);
		const thinking = untilAborted();
		const factory = fauxFactory(
			[
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("write", { path: "a.txt", content: "draft" }),
				thinking.step,
				fauxAssistantMessage(fauxText("never")),
			],
			cleanups,
			planning,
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

	/** A finished run (the agent ends without planning), settled. */
	async function finished(runId: string) {
		const root = makeTask(cleanups);
		const factory = fauxFactory([fauxAssistantMessage(fauxText("Done."))], cleanups);
		const run = await Run.create({
			runId,
			runDir: join(root, "runs", runId),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		return { run, factory };
	}

	it("ends a run held at after_plan: boundary_resumed(stop), audit, run_ended(shutdown), no Stop of yours", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "held-after-plan",
			runDir: join(root, "runs", "held-after-plan"),
			task: loadTask(join(root, "tasks", "toy")),
			pauseAfterPlan: true,
			createSession: fauxFactory(
				[call("plan_modules", PLAN), call("start_module", { id: "M1" }), fauxAssistantMessage(fauxText("never"))],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused");
		const paused = run.trace.events.findIndex((e) => e.type === "boundary_paused");

		expect(await run.shutdown(REASON, 4000)).toBe("ended");
		const events = run.trace.events;
		const after = events.slice(paused + 1);
		expect(after.find((e) => e.type === "boundary_resumed")).toMatchObject({ decision: "stop" });
		expect(events.at(-2)?.type).toBe("audit");
		expect(events.at(-1)).toEqual(
			expect.objectContaining({ type: "run_ended", status: "aborted", reason: "shutdown", detail: REASON }),
		);
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(runEnds(events)).toHaveLength(1);
		// no attempt was open, and nothing started after the hold
		expect(ofType(events, "attempt_started")).toEqual([]);

		const state = reduceTrace(events);
		expect(state.interventions.filter((i) => i.kind === "stop")).toEqual([]);
		expect(stoppedByYou(state)).toBe(false);
		expect(state.status).toBe("aborted");
		expect(state.endReason).toBe("shutdown");
		expect(state.endDetail).toBe(REASON);
		// the armed pause belonged to the run that ended
		expect(run.controlState()).toMatchObject({ pauseAtBoundary: false, pauseAfterPlan: false });

		// the run takes no message from now on
		const note = run.handle({ type: "note", runId: run.runId, text: "hi" });
		await expect(note).rejects.toBeInstanceOf(ApiError);
		await expect(note).rejects.toMatchObject({ status: 503, code: "shutting_down" });
		await expect(run.handle({ type: "stop", runId: run.runId })).rejects.toMatchObject({ status: 503 });
		expect(ofType(run.trace.events, "intervention")).toHaveLength(state.interventions.length);
	});

	it("ends a run mid-module: the open attempt closes as shutdown at the run_end checkpoint, shown stopped", async () => {
		const { run } = await midModule("shutdown-mid-module");
		expect(await run.shutdown(REASON)).toBe("ended");
		const events = run.trace.events;

		expect(events.slice(-4).map((e) => e.type)).toEqual(["checkpoint", "attempt_ended", "audit", "run_ended"]);
		const lastStart = events.findLastIndex((e) => e.type === "run_started");
		expect(ofType(events.slice(lastStart), "run_ended")).toHaveLength(1);
		const closed = ofType(events, "attempt_ended").at(-1);
		expect(closed).toMatchObject({ attemptId: "M1.1", status: "abandoned", cause: "shutdown" });
		expect(closed?.endCheckpoint).toBe(runEnds(events)[0]?.checkpoint.commit);
		expect(closed?.fileChanges?.map((c) => c.path)).toEqual(["a.txt"]);
		expect(events.at(-1)).toMatchObject({ status: "aborted", reason: "shutdown", detail: REASON });

		const state = reduceTrace(events);
		expect(Object.values(state.attempts).filter((a) => a.status === "running")).toEqual([]);
		expect(state.attempts["M1.1"]?.closedBy).toBe("shutdown");
		expect(displayStatus(state, "M1")).toBe("stopped");
		expect(stoppedByYou(state)).toBe(false);
	});

	it("returns already_ended for a finished run, writes nothing, and disposes once however often it is called", async () => {
		const { run, factory } = await finished("already-done");
		const count = run.trace.events.length;
		expect(await run.shutdown(REASON)).toBe("already_ended");
		expect(run.trace.events).toHaveLength(count);
		expect(run.trace.events.at(-1)).toMatchObject({ type: "run_ended", status: "completed" });
		// later calls give the first call's answer, and the run still refuses messages
		expect(await run.shutdown("another reason")).toBe("already_ended");
		await expect(run.handle({ type: "set_pause_at_boundary", runId: run.runId, value: true })).rejects.toMatchObject({
			code: "shutting_down",
		});

		const session = factory.sessions[0]?.session;
		if (!session) throw new Error("no session");
		const dispose = vi.spyOn(session, "dispose");
		run.dispose();
		run.dispose();
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	it("returns the same promise to every call", async () => {
		const { run } = await midModule("same-promise");
		const first = run.shutdown(REASON);
		expect(run.shutdown("The server shut down (SIGINT)")).toBe(first);
		await first;
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		expect(run.trace.events.at(-1)).toMatchObject({ detail: REASON });
	});

	it("ends a run whose abort hangs within its budget, without git, and writes one run_ended when the work resumes", async () => {
		const { run, factory } = await midModule("hung-abort");
		const session = factory.sessions[0]?.session;
		if (!session) throw new Error("no session");
		const realAbort = session.abort.bind(session);
		let release: (() => Promise<void>) | undefined;
		session.abort = () =>
			new Promise<void>((resolve) => {
				release = async () => {
					await realAbort();
					resolve();
				};
			});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const started = Date.now();
		expect(await run.shutdown(REASON, 200)).toBe("timed_out");
		expect(Date.now() - started).toBeLessThan(1000);
		const events = run.trace.events;
		expect(events.at(-1)).toEqual(
			expect.objectContaining({
				type: "run_ended",
				status: "aborted",
				reason: "shutdown",
				detail: `${REASON} (timed out)`,
			}),
		);
		// the attempt closed without an end state, and no audit or run_end snapshot was attempted
		expect(events.at(-2)).toMatchObject({
			type: "attempt_ended",
			attemptId: "M1.1",
			status: "abandoned",
			cause: "shutdown",
		});
		expect((events.at(-2) as Of<"attempt_ended">).endCheckpoint).toBeUndefined();
		expect(ofType(events, "audit")).toEqual([]);
		expect(runEnds(events)).toEqual([]);
		const state = reduceTrace(events);
		expect(state.endDetail).toBe(`${REASON} (timed out)`);
		expect(displayStatus(state, "M1")).toBe("stopped");

		// the hung work finishes after all: the run already ended, so nothing more is written
		const count = events.length;
		await release?.();
		await run.settled();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		expect(run.trace.events).toHaveLength(count);
	});

	it("ends a run whose run-end snapshot hangs, and the late snapshot adds nothing", async () => {
		const { run } = await midModule("hung-snapshot");
		const snapshot = run.checkpointer.snapshot.bind(run.checkpointer);
		const gate = deferred();
		run.checkpointer.snapshot = async (label) => {
			await gate.promise;
			return snapshot(label);
		};
		vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(await run.shutdown(REASON, 300)).toBe("timed_out");
		const count = run.trace.events.length;
		expect(run.trace.events.at(-1)).toMatchObject({ type: "run_ended", detail: `${REASON} (timed out)` });
		expect(ofType(run.trace.events, "attempt_ended").filter((e) => e.attemptId === "M1.1")).toHaveLength(1);

		gate.resolve();
		await run.settled();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const events = run.trace.events;
		expect(events).toHaveLength(count);
		expect(runEnds(events)).toEqual([]);
		expect(ofType(events, "audit")).toEqual([]);
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(ofType(events, "attempt_ended").filter((e) => e.attemptId === "M1.1")).toHaveLength(1);
	});

	it("ends a run whose audit hangs: the attempt keeps its run_end close, and the late audit adds nothing", async () => {
		const { run } = await midModule("hung-audit");
		const diff = run.checkpointer.diff.bind(run.checkpointer);
		const gate = deferred();
		// the attempt's own diff goes through; the audit's (after the attempt closed at run_end) waits
		run.checkpointer.diff = async (from, to) => {
			if (ofType(run.trace.events, "attempt_ended").length) await gate.promise;
			return diff(from, to);
		};

		// room for the run_end snapshot and the attempt's diff, which go through
		expect(await run.shutdown(REASON, 2000)).toBe("timed_out");
		const events = run.trace.events;
		expect(events.slice(-3).map((e) => e.type)).toEqual(["checkpoint", "attempt_ended", "run_ended"]);
		expect(events.at(-2)).toMatchObject({ attemptId: "M1.1", cause: "shutdown" });
		expect((events.at(-2) as Of<"attempt_ended">).endCheckpoint).toBe(runEnds(events)[0]?.checkpoint.commit);
		expect(events.at(-1)).toMatchObject({ status: "aborted", reason: "shutdown", detail: `${REASON} (timed out)` });
		const count = events.length;

		gate.resolve();
		await run.settled();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(run.trace.events).toHaveLength(count);
		expect(ofType(run.trace.events, "audit")).toEqual([]);
	});

	it("rewinds nothing when its budget runs out while a redo waits for the abort", async () => {
		const { run, factory } = await midModule("redo-hung-abort");
		const session = factory.sessions[0]?.session;
		if (!session) throw new Error("no session");
		const realAbort = session.abort.bind(session);
		const gate = deferred();
		session.abort = async () => {
			await gate.promise;
			await realAbort();
		};
		const restore = vi.spyOn(run.checkpointer, "restore");
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const redo = run.revise("M1.1", [], "again");
		expect(await run.shutdown(REASON, 200)).toBe("timed_out");
		const count = run.trace.events.length;
		expect(run.trace.events.at(-1)).toMatchObject({ type: "run_ended", detail: `${REASON} (timed out)` });

		// the abort finishes after all: the redo sees the run ended and neither rewinds nor prompts
		gate.resolve();
		await redo;
		await run.settled();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(restore).not.toHaveBeenCalled();
		expect(run.trace.events).toHaveLength(count);
		expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("draft");
	});

	it("ends a live run with nothing running (no prompt) itself, without '(timed out)'", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "idle-live",
			runDir: join(root, "runs", "idle-live"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory([fauxAssistantMessage(fauxText("never"))], cleanups),
		});
		// a trace that started but has no prompt behind it
		run.trace.append({
			type: "run_started",
			run: { runId: run.runId, taskId: "toy", model: run.model, workspace: run.workspace },
			prompt: run.prompt,
		});
		expect(await run.shutdown(REASON, 1000)).toBe("ended");
		expect(run.trace.events.map((e) => e.type)).toEqual(["run_started", "run_ended"]);
		expect(run.trace.events.at(-1)).toMatchObject({ status: "aborted", reason: "shutdown", detail: REASON });
	});

	it("ends a run during a redo's setup: no new prompt, aborted with the reason", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "redo-setup",
			runDir: join(root, "runs", "redo-setup"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", { rationale: "One step.", modules: [PLAN.modules[0]] }),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "draft" }),
					done("M1", "Draft written"),
					fauxAssistantMessage(fauxText("Done.")),
					// what the redo would prompt, if it got that far
					call("start_module", { id: "M1" }),
					fauxAssistantMessage(fauxText("Redone.")),
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const firstEnd = run.trace.events.length - 1;

		const restore = run.checkpointer.restore.bind(run.checkpointer);
		const entered = deferred();
		const gate = deferred();
		run.checkpointer.restore = async (commit) => {
			entered.resolve();
			await gate.promise;
			return restore(commit);
		};
		const redo = run.revise("M1.1", [], "again");
		await entered.promise;
		const shutdown = run.shutdown(REASON, 4000);
		// the redo is still setting up: the shutdown waits for it
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		gate.resolve();
		expect(await shutdown).toBe("ended");
		await redo;

		const events = run.trace.events;
		expect(ofType(events, "run_ended").map((e) => `${e.status}:${e.reason}`)).toEqual([
			"completed:done",
			"aborted:shutdown",
		]);
		expect(events.at(-1)).toMatchObject({ type: "run_ended", detail: REASON });
		expect(ofType(events.slice(firstEnd), "attempt_started")).toEqual([]);
		expect(reduceTrace(events).status).toBe("aborted");
	});

	it("ends a run during a goal repair: the interrupted attempt closes as shutdown, not goal_revision", async () => {
		let entered!: () => void;
		const reviewing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const { run } = await midModule("goal-repair-shutdown", {
			goalReviews: [
				(_prompt: string, signal: AbortSignal) =>
					new Promise((_resolve, reject) => {
						entered();
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			],
		});
		const repair = run.editGoal({
			planVersion: 1,
			nodeId: "M1",
			goal: "New draft",
			description: "New contract",
			input: [],
			output: [],
		});
		await reviewing;
		expect(await run.shutdown(REASON)).toBe("ended");
		await repair;

		const events = run.trace.events;
		const closes = ofType(events, "attempt_ended").filter((e) => e.attemptId === "M1.1");
		expect(closes).toHaveLength(1);
		expect(closes[0]).toMatchObject({ status: "abandoned", cause: "shutdown" });
		// the shutdown waited for the repair, whose end took the run_end snapshot and the audit (not the fallback)
		expect(runEnds(events)).toHaveLength(1);
		expect(closes[0]?.endCheckpoint).toBe(runEnds(events)[0]?.checkpoint.commit);
		expect(events.at(-2)?.type).toBe("audit");
		expect(ofType(events, "run_ended")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "run_ended", status: "aborted", reason: "shutdown", detail: REASON });
		expect(run.store.currentPlan?.version).toBe(1);
		expect(stoppedByYou(reduceTrace(events))).toBe(false);
	});

	it("still waits for a goal repair after a second goal change was refused", async () => {
		let entered!: () => void;
		const reviewing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const { run } = await midModule("goal-repair-refused", {
			goalReviews: [
				(_prompt: string, signal: AbortSignal) =>
					new Promise((_resolve, reject) => {
						entered();
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			],
		});
		const edit = {
			planVersion: 1,
			nodeId: "M1",
			goal: "New draft",
			description: "New contract",
			input: [],
			output: [],
		};
		const repair = run.editGoal(edit);
		await reviewing;
		// another tab's goal change is refused while the repair runs: it must not hide the repair from the shutdown
		await expect(run.editGoal(edit)).rejects.toThrow(/already in progress/);
		expect(await run.shutdown(REASON)).toBe("ended");
		await repair;

		const events = run.trace.events;
		expect(events.slice(-4).map((e) => e.type)).toEqual(["checkpoint", "attempt_ended", "audit", "run_ended"]);
		const close = ofType(events, "attempt_ended").find((e) => e.attemptId === "M1.1");
		expect(close).toMatchObject({ cause: "shutdown" });
		expect(close?.endCheckpoint).toBe(runEnds(events)[0]?.checkpoint.commit);
		expect(events.at(-1)).toMatchObject({ type: "run_ended", detail: REASON });
	});

	it("still waits for a redo's setup after a second redo was refused", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "redo-refused",
			runDir: join(root, "runs", "redo-refused"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", { rationale: "One step.", modules: [PLAN.modules[0]] }),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "draft" }),
					done("M1", "Draft written"),
					fauxAssistantMessage(fauxText("Done.")),
					call("start_module", { id: "M1" }),
					fauxAssistantMessage(fauxText("Redone.")),
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();

		const restore = run.checkpointer.restore.bind(run.checkpointer);
		const entered = deferred();
		const gate = deferred();
		run.checkpointer.restore = async (commit) => {
			entered.resolve();
			await gate.promise;
			return restore(commit);
		};
		const redo = run.revise("M1.1", [], "again");
		await entered.promise;
		await expect(run.revise("M1.1", [], "again")).rejects.toThrow();
		const shutdown = run.shutdown(REASON, 4000);
		await new Promise((resolve) => setTimeout(resolve, 20));
		// the redo is still rewinding: nothing may end the run under it
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		gate.resolve();
		expect(await shutdown).toBe("ended");
		await redo;

		const events = run.trace.events;
		expect(ofType(events, "run_ended").map((e) => `${e.status}:${e.reason}`)).toEqual([
			"completed:done",
			"aborted:shutdown",
		]);
		expect(events.at(-2)?.type).toBe("audit");
	});
});

describe("benchmark interrupts", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("end the run as the host: no Stop of yours, and run_ended names the time limit", async () => {
		const root = makeTask(cleanups);
		const workspace = join(root, "repository");
		mkdirSync(workspace);
		execFileSync("git", ["init", "--quiet", workspace]);
		writeFileSync(join(workspace, "original.txt"), "old\n");
		execFileSync("git", ["-C", workspace, "add", "."]);
		execFileSync("git", [
			"-C",
			workspace,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			"commit",
			"-qm",
			"base",
		]);
		const thinking = untilAborted();
		const abort = new AbortController();
		const outputDir = join(root, "logs");
		const benchmark = runBenchmark({
			workspace,
			outputDir,
			instruction: "Fix the bug.",
			signal: abort.signal,
			createSession: fauxFactory(
				[
					call("plan_modules", { goal: "Fix the bug.", rationale: "One fix" }),
					call("start_module", { id: "M1" }),
					thinking.step,
				],
				cleanups,
			),
		});
		await thinking.called;
		abort.abort(new Error("Benchmark time limit reached"));
		const summary = await benchmark;
		expect(summary.status).toBe("aborted");
		const events = readFileSync(join(outputDir, "trace.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TraceEvent);
		expect(events.at(-1)).toMatchObject({
			type: "run_ended",
			status: "aborted",
			reason: "shutdown",
			detail: "Benchmark time limit reached",
		});
		const state = reduceTrace(events);
		expect(stoppedByYou(state)).toBe(false);
		expect(state.attempts["M1.1"]?.closedBy).toBe("shutdown");
	});
});
