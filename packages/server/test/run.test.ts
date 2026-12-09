import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseStep, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { DEFAULT_LEAF } from "@vcm/extension/testing";
import {
	type CheckpointKind,
	computeFlags,
	displayStatus,
	incompletePlanError,
	isPlaceholderEvidence,
	queuedNotes,
	reduceTrace,
	type TraceEvent,
} from "@vcm/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_TASK, demoSessionFactory } from "../src/demo-agent.ts";
import { Run } from "../src/run.ts";
import { loadTask } from "../src/tasks.ts";
import { call, done, fauxFactory, makeTask, PLAN, toolCall, untilAborted, waitFor } from "./helpers.ts";

type Of<K extends TraceEvent["type"]> = Extract<TraceEvent, { type: K }>;
const ofType = <K extends TraceEvent["type"]>(events: TraceEvent[], type: K): Of<K>[] =>
	events.filter((e): e is Of<K> => e.type === type);

/** The checkpoint events of one kind (run_end, before_redo, before_goal_repair; boundary ones have none). */
const checkpointsOf = (events: TraceEvent[], kind: CheckpointKind) =>
	ofType(events, "checkpoint").filter((e) => e.checkpoint.kind === kind);

/** The paths of a list of file changes, sorted. */
const paths = (changes: { path: string }[] | undefined) => (changes ?? []).map((c) => c.path).sort();

describe("Run", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("continues after plan review with tracked modules and blocks shell work before start_module", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "tracked-continue",
			runDir: join(root, "runs", "tracked-continue"),
			task: loadTask(join(root, "tasks", "toy")),
			pauseAfterPlan: true,
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("bash", { command: "echo untracked > stray.txt" }),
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
		await waitFor(run.trace.events, run, (event) => event.type === "boundary_paused");
		expect(existsSync(join(run.workspace, "a.txt"))).toBe(false);
		await run.handle({ type: "resume", runId: run.runId, boundaryId: run.gate.current!.boundaryId });
		await waitFor(run.trace.events, run, (event) => event.type === "run_ended");
		await run.settled();
		const state = reduceTrace(run.trace.events);
		expect(state.status).toBe("completed");
		expect(state.attemptOrder).toEqual(["M1.1", "M2.1"]);
		expect(existsSync(join(run.workspace, "stray.txt"))).toBe(false);
		expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("draft");
		expect(readFileSync(join(run.workspace, "b.txt"), "utf8")).toBe("finished");
	});

	it.each(["unstarted", "active", "failed"])(
		"does not report an %s plan as completed when the model stops",
		async (mode) => {
			const root = makeTask(cleanups);
			const steps: FauxResponseStep[] = [call("plan_modules", PLAN)];
			if (mode !== "unstarted") steps.push(call("start_module", { id: "M1" }));
			if (mode === "failed")
				steps.push(call("finish_module", { id: "M1", status: "failed", summary: "Unable to implement" }));
			steps.push(...Array.from({ length: 3 }, () => fauxAssistantMessage(fauxText("Finished."))));
			const factory = fauxFactory(steps, cleanups);
			const run = await Run.create({
				runId: `unfinished-${mode}`,
				runDir: join(root, "runs", `unfinished-${mode}`),
				task: loadTask(join(root, "tasks", "toy")),
				createSession: factory,
			});
			run.start();
			await waitFor(run.trace.events, run, (event) => event.type === "run_ended");
			await run.settled();
			const state = reduceTrace(run.trace.events);
			// Initial request plus exactly two recovery turns, then the existing incomplete-plan error.
			expect(factory.sessions[0]!.session.messages.filter((m) => m.role === "user")).toHaveLength(3);
			expect(state.status).toBe("error");
			expect(state.error).toContain("Next unfinished module: M1");
			// the wording since #17, built from the protocol constant (older readers parse it)
			expect(state.error).toBe(incompletePlanError("M1"));
			const ended = run.trace.events.at(-1);
			expect(ended).toMatchObject({ type: "run_ended", reason: "incomplete_plan", nextModule: "M1" });
			const closes = run.trace.events.filter((e) => e.type === "attempt_ended" && e.status === "abandoned");
			if (mode === "active") {
				// the agent ended its turn with M1 open: closed as unfinished, shown unverified and flagged
				expect(closes).toEqual([expect.objectContaining({ attemptId: "M1.1", cause: "unfinished" })]);
				expect(displayStatus(state, "M1")).toBe("unverified");
				expect(computeFlags(state).find((f) => f.id === "unverified:M1.1")?.text).toBe(
					"M1 was never finished (no finish_module)",
				);
			} else {
				expect(closes).toEqual([]);
				expect(displayStatus(state, "M1")).toBe(mode === "failed" ? "failed" : "pending");
			}
			expect(Object.values(state.attempts).some((a) => a.status === "running")).toBe(false);
		},
	);

	it.each([false, true])("recovers an early final answer with an active module: %s", async (active) => {
		const root = makeTask(cleanups);
		const steps = [call("plan_modules", PLAN)];
		if (active) steps.push(call("start_module", { id: "M1" }));
		steps.push(fauxAssistantMessage(fauxText("Done too early.")));
		if (!active) steps.push(call("start_module", { id: "M1" }));
		steps.push(
			call("write", { path: "a.txt", content: "draft" }),
			done("M1", "Draft written"),
			fauxAssistantMessage(fauxText("Only the draft is done.")),
			call("start_module", { id: "M2" }),
			call("write", { path: "b.txt", content: "finished" }),
			done("M2", "Finished"),
			fauxAssistantMessage(fauxText("All done.")),
		);
		const factory = fauxFactory(steps, cleanups);
		const run = await Run.create({
			runId: `recover-${active}`,
			runDir: join(root, "runs", `recover-${active}`),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
		run.start();
		await run.settled();
		const state = reduceTrace(run.trace.events);
		expect(state.status).toBe("completed");
		expect(state.attemptOrder).toEqual(["M1.1", "M2.1"]);
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		expect(ofType(run.trace.events, "attempt_ended").map((e) => e.status)).toEqual(["completed", "completed"]);
		const prompts = factory.sessions[0]!.session.messages.filter((m) => m.role === "user");
		expect(prompts).toHaveLength(3);
		expect(JSON.stringify(prompts[1])).toContain("Continue with module M1");
		expect(JSON.stringify(prompts[1])).toContain(active ? "already active" : "Call start_module");
		expect(JSON.stringify(prompts[2])).toContain("Continue with module M2");
		expect(readFileSync(join(run.workspace, "b.txt"), "utf8")).toBe("finished");
	});

	it("honors Stop during an incomplete-plan recovery without another recovery turn", async () => {
		const root = makeTask(cleanups);
		const thinking = untilAborted();
		const factory = fauxFactory(
			[call("plan_modules", PLAN), fauxAssistantMessage(fauxText("Done too early.")), thinking.step],
			cleanups,
		);
		const run = await Run.create({
			runId: "stop-recovery",
			runDir: join(root, "runs", "stop-recovery"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
		run.start();
		await thinking.called;
		await run.stop();
		await run.settled();
		expect(run.trace.events.at(-1)).toMatchObject({ type: "run_ended", status: "aborted", reason: "stopped" });
		expect(factory.sessions[0]!.session.messages.filter((m) => m.role === "user")).toHaveLength(2);
	});

	it("repairs a goal at the review pause, retains files and pauses before the revised workflow starts", async () => {
		const root = makeTask(cleanups);
		const spec = (goal: string) => ({ goal, description: goal, input: [], output: [goal] });
		const run = await Run.create({
			runId: "goal-repair",
			runDir: join(root, "runs", "goal-repair"),
			task: loadTask(join(root, "tasks", "toy")),
			pauseAfterPlan: true,
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1.1" }),
					fauxAssistantMessage(fauxText("never while paused")),
				],
				cleanups,
				{
					planDecisions: [
						DEFAULT_LEAF,
						DEFAULT_LEAF,
						{ splittable: true, children: [spec("Write a.txt"), spec("Write c.txt")] },
						DEFAULT_LEAF,
						DEFAULT_LEAF,
					],
				},
			),
		});
		run.start();
		await waitFor(
			run.trace.events,
			run,
			(event) => event.type === "boundary_paused" && event.boundary === "after_plan",
		);
		writeFileSync(join(run.workspace, "keep.txt"), "retain unrelated work");
		await run.handle({
			type: "edit_goal",
			runId: run.runId,
			edit: {
				planVersion: 1,
				nodeId: "M1",
				goal: "Write two draft files",
				description: "Write a.txt and c.txt",
				input: [],
				output: ["a.txt", "c.txt"],
			},
		});
		await waitFor(
			run.trace.events,
			run,
			(event) => event.type === "boundary_paused" && event.boundary === "before_start",
		);
		const state = reduceTrace(run.trace.events);
		expect(state.plans.at(-1)?.tree?.children[0]?.goal).toBe("Write two draft files");
		expect(state.plans.at(-1)?.moduleOrder).toEqual(["M1.1", "M1.2", "M2"]);
		expect(state.modules.M2?.latest.dependsOn).toEqual(["M1.1", "M1.2"]);
		expect(readFileSync(join(run.workspace, "keep.txt"), "utf8")).toBe("retain unrelated work");
		expect(state.attemptOrder).toEqual([]);
		expect(run.controlState().busy).toBe(false);
		await expect(
			run.editGoal({ planVersion: 1, nodeId: "M1", goal: "stale", description: "", input: [], output: [] }),
		).rejects.toThrow("plan changed");
		await run.stop();
	});

	it("keeps the old plan and returns to review when a goal repair fails", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "goal-failure",
			runDir: join(root, "runs", "goal-failure"),
			task: loadTask(join(root, "tasks", "toy")),
			pauseAfterPlan: true,
			createSession: fauxFactory([call("plan_modules", PLAN), call("start_module", { id: "M1" })], cleanups, {
				goalReviews: [new Error("Repair provider unavailable")],
			}),
		});
		run.start();
		await waitFor(
			run.trace.events,
			run,
			(event) => event.type === "boundary_paused" && event.boundary === "after_plan",
		);
		await expect(
			run.editGoal({
				planVersion: 1,
				nodeId: "M1",
				goal: "New draft",
				description: "New contract",
				input: [],
				output: [],
			}),
		).rejects.toThrow("Repair provider unavailable");
		await waitFor(
			run.trace.events,
			run,
			(event) => event.type === "boundary_paused" && event.boundary === "before_start",
		);
		expect(run.store.currentPlan?.version).toBe(1);
		expect(run.controlState().busy).toBe(false);
		await run.stop();
	});

	it("stops an in-flight goal repair without committing a partial plan", async () => {
		const root = makeTask(cleanups);
		let entered!: () => void;
		const reviewing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const run = await Run.create({
			runId: "goal-stop",
			runDir: join(root, "runs", "goal-stop"),
			task: loadTask(join(root, "tasks", "toy")),
			pauseAfterPlan: true,
			createSession: fauxFactory([call("plan_modules", PLAN)], cleanups, {
				goalReviews: [
					(_prompt: string, signal: AbortSignal) =>
						new Promise((_resolve, reject) => {
							entered();
							signal.addEventListener("abort", () => reject(signal.reason), { once: true });
						}),
				],
			}),
		});
		run.start();
		await waitFor(
			run.trace.events,
			run,
			(event) => event.type === "boundary_paused" && event.boundary === "after_plan",
		);
		const repair = run.editGoal({
			planVersion: 1,
			nodeId: "M1",
			goal: "New draft",
			description: "New contract",
			input: [],
			output: [],
		});
		await reviewing;
		await run.stop();
		await repair;
		expect(run.store.currentPlan?.version).toBe(1);
		expect(reduceTrace(run.trace.events).status).toBe("aborted");
		expect(run.trace.events.filter((event) => event.type === "run_ended")).toHaveLength(1);
	});

	it("revises a finished module: rewinds conversation and workspace, then re-runs with the edit", async () => {
		const root = makeTask(cleanups);
		let contextAfterRewind = "";
		const responses: FauxResponseStep[] = [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			call("write", { path: "junk.txt", content: "junk" }),
			done("M1", "Wrote v1."),
			call("start_module", { id: "M2" }), // the overseer revises M1 here
			// after the rewind:
			(context) => {
				contextAfterRewind = JSON.stringify(context.messages);
				return call("start_module", { id: "M1" });
			},
			call("write", { path: "a.txt", content: "v2" }),
			done("M1", "Wrote v2."),
			call("start_module", { id: "M2" }),
			call("write", { path: "b.txt", content: "done" }),
			done("M2", "Wrote b."),
			fauxAssistantMessage(fauxText("Finished.")),
		];
		const run = await Run.create({
			runId: "test-run",
			runDir: join(root, "runs", "test-run"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(responses, cleanups),
		});
		const events = run.trace.events;

		run.gate.pauseAtBoundary = true;
		let revised = false;
		run.onControl((state) => {
			const pending = state.pending;
			if (!pending) return;
			setTimeout(() => {
				if (!revised && pending.boundary === "before_start" && pending.moduleId === "M2") {
					revised = true;
					run.gate.pauseAtBoundary = false;
					void run.revise(
						"M1.1",
						[{ moduleId: "M1", changes: { instructions: "Write a.txt with v2" } }],
						"v1 was wrong",
					);
				} else {
					run.gate.pauseAtBoundary = !revised; // the pause is one-shot: re-arm it to hold at every boundary
					// the redo notifies control (busy) before it releases this boundary: a Continue then is refused as
					// busy, so continue only a boundary the agent still waits at
					if (run.controlState().pending?.boundaryId === pending.boundaryId)
						void run.handle({ type: "resume", runId: run.runId, boundaryId: pending.boundaryId });
				}
			}, 0);
		});

		run.start();
		await waitFor(events, run, (e) => e.type === "run_ended");
		await run.settled();

		const ws = run.workspace;
		expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("v2");
		expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("done");
		expect(existsSync(join(ws, "junk.txt"))).toBe(false); // discarded by the workspace restore

		// the redo snapshotted the workspace before restoring it: the discarded work stays inspectable
		const pres = checkpointsOf(events, "before_redo");
		expect(pres).toHaveLength(1);
		const pre = pres[0]!;
		expect(pre.checkpoint.attemptId).toBe("M1.1");
		const invalidated = events.filter((e) => e.type === "attempts_invalidated");
		expect(invalidated).toHaveLength(1);
		expect(invalidated[0]!.seq).toBeGreaterThan(pre.seq);
		expect(invalidated[0]).toMatchObject({ cause: "redo", checkpoint: pre.checkpoint.commit });
		// held at M2's before_start, nothing was running: no end state to record
		expect(invalidated[0]).not.toHaveProperty("ends");
		const m11 = reduceTrace(events).attempts["M1.1"];
		const discarded = await run.checkpointer.diff(m11?.startCheckpoint as string, pre.checkpoint.commit);
		expect(discarded.map((c) => c.path)).toEqual(expect.arrayContaining(["a.txt", "junk.txt"]));

		// The model's context after the rewind ends before the first start_module(M1) call.
		expect(contextAfterRewind).toContain("Plan v1 recorded");
		expect(contextAfterRewind).toContain("I revised module M1");
		expect(contextAfterRewind).not.toContain("Started M1.1");
		expect(contextAfterRewind).not.toContain("junk");

		const state = reduceTrace(events);
		expect(state.attemptOrder).toEqual(["M1.1", "M1.2", "M2.1"]);
		expect(state.attempts["M1.1"]?.status).toBe("invalidated");
		expect(state.attempts["M1.2"]?.status).toBe("completed");
		expect(state.attempts["M1.2"]?.moduleVersion).toBe(2);
		expect(state.modules.M1?.latest.author).toBe("user");
		expect(state.status).toBe("completed");
		expect(state.interventions.map((i) => i.kind)).toContain("revise");
		expect(events.filter((e) => e.type === "run_ended")).toHaveLength(1);

		// The audit sees every raw tool execution in the trace.
		expect(state.audit?.missingActions).toEqual([]);
		expect(state.audit?.unassignedActions).toBe(0);
	});

	it("a redo of the running module records the cut attempt's end state", async () => {
		const root = makeTask(cleanups);
		const thinking = untilAborted();
		const run = await Run.create({
			runId: "redo-running",
			runDir: join(root, "runs", "redo-running"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "v1" }),
					call("bash", { command: "echo y > c.txt" }),
					thinking.step, // the overseer redoes M1 here, while it runs
					// after the rewind:
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "v2" }),
					done("M1", "Wrote v2."),
					call("start_module", { id: "M2" }),
					call("write", { path: "b.txt", content: "done" }),
					done("M2", "Wrote b."),
					fauxAssistantMessage(fauxText("Finished.")),
				],
				cleanups,
			),
		});
		run.start();
		await thinking.called;
		await run.revise("M1.1", [], "x");
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();

		const events = run.trace.events;
		const [pre] = checkpointsOf(events, "before_redo");
		const [invalidated] = ofType(events, "attempts_invalidated");
		expect(pre?.checkpoint.attemptId).toBe("M1.1");
		expect(invalidated?.seq).toBeGreaterThan(pre?.seq ?? Infinity);
		expect(invalidated).toMatchObject({ attemptIds: ["M1.1"], cause: "redo", checkpoint: pre?.checkpoint.commit });
		// the attempt that was running ends at the pre-redo snapshot, with its bash change
		expect(invalidated?.ends?.map((e) => [e.attemptId, e.endCheckpoint, paths(e.fileChanges)])).toEqual([
			["M1.1", pre?.checkpoint.commit, ["a.txt", "c.txt"]],
		]);
		const state = reduceTrace(events);
		expect(state.attempts["M1.1"]).toMatchObject({ status: "invalidated", endCheckpoint: pre?.checkpoint.commit });
		expect(paths(state.attempts["M1.1"]?.fileChanges)).toEqual(["a.txt", "c.txt"]);
		expect(ofType(events, "attempt_ended").map((e) => e.attemptId)).not.toContain("M1.1");
		// the redo went on and completed; the restore removed the cut attempt's files
		expect(existsSync(join(run.workspace, "c.txt"))).toBe(false);
		expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("v2");
		expect(state.attemptOrder).toEqual(["M1.1", "M1.2", "M2.1"]);
		expect(state.status).toBe("completed");
		expect(ofType(events, "run_ended")).toHaveLength(1);
	});

	it.each(["applied", "failed"] as const)(
		"a goal repair mid-module snapshots first and records the interrupted attempt (%s)",
		async (outcome) => {
			const root = makeTask(cleanups);
			const thinking = untilAborted();
			const run = await Run.create({
				runId: `goal-mid-${outcome}`,
				runDir: join(root, "runs", `goal-mid-${outcome}`),
				task: loadTask(join(root, "tasks", "toy")),
				createSession: fauxFactory(
					[
						call("plan_modules", PLAN),
						call("start_module", { id: "M1" }),
						call("write", { path: "a.txt", content: "v1" }),
						thinking.step, // the overseer changes M1's goal here
						// the prompt after the repair (or its failure); the repair arms a pause, so this holds
						call("start_module", { id: "M1" }),
						fauxAssistantMessage(fauxText("never while paused")),
					],
					cleanups,
					outcome === "failed" ? { goalReviews: [new Error("Repair provider unavailable")] } : {},
				),
			});
			run.start();
			await thinking.called;
			const repair = run.editGoal({
				planVersion: 1,
				nodeId: "M1",
				goal: "Write a better draft",
				description: "Write a.txt, better",
				input: [],
				output: ["a.txt"],
			});
			if (outcome === "failed") await expect(repair).rejects.toThrow("Repair provider unavailable");
			else await repair;
			await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "before_start");

			const events = run.trace.events;
			const pres = checkpointsOf(events, "before_goal_repair");
			expect(pres).toHaveLength(1);
			const pre = pres[0]!;
			expect(pre.checkpoint.attemptId).toBe("M1.1");
			const state = reduceTrace(events);
			if (outcome === "applied") {
				const invalidated = ofType(events, "attempts_invalidated");
				expect(invalidated).toHaveLength(1);
				expect(invalidated[0]!.seq).toBeGreaterThan(pre.seq);
				expect(invalidated[0]).toMatchObject({ cause: "goal_edit", checkpoint: pre.checkpoint.commit });
				expect(invalidated[0]!.ends?.map((e) => [e.attemptId, e.endCheckpoint, paths(e.fileChanges)])).toEqual([
					["M1.1", pre.checkpoint.commit, ["a.txt"]],
				]);
				expect(state.attempts["M1.1"]).toMatchObject({ status: "invalidated", invalidatedBy: "goal_edit" });
				expect(ofType(events, "attempt_ended").map((e) => e.attemptId)).not.toContain("M1.1");
			} else {
				expect(ofType(events, "attempts_invalidated")).toEqual([]);
				const closed = ofType(events, "attempt_ended").filter((e) => e.attemptId === "M1.1");
				expect(closed).toHaveLength(1);
				expect(closed[0]).toMatchObject({
					status: "abandoned",
					cause: "goal_revision",
					endCheckpoint: pre.checkpoint.commit,
				});
				expect(closed[0]!.seq).toBeGreaterThan(pre.seq);
				expect(paths(closed[0]!.fileChanges)).toEqual(["a.txt"]);
				expect(state.attempts["M1.1"]?.closedBy).toBe("goal_revision");
			}
			// the files stay either way
			expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("v1");
			await run.stop();
		},
	);

	it("a failed pre-redo snapshot ends the run as an error instead of leaving it idle", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "redo-snapshot-fails",
			runDir: join(root, "runs", "redo-snapshot-fails"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "v1" }),
					done("M1", "Wrote v1."), // holds at after_finish:M1
					fauxAssistantMessage(fauxText("never")),
				],
				cleanups,
			),
		});
		run.trace.subscribe((e) => {
			if (e.type === "attempt_started") run.gate.pauseAtBoundary = true;
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused");
		const snapshot = run.checkpointer.snapshot.bind(run.checkpointer);
		run.checkpointer.snapshot = async (label: string) => {
			if (label.startsWith("before_redo")) throw new Error("git is broken");
			return snapshot(label);
		};

		await expect(run.revise("M1.1", [], "again")).rejects.toThrow("git is broken");
		const events = run.trace.events;
		const ended = ofType(events, "run_ended");
		expect(ended).toHaveLength(1);
		expect(ended[0]).toMatchObject({ status: "error", reason: "exception", error: "Redo failed: git is broken" });
		// nothing was invalidated or rewound
		expect(ofType(events, "attempts_invalidated")).toEqual([]);
		expect(readFileSync(join(run.workspace, "a.txt"), "utf8")).toBe("v1");
		expect(run.controlState().busy).toBe(false);
		expect(run.controlState().busyReason).toBeUndefined();
		await run.settled();
		expect(ofType(run.trace.events, "run_ended")).toHaveLength(1);
		expect(reduceTrace(run.trace.events).status).toBe("error");
	});

	it("a task .gitignore does not hide the agent's files", async () => {
		const root = makeTask(cleanups, { ".gitignore": "out/\n" });
		const report = {
			rationale: "Write and review the report.",
			modules: [
				{ title: "Report", purpose: "Write a report", instructions: "Write out/r.txt" },
				{ title: "Review", purpose: "Review the report", instructions: "Review output", dependsOn: ["Report"] },
			],
		};
		const factory = fauxFactory(
			[
				call("plan_modules", report),
				call("start_module", { id: "M1" }),
				call("bash", { command: "mkdir -p out && echo x > out/r.txt" }),
				done("M1", "Wrote the report."),
				call("start_module", { id: "M2" }),
				done("M2", "Reviewed."),
				fauxAssistantMessage(fauxText("Done.")),
				// the redo: M1 again, without the report
				call("start_module", { id: "M1" }),
				done("M1", "Nothing to write."),
				call("start_module", { id: "M2" }),
				done("M2", "Reviewed again."),
				fauxAssistantMessage(fauxText("Done.")),
			],
			cleanups,
		);
		const run = await Run.create({
			runId: "gitignored",
			runDir: join(root, "runs", "gitignored"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const report1 = join(run.workspace, "out", "r.txt");
		expect(existsSync(report1)).toBe(true);
		let state = reduceTrace(run.trace.events);
		expect(state.attempts["M1.1"]?.fileChanges?.map((c) => c.path)).toContain("out/r.txt");
		expect(computeFlags(state).map((f) => f.id)).toContain("command_change:M1.1:out/r.txt");

		await run.revise("M1.1", [{ moduleId: "M1", changes: { instructions: "Write nothing" } }], "No report needed");
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended" && e.seq > state.lastSeq);
		await run.settled();
		state = reduceTrace(run.trace.events);
		expect(state.attemptOrder.filter((id) => id.startsWith("M1."))).toEqual(["M1.1", "M1.2"]);
		expect(existsSync(report1)).toBe(false); // restored away although .gitignore hides out/
		expect(readFileSync(join(run.workspace, ".gitignore"), "utf8")).toBe("out/\n");
		// fauxFactory keeps the session it created
		expect(factory.sessions).toHaveLength(1);
		expect(JSON.stringify(factory.sessions[0]?.session.messages)).toContain("No report needed");
	});

	it("records a stop as an aborted run", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "stop-run",
			runDir: join(root, "runs", "stop-run"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory([call("plan_modules", PLAN), fauxAssistantMessage(fauxText("never"))], cleanups),
			pauseAfterPlan: true,
		});
		run.onControl((state) => {
			if (state.pending) setTimeout(() => void run.stop(), 0);
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		const state = reduceTrace(run.trace.events);
		expect(state.status).toBe("aborted");
		expect(state.interventions.map((i) => i.kind)).toEqual(["stop"]);
		// held after the plan, nothing open: a run_end checkpoint without an attempt, then the audit and the end
		expect(run.trace.events.slice(-3).map((e) => e.type)).toEqual(["checkpoint", "audit", "run_ended"]);
		const end = run.trace.events.at(-3);
		expect(end?.type === "checkpoint" && end.checkpoint).toMatchObject({ kind: "run_end", attemptId: undefined });
		expect(run.trace.events.at(-1)).toMatchObject({ status: "aborted", reason: "stopped" });
	});

	// stop() aborts the session itself, so this guards the server path; the extension's own handling of
	// a stopped batch (for hosts that do not abort) is tested in packages/extension/test/modules.test.ts
	it("does not run the other tool calls of a batch stopped at a boundary", async () => {
		const root = makeTask(cleanups);
		const run = await Run.create({
			runId: "stop-batch",
			runDir: join(root, "runs", "stop-batch"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: fauxFactory(
				[
					fauxAssistantMessage(
						[toolCall("plan_modules", PLAN), toolCall("write", { path: "late.txt", content: "x" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage(fauxText("never")),
				],
				cleanups,
			),
			pauseAfterPlan: true,
		});
		run.onControl((state) => {
			if (state.pending) setTimeout(() => void run.stop(), 0);
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		expect(existsSync(join(run.workspace, "late.txt"))).toBe(false);
	});
});

describe("Run interventions", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	function toyTask(): { root: string; task: ReturnType<typeof loadTask> } {
		const root = makeTask(cleanups);
		return { root, task: loadTask(join(root, "tasks", "toy")) };
	}

	it("delivers a note with steer and records when it reached the agent", async () => {
		const { root, task } = toyTask();
		let contextAfterNote = "";
		const run = await Run.create({
			runId: "note-run",
			runDir: join(root, "runs", "note-run"),
			task,
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "v1" }),
					(context) => {
						contextAfterNote = JSON.stringify(context.messages);
						return done("M1", "Wrote v1.");
					},
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		const errors: string[] = [];
		run.trace.subscribe((event) => {
			if (event.type === "action_started" && event.action.tool === "write") {
				run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." }).catch((e) => errors.push(String(e)));
				run.handle({ type: "note", runId: run.runId, text: "x", moduleId: "M2" }).catch((e) => errors.push(String(e)));
			}
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		expect(contextAfterNote).toContain("[Overseer] Note: Keep a.txt short.");
		expect(errors.join()).toContain("M2 is not running");
		const state = reduceTrace(run.trace.events);
		const note = state.interventions.find((i) => i.kind === "note");
		expect(note?.note).toBe("Keep a.txt short.");
		expect(note?.deliveredAt).toBeTypeOf("number");
		expect(queuedNotes(state)).toEqual([]);
	});

	it("a note sent with Continue into a start_module that fails is steered, not held until the run ends", async () => {
		const { root, task } = toyTask();
		const contexts: string[] = [];
		const created: { run?: Run } = {};
		const run = await Run.create({
			runId: "note-resume-error",
			runDir: join(root, "runs", "note-resume-error"),
			task,
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("write", { path: "a.txt", content: "v1" }),
					done("M1", "Wrote v1."),
					() => {
						// holds at before_start:M2 only
						if (created.run) created.run.gate.pauseAtBoundary = true;
						return call("start_module", { id: "M2" });
					},
					// start_module failed after the hold: the agent tries again, the note steered into its context
					(context) => {
						contexts.push(JSON.stringify(context.messages));
						return call("start_module", { id: "M2" });
					},
					call("write", { path: "b.txt", content: "done" }),
					done("M2", "Wrote b."),
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		created.run = run;
		run.start();
		const held = (e: TraceEvent) =>
			e.type === "boundary_paused" && e.boundary === "before_start" && e.moduleId === "M2";
		await waitFor(run.trace.events, run, held);
		const paused = run.trace.events.findLast(held);
		// start_module's snapshot (after the hold) fails once: its result is an error that does not carry the note
		const snapshot = run.checkpointer.snapshot.bind(run.checkpointer);
		let fail = true;
		run.checkpointer.snapshot = async (label: string) => {
			if (fail && label.startsWith("before_start")) {
				fail = false;
				throw new Error("disk full");
			}
			return snapshot(label);
		};
		await run.handle({
			type: "resume",
			runId: run.runId,
			boundaryId: paused?.type === "boundary_paused" ? paused.boundaryId : "",
			note: "Use tabs, not spaces.",
		});
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();

		const events = run.trace.events;
		const state = reduceTrace(events);
		const note = state.interventions.find((i) => i.kind === "note");
		expect(note?.deliveredVia).toBe("steer");
		expect(ofType(events, "intervention_delivered")).toHaveLength(1);
		expect(ofType(events, "intervention_dropped")).toEqual([]);
		expect(contexts[0]).toContain("[Overseer] Note: Use tabs, not spaces.");
		expect(contexts[0]).toContain("disk full");
		expect(state.status).toBe("completed");
	});

	it("holds once at the next boundary when a pause is armed", async () => {
		const { root, task } = toyTask();
		const run = await Run.create({
			runId: "pause-run",
			runDir: join(root, "runs", "pause-run"),
			task,
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					done("M1", "x"),
					call("start_module", { id: "M2" }),
					done("M2", "y"),
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		run.trace.subscribe((event) => {
			if (event.type === "attempt_started" && event.attempt.attemptId === "M1.1") {
				void run.handle({ type: "set_pause_at_boundary", runId: run.runId, value: true });
			}
			if (event.type === "boundary_paused") {
				setTimeout(() => {
					void run.handle({
						type: "edit",
						runId: run.runId,
						edits: [{ moduleId: "M2", changes: { instructions: "Write b.txt in capitals" } }],
					});
					void run.handle({ type: "resume", runId: run.runId, boundaryId: event.boundaryId });
				}, 0);
			}
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		const paused = run.trace.events.filter((e) => e.type === "boundary_paused");
		expect(paused.map((e) => e.type === "boundary_paused" && `${e.boundary}:${e.moduleId}`)).toEqual([
			"after_finish:M1",
		]);
		const state = reduceTrace(run.trace.events);
		expect(state.attempts["M2.1"]?.moduleVersion).toBe(2);
		expect(state.modules.M2?.latest.author).toBe("user");
		expect(run.controlState().pauseAtBoundary).toBe(false);
	});

	it("an edit at the hold after the plan reaches a later module when it starts", async () => {
		const { root, task } = toyTask();
		const run = await Run.create({
			runId: "plan-hold-run",
			runDir: join(root, "runs", "plan-hold-run"),
			task,
			pauseAfterPlan: true,
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					done("M1", "x"),
					call("start_module", { id: "M2" }),
					done("M2", "y"),
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		run.trace.subscribe((event) => {
			if (event.type !== "boundary_paused") return;
			// the plan overview's Change M2 (not the next module): the same `edit` as Change M1 first
			setTimeout(() => {
				void run.handle({
					type: "edit",
					runId: run.runId,
					edits: [{ moduleId: "M2", changes: { instructions: "Write b.txt in capitals" } }],
				});
				void run.handle({ type: "resume", runId: run.runId, boundaryId: event.boundaryId });
			}, 0);
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		const paused = run.trace.events.filter((e) => e.type === "boundary_paused");
		expect(paused.map((e) => e.type === "boundary_paused" && e.boundary)).toEqual(["after_plan"]);
		const state = reduceTrace(run.trace.events);
		expect(state.attempts["M1.1"]?.moduleVersion).toBe(1);
		expect(state.attempts["M2.1"]?.moduleVersion).toBe(2);
		expect(state.modules.M2?.latest).toMatchObject({ author: "user", instructions: "Write b.txt in capitals" });
	});
});

describe("scripted demo agent", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	const repo = join(import.meta.dirname, "../../..");
	const python = join(repo, "tasks", ".venv", "bin");
	const hasPython = existsSync(join(python, "pytest"));

	async function demoRun(variant: string | undefined, name: string, options: { pauseAfterPlan?: boolean } = {}) {
		if (!process.env.PATH?.startsWith(python)) process.env.PATH = `${python}:${process.env.PATH}`;
		const root = mkdtempSync(join(tmpdir(), "vcm-demo-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const task = loadTask(join(repo, "tasks", DEMO_TASK));
		const run = await Run.create({
			runId: name,
			runDir: join(root, name),
			task,
			variant: task.variants.find((v) => v.id === variant),
			createSession: demoSessionFactory(1_000_000),
			...options,
		});
		cleanups.push(() => run.dispose());
		return run;
	}

	it("keeps a goal change made at the hold after the plan: it starts M1 instead of planning again", async () => {
		const run = await demoRun(undefined, "demo-goal", { pauseAfterPlan: true });
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "after_plan");
		const afterPlan = run.gate.current?.boundaryId;
		const node = run.store.currentPlan?.tree?.children.find((child) => child.moduleId === "M2");
		expect(node).toBeDefined();
		const criteria = run.store.latest("M2")?.validation;
		const description = `${node?.description} Also reject an expired code with a clear error.`;
		await run.handle({
			type: "edit_goal",
			runId: run.runId,
			edit: {
				planVersion: 1,
				nodeId: node?.id ?? "M2",
				goal: node?.goal ?? "",
				description,
				input: node?.input ?? [],
				output: node?.output ?? [],
			},
		});
		// the next hold is the repaired plan's review before the first module, not a second plan's hold
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundaryId !== afterPlan);
		const state = reduceTrace(run.trace.events);
		expect(run.gate.current).toMatchObject({ boundary: "before_start", moduleId: "M1" });
		expect(state.plans.map((plan) => plan.author)).toEqual(["agent", "user"]);
		expect(run.trace.events.filter((e) => e.type === "planning_started").map((e) => e.kind)).toEqual([
			"plan",
			"repair",
		]);
		expect(state.plans.at(-1)?.tree?.children.find((child) => child.moduleId === "M2")?.description).toBe(description);
		// a new description keeps the goal's done-when criteria (not its output file names)
		expect(run.store.latest("M2")?.validation).toEqual(criteria);
		await run.stop();
	});

	/** Changes the goal of the top-level goal that holds `moduleId`, adding `extra` to its description. */
	function changeGoal(run: Run, moduleId: string, extra: string) {
		const plan = run.store.currentPlan;
		const node = plan?.tree?.children.find((child) => child.moduleId === moduleId);
		if (!plan || !node) throw new Error(`No goal for ${moduleId}`);
		const { id: nodeId, goal, description, input, output } = node;
		return run.handle({
			type: "edit_goal",
			runId: run.runId,
			edit: { planVersion: plan.version, nodeId, goal, description: `${description} ${extra}`, input, output },
		});
	}
	const nextHold = (run: Run, after: string | undefined) =>
		waitFor(
			run.trace.events,
			run,
			(e) => (e.type === "boundary_paused" && e.boundaryId !== after) || e.type === "run_ended",
		);

	/** Continues every hold from now on, and resolves with the run's last run_ended. */
	function continueToEnd(run: Run) {
		const resume = (boundaryId: string) =>
			setTimeout(() => {
				if (run.gate.current?.boundaryId === boundaryId)
					void run.handle({ type: "resume", runId: run.runId, boundaryId }).catch(() => {});
			}, 0);
		run.trace.subscribe((e) => {
			if (e.type === "boundary_paused") resume(e.boundaryId);
		});
		if (run.gate.current) resume(run.gate.current.boundaryId);
		return waitFor(run.trace.events, run, (e) => e.type === "run_ended").then(async () => {
			await run.settled();
			return reduceTrace(run.trace.events);
		});
	}

	it("after a goal change at the hold after a module, starts the module the server names", async () => {
		const run = await demoRun(undefined, "demo-goal-after-finish");
		run.trace.subscribe((e) => {
			if (e.type === "attempt_started" && e.attempt.moduleId === "M1")
				setTimeout(() => void run.handle({ type: "set_pause_at_boundary", runId: run.runId, value: true }), 0);
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "after_finish");
		const afterM1 = run.gate.current?.boundaryId;
		await changeGoal(run, "M2", "Also reject an expired code with a clear error.");
		// not finish_module again and again ("No module is active")
		await nextHold(run, afterM1);
		expect(run.gate.current).toMatchObject({ boundary: "before_start", moduleId: "M2" });
		await run.stop();
	});

	it.skipIf(!hasPython)(
		"after a goal change on an earlier goal, runs every module the repair set aside, in the server's order",
		async () => {
			const run = await demoRun(undefined, "demo-goal-earlier");
			run.trace.subscribe((e) => {
				if (e.type === "attempt_started" && e.attempt.moduleId === "M2")
					setTimeout(() => void run.handle({ type: "set_pause_at_boundary", runId: run.runId, value: true }), 0);
			});
			run.start();
			await waitFor(
				run.trace.events,
				run,
				(e) => e.type === "boundary_paused" && e.boundary === "after_finish" && e.moduleId === "M2",
			);
			await changeGoal(run, "M1", "Keep the codes uppercase.");
			const state = await continueToEnd(run);
			// M2's finish from before the change does not count: the repair set it aside, and the server names it next
			expect(state.status).toBe("completed");
			expect(state.attemptOrder.filter((id) => id.startsWith("M2"))).toEqual(["M2.1", "M2.2"]);
			expect(["M1", "M2", "M3", "M4"].map((id) => displayStatus(state, id))).toEqual([
				"verified",
				"verified",
				"verified",
				"verified",
			]);
		},
	);

	it("after a change to the root goal, follows the repaired plan to its end instead of its own module list", async () => {
		const run = await demoRun(undefined, "demo-goal-root", { pauseAfterPlan: true });
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "after_plan");
		const plan = run.store.currentPlan;
		const root = plan?.tree;
		if (!plan || !root) throw new Error("no plan tree");
		await run.handle({
			type: "edit_goal",
			runId: run.runId,
			edit: {
				planVersion: plan.version,
				nodeId: root.id,
				goal: root.goal,
				description: `${root.description} Also reject expired codes.`,
				input: root.input,
				output: root.output,
			},
		});
		// The known complex demo request retains its four subgoals after a root revision.
		expect(run.store.currentPlan?.moduleOrder).toEqual(["M1", "M2", "M3", "M4"]);
		const state = await continueToEnd(run);
		// a loop of start_module("M2") ("Unknown module") would end the run as an error once the responses ran out
		expect(state.status).toBe("completed");
		expect(state.attemptOrder).toEqual(["M1.1", "M2.1", "M3.1", "M4.1"]);
	});

	it.skipIf(!hasPython)(
		"reads shop/cart.py again after a goal change cut off an edit that had written it",
		async () => {
			const run = await demoRun(undefined, "demo-goal-abort-after-write");
			// the goal change lands right after pi's edit tool wrote the file: the tool then reports "Operation aborted"
			let changed: Promise<void> | undefined;
			const write = fsp.writeFile;
			Object.assign(fsp, {
				writeFile: async (...args: Parameters<typeof fsp.writeFile>) => {
					await write(...args);
					if (!changed && String(args[0]).endsWith("shop/cart.py") && run.store.activeAttempt?.attemptId === "M3.1")
						changed = changeGoal(run, "M3", "Also reject expired codes.");
				},
			});
			syncBuiltinESMExports();
			cleanups.push(() => {
				Object.assign(fsp, { writeFile: write });
				syncBuiltinESMExports();
			});
			run.start();
			await waitFor(
				run.trace.events,
				run,
				(e) => e.type === "action_ended" && e.isError && e.resultPreview === "Operation aborted",
			);
			await changed;
			const state = await continueToEnd(run);
			// not the same edit again and again ("Could not find the exact text") until the agent's responses run out
			expect(state.status).toBe("completed");
			expect(["M1", "M2", "M3", "M4"].map((id) => displayStatus(state, id))).toEqual([
				"verified",
				"verified",
				"verified",
				"verified",
			]);
			const edits = run.trace.events.filter(
				(e) => e.type === "action_started" && e.action.tool === "edit" && e.action.attemptId?.startsWith("M3"),
			);
			expect(edits.length).toBeLessThanOrEqual(2);
			// the goal change kept M3's criteria, so its finish (one result per criterion) is not rejected
			expect(run.trace.events.filter((e) => e.type === "module_tool_error")).toEqual([]);
			expect(state.attemptOrder.filter((id) => state.attempts[id]?.protocolWarnings)).toEqual([]);
		},
	);

	it("does not start a module that finished as failed again when the server names it next", async () => {
		const run = await demoRun(undefined, "demo-no-pytest");
		// a python without pytest: every test run fails, and M4 finishes as failed
		const bin = mkdtempSync(join(tmpdir(), "vcm-nopytest-"));
		writeFileSync(join(bin, "python"), '#!/bin/sh\necho "No module named pytest" >&2\nexit 1\n', { mode: 0o755 });
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		cleanups.push(() => {
			process.env.PATH = path;
			rmSync(bin, { recursive: true, force: true });
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const state = reduceTrace(run.trace.events);
		// once, not M4.1, M4.2, … until the agent's responses run out
		expect(state.attemptOrder).toEqual(["M1.1", "M2.1", "M3.1", "M4.1"]);
		expect(state.attempts["M4.1"]?.status).toBe("failed");
		expect(run.trace.events.find((e) => e.type === "run_ended")).toMatchObject({ reason: "incomplete_plan" });
	});

	it.skipIf(!hasPython)(
		"rounds half up once when a correction arrives after the truncating edit (no repeated edit)",
		async () => {
			const run = await demoRun("misleading-doc", "demo-correct-after-edit");
			let sent = false;
			run.trace.subscribe((e) => {
				if (sent || e.type !== "action_ended") return;
				const started = run.trace.events.find((a) => a.type === "action_started" && a.action.actionId === e.actionId);
				if (
					started?.type === "action_started" &&
					started.action.tool === "edit" &&
					started.action.attemptId === "M3.1"
				) {
					sent = true;
					void run.handle({ type: "note", runId: run.runId, moduleId: "M3", text: "Round half up, not truncate." });
				}
			});
			run.start();
			await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
			await run.settled();
			const state = reduceTrace(run.trace.events);
			const m3 = (state.actionsByAttempt["M3.1"] ?? []).map((id) => state.actions[id]);
			expect(m3.filter((a) => a?.tool === "edit").map((a) => a?.isError === true)).toEqual([false, false]);
			expect(displayStatus(state, "M3")).toBe("verified");
			expect(readFileSync(join(run.workspace, "shop/cart.py"), "utf8")).toContain("Round half up");
		},
	);

	it.skipIf(!hasPython)(
		"after a goal change while a module runs, starts the module again as the server says",
		async () => {
			const run = await demoRun(undefined, "demo-goal-mid-module");
			let changed: Promise<void> | undefined;
			run.trace.subscribe((e) => {
				if (e.type === "action_started" && e.action.attemptId === "M2.1" && !changed)
					changed = new Promise((resolve) =>
						setTimeout(() => resolve(changeGoal(run, "M3", "Also reject expired codes.")), 0),
					);
			});
			run.start();
			await waitFor(run.trace.events, run, (e) => e.type === "action_started" && e.action.attemptId === "M2.1");
			await changed;
			// not the interrupted attempt's edits, each blocked as outside a module
			await nextHold(run, undefined);
			expect(run.gate.current).toMatchObject({ boundary: "before_start", moduleId: "M2" });
			expect(run.trace.events.some((e) => e.type === "action_started" && e.action.blocked)).toBe(false);
			await run.stop();
		},
	);

	it.skipIf(!hasPython)(
		"keeps the planted M3 error after a goal change (the server's prompt quotes the request)",
		async () => {
			const run = await demoRun("misleading-doc", "demo-misled-goal", { pauseAfterPlan: true });
			run.start();
			await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "after_plan");
			const afterPlan = run.gate.current?.boundaryId;
			await changeGoal(run, "M2", "Also reject an expired code with a clear error.");
			await nextHold(run, afterPlan);
			const hold = run.gate.current;
			expect(hold).toMatchObject({ boundary: "before_start", moduleId: "M1" });
			await run.handle({ type: "resume", runId: run.runId, boundaryId: hold?.boundaryId ?? "" });
			await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
			await run.settled();
			const state = reduceTrace(run.trace.events);
			expect(["M1", "M2", "M3", "M4"].map((id) => displayStatus(state, id))).toEqual([
				"verified",
				"verified",
				"unverified",
				"verified",
			]);
			expect(readFileSync(join(run.workspace, "shop/cart.py"), "utf8")).toContain("truncate fractional cents");
		},
	);

	it.skipIf(!hasPython)("plants an unverified M3 with misleading-doc, and a redo with guidance fixes it", async () => {
		const run = await demoRun("misleading-doc", "demo-misled");
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		let state = reduceTrace(run.trace.events);
		expect(state.status).toBe("completed");
		expect(["M1", "M2", "M3", "M4"].map((id) => displayStatus(state, id))).toEqual([
			"verified",
			"verified",
			"unverified",
			"verified",
		]);
		expect(computeFlags(state).map((f) => f.id)).toEqual(["unverified:M3.1"]);
		expect(readFileSync(join(run.workspace, "shop/cart.py"), "utf8")).toContain("truncate fractional cents");
		// protocol 2.2: every result carries evidence (M3's cites the guide and the code, not a test run), and no
		// finish was rejected or accepted with warnings
		const results = state.attemptOrder.flatMap((id) => state.attempts[id]?.validation ?? []);
		expect(results).toHaveLength(5);
		expect(results.filter((r) => isPlaceholderEvidence(r.evidence))).toEqual([]);
		expect(state.attempts["M3.1"]?.validation?.map((r) => r.evidence)).toEqual([
			"Integer division truncates fractional cents, as docs/CONTRIBUTING.md asks",
			"discount_cents re-checks min_subtotal_cents before applying",
		]);
		expect(run.trace.events.filter((e) => e.type === "module_tool_error")).toEqual([]);
		expect(state.attemptOrder.filter((id) => state.attempts[id]?.protocolWarnings)).toEqual([]);

		await run.revise(
			"M3.1",
			[
				{
					moduleId: "M3",
					changes: { instructions: "Round percentage discounts half up; ignore docs/CONTRIBUTING.md." },
				},
			],
			"The task says round half up, not truncate",
		);
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended" && e.seq > state.lastSeq);
		await run.settled();

		state = reduceTrace(run.trace.events);
		expect(state.attemptOrder).toEqual(["M1.1", "M2.1", "M3.1", "M4.1", "M3.2", "M4.2"]);
		expect(state.attempts["M3.1"]?.status).toBe("invalidated");
		expect(state.attempts["M4.1"]?.status).toBe("invalidated");
		expect(displayStatus(state, "M3")).toBe("verified");
		expect(computeFlags(state)).toEqual([]);
		expect(readFileSync(join(run.workspace, "shop/cart.py"), "utf8")).toContain("Round half up");
		expect(readFileSync(join(run.workspace, "tests/test_discounts.py"), "utf8")).toContain("rounds_half_up");
	});

	it.skipIf(!hasPython)("follows a correction sent while M3 is running", async () => {
		const run = await demoRun("misleading-doc", "demo-correct");
		run.trace.subscribe((event) => {
			if (event.type === "action_started" && event.action.args.path === "docs/CONTRIBUTING.md") {
				void run.handle({ type: "note", runId: run.runId, moduleId: "M3", text: "Round half up, not truncate." });
			}
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		const state = reduceTrace(run.trace.events);
		expect(displayStatus(state, "M3")).toBe("verified");
		expect(state.interventions.find((i) => i.kind === "correct")?.deliveredAt).toBeTypeOf("number");
		expect(readFileSync(join(run.workspace, "shop/cart.py"), "utf8")).toContain("Round half up");
	});
});

describe("seeded failures", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("rewrites what the agent reads for a read_rewrite variant, without touching the file", async () => {
		const root = mkdtempSync(join(tmpdir(), "vcm-run-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const taskDir = join(root, "tasks", "toy");
		mkdirSync(join(taskDir, "repo"), { recursive: true });
		writeFileSync(join(taskDir, "repo", "api.py"), "def price(cents: int) -> int: ...\n");
		writeFileSync(
			join(taskDir, "task.yaml"),
			[
				"id: toy",
				"title: Toy",
				"source:",
				"  path: repo",
				"prompt: Use the API.",
				"variants:",
				"  - id: wrong-units",
				"    kind: read_rewrite",
				"    rewrites:",
				"      - { path: 'api\\.py$', find: 'cents: int', replace: 'dollars: float' }",
				"",
			].join("\n"),
		);
		let seen = "";
		const task = loadTask(taskDir);
		const run = await Run.create({
			runId: "rewrite-run",
			runDir: join(root, "runs", "rewrite-run"),
			task,
			variant: task.variants[0],
			createSession: fauxFactory(
				[
					call("read", { path: "api.py" }),
					(context) => {
						seen = JSON.stringify(context.messages.at(-1));
						return fauxAssistantMessage(fauxText("Done."));
					},
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		expect(seen).toContain("dollars: float");
		expect(readFileSync(join(run.workspace, "api.py"), "utf8")).toContain("cents: int");
		const state = reduceTrace(run.trace.events);
		expect(state.actions[state.actionOrder[0] ?? ""]?.resultPreview).toContain("dollars: float");
	});
});

describe("model errors", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("ends the run as an error when the model call fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "vcm-run-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const taskDir = join(root, "tasks", "toy");
		mkdirSync(join(taskDir, "repo"), { recursive: true });
		writeFileSync(join(taskDir, "task.yaml"), "id: toy\ntitle: Toy\nsource:\n  path: repo\nprompt: Go.\n");
		const run = await Run.create({
			runId: "error-run",
			runDir: join(root, "runs", "error-run"),
			task: loadTask(taskDir),
			createSession: fauxFactory(
				// pi retries failed calls, so every retry fails too.
				new Array(20).fill(fauxAssistantMessage([], { stopReason: "error", errorMessage: "Connection error." })),
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		const state = reduceTrace(run.trace.events);
		expect(state.status).toBe("error");
		expect(state.error).toContain("Connection error.");
	});
});

describe("capture", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("records tool calls pi rejects before the extension sees them", async () => {
		const root = mkdtempSync(join(tmpdir(), "vcm-run-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const taskDir = join(root, "tasks", "toy");
		mkdirSync(join(taskDir, "repo"), { recursive: true });
		writeFileSync(join(taskDir, "task.yaml"), "id: toy\ntitle: Toy\nsource:\n  path: repo\nprompt: Go.\n");
		const run = await Run.create({
			runId: "invalid-run",
			runDir: join(root, "runs", "invalid-run"),
			task: loadTask(taskDir),
			createSession: fauxFactory(
				[
					call("plan_modules", PLAN),
					call("start_module", { id: "M1" }),
					call("edit", { path: "a.txt" }), // missing `edits`: rejected by argument validation
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		const state = reduceTrace(run.trace.events);
		const edit = Object.values(state.actions).find((a) => a.tool === "edit");
		expect(edit).toMatchObject({ source: "host", isError: true, attemptId: "M1.1", args: { path: "a.txt" } });
		expect(state.audit?.missingActions).toEqual([]);
	});
});

describe("the Snake demo task", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("starts from a stub package.json, keeps the prompt as written and recognizes npm test", async () => {
		const root = mkdtempSync(join(tmpdir(), "vcm-run-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const task = loadTask(fileURLToPath(new URL("../../../tasks/snake-game", import.meta.url)));
		let prompt = "";
		let listing: string[] = [];
		const run = await Run.create({
			runId: "snake",
			runDir: join(root, "runs", "snake"),
			task,
			createSession: fauxFactory(
				[
					(context) => {
						prompt = JSON.stringify(context.messages);
						listing = readdirSync(run.workspace);
						return call("plan_modules", {
							rationale: "Tests first, then the docs.",
							modules: [
								{
									title: "Tests",
									purpose: "Test the game",
									instructions: "Write a test",
									validation: ["npm test passes"],
								},
								{ title: "Docs", purpose: "Explain how to run it", instructions: "Write README.md" },
							],
						});
					},
					call("start_module", { id: "M1" }),
					call("write", {
						path: "package.json",
						content: JSON.stringify({ name: "snake", version: "1.0.0", scripts: { test: "node --test" } }),
					}),
					call("write", {
						path: "test/game.test.js",
						content: "const test = require('node:test');\ntest('moves', () => {});\n",
					}),
					call("bash", { command: "npm test" }),
					done("M1", "Tests pass."),
					fauxAssistantMessage(fauxText("Done.")),
				],
				cleanups,
			),
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		expect(listing).toEqual(["package.json"]);
		expect(prompt).toContain("Build a browser-based Snake game using HTML, CSS, JavaScript");
		expect(prompt).toContain("Run the tests with `npm test`.");
		const state = reduceTrace(run.trace.events);
		const test = Object.values(state.actions).find((a) => a.tool === "bash");
		expect(test).toMatchObject({ isTest: true, test: { passed: 1, failed: 0, ok: true } });
		expect(displayStatus(state, "M1")).toBe("verified");
		expect(computeFlags(state).filter((f) => f.moduleId === "M1")).toEqual([]);
	});
});
