/**
 * Honest note delivery (K-note-queue): a note or correction is delivered (steered, with a boundary's result, or
 * carried into a Redo's or goal change's prompt) or dropped (a Stop, or the run ended first), and pi's steering
 * queue never puts one into the conversation after a Stop or a Redo. Faux model only (no network).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { GOAL_REPAIR_CARRY_HEADING, REDO_CARRY_HEADING } from "@vcm/extension/notes";
import { queuedNotes, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEMO_TASK, demoSessionFactory } from "../src/demo-agent.ts";
import { busyMessage, Run } from "../src/run.ts";
import { loadTask } from "../src/tasks.ts";
import { call, done, type FauxPlanning, fauxFactory, makeTask, PLAN, untilAborted, waitFor } from "./helpers.ts";

type Of<K extends TraceEvent["type"]> = Extract<TraceEvent, { type: K }>;
const ofType = <K extends TraceEvent["type"]>(events: TraceEvent[], type: K): Of<K>[] =>
	events.filter((e): e is Of<K> => e.type === type);

/** How often `needle` occurs in `text`. */
const count = (text: string, needle: string) => text.split(needle).length - 1;

/** The text of a session message (string content or text blocks). */
function textOf(message: unknown): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block: { type?: string; text?: string }) => (block.type === "text" ? block.text : "")).join("");
}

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

describe("note queue", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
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

	/** Records the model context of every call it answers, as JSON. */
	function capture(contexts: string[], step: FauxResponseFactory | ReturnType<typeof call>): FauxResponseFactory {
		return (context, ...rest) => {
			contexts.push(JSON.stringify(context.messages));
			return typeof step === "function" ? step(context, ...rest) : step;
		};
	}

	it("delivers a note via steer while the agent works (the existing note flow)", async () => {
		let contextAfterNote = "";
		const { run } = await create("note-steer", [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			(context) => {
				contextAfterNote = JSON.stringify(context.messages);
				return done("M1", "Wrote v1.");
			},
			fauxAssistantMessage(fauxText("Done.")),
		]);
		const errors: unknown[] = [];
		run.trace.subscribe((event) => {
			if (event.type === "action_started" && event.action.tool === "write") {
				run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." }).catch((e) => errors.push(e));
				run.handle({ type: "note", runId: run.runId, text: "x", moduleId: "M2" }).catch((e) => errors.push(e));
			}
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		expect(contextAfterNote).toContain("[Overseer] Note: Keep a.txt short.");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ code: "invalid", message: expect.stringContaining("M2 is not running") });
		const state = reduceTrace(run.trace.events);
		const note = state.interventions.find((i) => i.kind === "note");
		expect(note?.deliveredAt).toBeTypeOf("number");
		expect(note?.deliveredVia).toBe("steer");
		expect(ofType(run.trace.events, "intervention_delivered")).toEqual([
			expect.objectContaining({ interventionId: note?.interventionId, via: "steer" }),
		]);
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([]);
		expect(queuedNotes(state)).toEqual([]);
	});

	it("1. a note held at a boundary, then Stop: dropped (stop) before run_ended, and never in the conversation", async () => {
		const { run, factory } = await create(
			"note-stop",
			[call("plan_modules", PLAN), fauxAssistantMessage(fauxText("never"))],
			{ pauseAfterPlan: true },
		);
		run.start();
		await heldAt(run, "after_plan");
		await run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." });
		expect(queuedNotes(reduceTrace(run.trace.events))).toHaveLength(1);
		await run.handle({ type: "stop", runId: run.runId });
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();

		const events = run.trace.events;
		const state = reduceTrace(events);
		const note = state.interventions.find((i) => i.kind === "note");
		expect(note?.note).toBe("Keep a.txt short.");
		expect(ofType(events, "intervention_delivered")).toEqual([]);
		const dropped = ofType(events, "intervention_dropped");
		expect(dropped).toEqual([expect.objectContaining({ interventionId: note?.interventionId, reason: "stop" })]);
		const ended = ofType(events, "run_ended");
		expect(ended).toHaveLength(1);
		expect(dropped[0]!.seq).toBeLessThan(ended[0]!.seq);
		// before the run_end checkpoint and the audit
		expect(dropped[0]!.seq).toBeLessThan(ofType(events, "audit")[0]!.seq);
		expect(note?.dropReason).toBe("stop");
		expect(queuedNotes(state)).toEqual([]);

		const messages = factory.sessions[0]!.session.messages;
		expect(messages.some((m) => textOf(m).includes("Keep a.txt short."))).toBe(false);
		// pi did not stream once more with the aborted signal (pi stores "error" before the extension's label)
		const planned = messages.findIndex((m) => m.role === "toolResult" && m.toolName === "plan_modules");
		expect(planned).toBeGreaterThan(-1);
		expect(
			messages
				.slice(planned)
				.some((m) => m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")),
		).toBe(false);

		// a note after the Stop is refused: no prompt follows, so it would never be read
		await expect(run.handle({ type: "note", runId: run.runId, text: "Too late." })).rejects.toMatchObject({
			code: "not_running",
		});
		expect(reduceTrace(run.trace.events).interventions.filter((i) => i.kind === "note")).toHaveLength(1);
	});

	it("2. two notes held at a boundary, then Redo: carried once into the redo prompt and delivered via prompt", async () => {
		const contexts: string[] = [];
		let redoContext = "";
		const { run } = await create("note-redo", [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			done("M1", "Wrote v1."), // holds at after_finish:M1
			// after the rewind:
			capture(contexts, (context) => {
				redoContext = JSON.stringify(context.messages);
				return call("start_module", { id: "M1" });
			}),
			capture(contexts, call("write", { path: "a.txt", content: "v2" })),
			capture(contexts, done("M1", "Wrote v2.")),
			capture(contexts, call("start_module", { id: "M2" })),
			capture(contexts, call("write", { path: "b.txt", content: "done" })),
			capture(contexts, done("M2", "Wrote b.")),
			capture(contexts, fauxAssistantMessage(fauxText("Finished."))),
		]);
		run.trace.subscribe((event) => {
			if (event.type === "attempt_started" && event.attempt.attemptId === "M1.1") {
				void run.handle({ type: "set_pause_at_boundary", runId: run.runId, value: true });
			}
		});
		run.start();
		await heldAt(run, "after_finish", "M1");
		await run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." });
		await run.handle({ type: "note", runId: run.runId, text: "Use plain ASCII." });
		const before = run.trace.events.at(-1)!.seq;
		await run.revise("M1.1", [{ moduleId: "M1", changes: { instructions: "Write a.txt with v2" } }], undefined);
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended" && e.seq > before);
		await run.settled();

		// the user message that starts the redo holds the block, and each note once
		const redoPrompt = (JSON.parse(redoContext) as unknown[])
			.map(textOf)
			.find((t) => t.includes("I revised module M1"));
		expect(redoPrompt).toContain(
			`${REDO_CARRY_HEADING}\n- Note: Keep a.txt short.\n- Note: Use plain ASCII.\n\nCall start_module("M1")`,
		);
		expect(count(redoContext, "Keep a.txt short.")).toBe(1);
		expect(count(redoContext, "Use plain ASCII.")).toBe(1);
		// no later model call reads a second copy (none leaked out of pi's queue)
		expect(contexts.length).toBeGreaterThan(3);
		for (const context of contexts) {
			expect(count(context, "Keep a.txt short.")).toBe(1);
			expect(count(context, "Use plain ASCII.")).toBe(1);
		}

		const state = reduceTrace(run.trace.events);
		const notes = state.interventions.filter((i) => i.kind === "note");
		expect(notes.map((i) => i.deliveredVia)).toEqual(["prompt", "prompt"]);
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([]);
		expect(state.status).toBe("completed");
		expect(queuedNotes(state)).toEqual([]);
	});

	it("3. a note held at a boundary, then a goal change: held during the repair, carried into the prompt after it", async () => {
		let release!: () => void;
		let reviewing!: () => void;
		const reviewStarted = new Promise<void>((resolve) => {
			reviewing = resolve;
		});
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let afterRepair = "";
		const { run } = await create(
			"note-goal",
			[
				call("plan_modules", PLAN),
				(context) => {
					afterRepair = JSON.stringify(context.messages);
					return call("start_module", { id: "M1" }); // holds at before_start (the repair arms a pause)
				},
				fauxAssistantMessage(fauxText("never")),
			],
			{
				pauseAfterPlan: true,
				planning: {
					goalReviews: [
						async () => {
							reviewing();
							await released;
							return { updates: [] };
						},
					],
				},
			},
		);
		run.start();
		await heldAt(run, "after_plan");
		await run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." });
		const repair = run.editGoal({
			planVersion: 1,
			nodeId: "M1",
			goal: "Write a short draft",
			description: "Write a.txt, short",
			input: [],
			output: ["a.txt"],
		});
		await reviewStarted;
		// while the repair runs: the note waits, a new note is held with it, a correction is refused as busy
		expect(queuedNotes(reduceTrace(run.trace.events))).toHaveLength(1);
		await run.handle({ type: "note", runId: run.runId, text: "Mention the goal change." });
		await expect(run.handle({ type: "note", runId: run.runId, text: "x", moduleId: "M1" })).rejects.toMatchObject({
			code: "busy",
			message: expect.stringContaining("goal change"),
		});
		expect(queuedNotes(reduceTrace(run.trace.events))).toHaveLength(2);
		release();
		await repair;
		await heldAt(run, "before_start", "M1");

		const prompt = (JSON.parse(afterRepair) as unknown[])
			.map(textOf)
			.find((t) => t.includes("The goal and related workflow have been revised"));
		expect(prompt).toContain(
			`${GOAL_REPAIR_CARRY_HEADING}\n- Note: Keep a.txt short.\n- Note: Mention the goal change.`,
		);
		expect(count(afterRepair, "Keep a.txt short.")).toBe(1);
		expect(count(afterRepair, "Mention the goal change.")).toBe(1);
		const state = reduceTrace(run.trace.events);
		expect(state.interventions.filter((i) => i.kind === "note").map((i) => i.deliveredVia)).toEqual([
			"prompt",
			"prompt",
		]);
		expect(state.interventions.some((i) => i.kind === "correct")).toBe(false);
		expect(queuedNotes(state)).toEqual([]);
		await run.stop();
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([]);
	});

	it("4. a note sent with Continue goes with the boundary's result: delivered via boundary", async () => {
		let contextAfter = "";
		const { run } = await create(
			"note-resume",
			[
				call("plan_modules", PLAN),
				(context) => {
					contextAfter = JSON.stringify(context.messages);
					return fauxAssistantMessage(fauxText("Done."));
				},
			],
			{ pauseAfterPlan: true },
		);
		run.start();
		const boundaryId = await heldAt(run, "after_plan");
		await run.handle({ type: "resume", runId: run.runId, boundaryId, note: "Start small." });
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		const events = run.trace.events;
		const resumed = events.findIndex((e) => e.type === "boundary_resumed");
		const note = reduceTrace(events).interventions.find((i) => i.kind === "note");
		expect(events[resumed + 1]).toMatchObject({
			type: "intervention_delivered",
			interventionId: note?.interventionId,
			via: "boundary",
		});
		expect(note?.deliveredVia).toBe("boundary");
		expect(contextAfter).toContain("Start small.");
		expect(ofType(events, "intervention_dropped")).toEqual([]);
	});

	/**
	 * Holds the run at before_start:M2, continues it with a note, and holds start_module's snapshot (the result that
	 * carries the note is not in the conversation yet) until release().
	 */
	async function continueIntoSnapshot(runId: string, contexts: string[]) {
		const created: { run?: Run } = {};
		const { run } = await create(runId, [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			done("M1", "Wrote v1."),
			() => {
				// holds at before_start:M2 only
				if (created.run) created.run.gate.pauseAtBoundary = true;
				return call("start_module", { id: "M2" });
			},
			capture(contexts, fauxAssistantMessage(fauxText("Done."))),
		]);
		created.run = run;
		run.start();
		const boundaryId = await heldAt(run, "before_start", "M2");
		const snapshot = run.checkpointer.snapshot.bind(run.checkpointer);
		const entered = deferred();
		const held = deferred();
		run.checkpointer.snapshot = async (label: string) => {
			if (label.startsWith("before_start")) {
				entered.resolve();
				await held.promise;
			}
			return snapshot(label);
		};
		await run.handle({ type: "resume", runId: run.runId, boundaryId, note: "Use tabs, not spaces." });
		await entered.promise;
		// the result with the note has not reached the agent: no outcome yet
		expect(ofType(run.trace.events, "intervention_delivered")).toEqual([]);
		return { run, release: held.resolve };
	}

	it("4b. a note sent with Continue, then Stop while start_module takes its snapshot: dropped (stop), not delivered", async () => {
		const contexts: string[] = [];
		const { run, release } = await continueIntoSnapshot("note-resume-stop", contexts);
		const stopping = run.stop();
		release();
		await stopping;
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");

		const note = reduceTrace(run.trace.events).interventions.find((i) => i.kind === "note");
		expect(note?.deliveredVia).toBeUndefined();
		expect(ofType(run.trace.events, "intervention_delivered")).toEqual([]);
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([
			expect.objectContaining({ interventionId: note?.interventionId, reason: "stop" }),
		]);
		expect(contexts).toEqual([]);
	});

	it("4c. a note sent with Continue, then Redo while start_module takes its snapshot: carried into the redo prompt", async () => {
		const contexts: string[] = [];
		const { run, release } = await continueIntoSnapshot("note-resume-redo", contexts);
		const redo = run.revise("M1.1", [], undefined);
		release();
		await redo;
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();

		const note = reduceTrace(run.trace.events).interventions.find((i) => i.kind === "note");
		expect(note?.deliveredVia).toBe("prompt");
		expect(contexts[0]).toContain(`${REDO_CARRY_HEADING}\\n- Note: Use tabs, not spaces.`);
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([]);
	});

	it("5. a resume for a boundary the agent no longer waits at is refused as stale and records nothing", async () => {
		const { run } = await create("note-stale", [call("plan_modules", PLAN), fauxAssistantMessage(fauxText("never"))], {
			pauseAfterPlan: true,
		});
		run.start();
		const boundaryId = await heldAt(run, "after_plan");
		const interventions = () => reduceTrace(run.trace.events).interventions.length;
		const before = interventions();
		await expect(
			run.handle({
				type: "resume",
				runId: run.runId,
				boundaryId: "b-other",
				note: "x",
				edits: [{ moduleId: "M2", changes: { instructions: "Write B.TXT" } }],
			}),
		).rejects.toMatchObject({ code: "stale" });
		expect(interventions()).toBe(before);
		expect(run.controlState().pending?.boundaryId).toBe(boundaryId);
		expect(run.store.latest("M2")?.version).toBe(1);
		await run.stop();
	});

	it("6. an edit steered at a hold is cleared by a Redo, never carried", async () => {
		const contexts: string[] = [];
		const { run } = await create("edit-redo", [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			done("M1", "Wrote v1."), // holds at after_finish:M1
			capture(contexts, call("start_module", { id: "M1" })),
			capture(contexts, done("M1", "Again.")),
			capture(contexts, call("start_module", { id: "M2" })),
			capture(contexts, done("M2", "Wrote b.")),
			capture(contexts, fauxAssistantMessage(fauxText("Finished."))),
		]);
		run.trace.subscribe((event) => {
			if (event.type === "attempt_started" && event.attempt.attemptId === "M1.1") {
				void run.handle({ type: "set_pause_at_boundary", runId: run.runId, value: true });
			}
		});
		run.start();
		await heldAt(run, "after_finish", "M1");
		await run.handle({
			type: "edit",
			runId: run.runId,
			edits: [{ moduleId: "M2", changes: { instructions: "Write b.txt in capitals" } }],
			note: "Edit note for the agent.",
		});
		const before = run.trace.events.at(-1)!.seq;
		await run.revise("M1.1", [], undefined);
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended" && e.seq > before);
		await run.settled();

		expect(contexts.length).toBeGreaterThan(0);
		for (const context of contexts) {
			expect(context).not.toContain(REDO_CARRY_HEADING.slice(0, 40));
			expect(context).not.toContain("Edit note for the agent.");
		}
		// the edit itself stands: M2 started with the new version
		expect(reduceTrace(run.trace.events).attempts["M2.1"]?.moduleVersion).toBe(2);
		expect(ofType(run.trace.events, "intervention_delivered")).toEqual([]);
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([]);
	});

	it("a note pi has not delivered when the run ends on its own is dropped (run_ended)", async () => {
		const { run, factory } = await create("note-end", [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			done("M1", "x"),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		// pi 1.4.0 delivers every steered message before a run settles (also one queued at agent_end); stand in
		// for a harness that does not by swallowing the send, so the note stays queued
		const session = factory.sessions[0]!.session;
		vi.spyOn(session, "sendCustomMessage").mockResolvedValue(undefined);
		run.trace.subscribe((event) => {
			if (event.type === "attempt_started") void run.handle({ type: "note", runId: run.runId, text: "Never read." });
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		const state = reduceTrace(run.trace.events);
		const note = state.interventions.find((i) => i.kind === "note");
		expect(note?.deliveredAt).toBeUndefined();
		expect(note?.dropReason).toBe("run_ended");
		const dropped = ofType(run.trace.events, "intervention_dropped");
		expect(dropped).toHaveLength(1);
		expect(dropped[0]!.seq).toBeLessThan(ofType(run.trace.events, "run_ended")[0]!.seq);
		expect(queuedNotes(state)).toEqual([]);
	});

	it("a shutdown drops a held note as run_ended (the overseer did not stop it)", async () => {
		const { run, factory } = await create(
			"note-shutdown",
			[call("plan_modules", PLAN), fauxAssistantMessage(fauxText("never"))],
			{ pauseAfterPlan: true },
		);
		run.start();
		await heldAt(run, "after_plan");
		await run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." });
		expect(await run.shutdown("The server shut down (SIGTERM)")).toBe("ended");

		const events = run.trace.events;
		const dropped = ofType(events, "intervention_dropped");
		expect(dropped).toEqual([expect.objectContaining({ reason: "run_ended" })]);
		const ended = ofType(events, "run_ended");
		expect(ended).toEqual([expect.objectContaining({ reason: "shutdown" })]);
		expect(dropped[0]!.seq).toBeLessThan(ended[0]!.seq);
		expect(factory.sessions[0]!.session.messages.some((m) => textOf(m).includes("Keep a.txt short."))).toBe(false);
	});

	/** A run that finished M1 and M2 and ended, then a redo of M1.1 held inside its workspace restore. */
	async function redoInSetup(runId: string, afterRedo: Parameters<typeof fauxFactory>[0]) {
		const { run, factory } = await create(runId, [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "a.txt", content: "v1" }),
			done("M1", "Wrote v1."),
			call("start_module", { id: "M2" }),
			call("write", { path: "b.txt", content: "done" }),
			done("M2", "Wrote b."),
			fauxAssistantMessage(fauxText("Finished.")),
			...afterRedo,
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
		const redo = run.revise("M1.1", [], undefined);
		await restoring.promise;
		return { run, factory, redo, release: gate.resolve, before };
	}

	it("7. a note sent while a redo is set up is held and carried into its prompt; a correction or a Continue with a note is busy", async () => {
		let redoContext = "";
		const { run, redo, release, before } = await redoInSetup("note-redo-setup", [
			(context) => {
				redoContext = JSON.stringify(context.messages);
				return fauxAssistantMessage(fauxText("Redone."));
			},
		]);
		expect(run.controlState().busy).toBe(true);
		await run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." });
		await expect(run.handle({ type: "note", runId: run.runId, text: "x", moduleId: "M1" })).rejects.toMatchObject({
			code: "busy",
			message: busyMessage("redo"),
		});
		// the redo released the boundary: every Continue is refused as busy (one with a note is not lost)
		await expect(
			run.handle({ type: "resume", runId: run.runId, boundaryId: "b-gone", note: "Lost?" }),
		).rejects.toMatchObject({ code: "busy", message: busyMessage("redo") });
		await expect(run.handle({ type: "resume", runId: run.runId, boundaryId: "b-gone" })).rejects.toMatchObject({
			code: "busy",
			message: busyMessage("redo"),
		});
		release();
		await redo;
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended" && e.seq > before);
		await run.settled();

		const redoPrompt = (JSON.parse(redoContext) as unknown[])
			.map(textOf)
			.find((t) => t.includes("I revised module M1"));
		expect(redoPrompt).toContain(`${REDO_CARRY_HEADING}\n- Note: Keep a.txt short.\n\nCall start_module("M1")`);
		expect(redoContext).not.toContain("Lost?");
		const state = reduceTrace(run.trace.events);
		expect(state.interventions.filter((i) => i.kind === "note").map((i) => [i.note, i.deliveredVia])).toEqual([
			["Keep a.txt short.", "prompt"],
		]);
		expect(state.interventions.some((i) => i.kind === "correct")).toBe(false);
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([]);
	});

	it("8. a Stop during a redo's setup drops the note held for the redo prompt, which is never sent", async () => {
		const { run, factory, redo, release, before } = await redoInSetup("note-redo-stop", [
			fauxAssistantMessage(fauxText("never")),
		]);
		await run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." });
		const stopping = run.handle({ type: "stop", runId: run.runId });
		release();
		await redo;
		await stopping;
		await run.settled();

		const events = run.trace.events;
		const ended = ofType(events, "run_ended").filter((e) => e.seq > before);
		expect(ended).toEqual([expect.objectContaining({ status: "aborted", reason: "stopped" })]);
		const dropped = ofType(events, "intervention_dropped");
		expect(dropped).toEqual([expect.objectContaining({ reason: "stop" })]);
		expect(dropped[0]!.seq).toBeLessThan(ended[0]!.seq);
		expect(ofType(events, "intervention_delivered")).toEqual([]);
		expect(factory.sessions[0]!.session.messages.some((m) => textOf(m).includes("Keep a.txt short."))).toBe(false);
	});

	it("9. a note sent while a Stop is aborting is refused, and neither it nor an edit's note reaches the conversation", async () => {
		const { run, factory } = await create(
			"note-while-stopping",
			[call("plan_modules", PLAN), fauxAssistantMessage(fauxText("never"))],
			{ pauseAfterPlan: true },
		);
		run.start();
		await heldAt(run, "after_plan");
		// the Stop has cleared pi's queue and released the boundary; the agent is still streaming while it aborts
		const stopping = run.handle({ type: "stop", runId: run.runId });
		await expect(run.handle({ type: "note", runId: run.runId, text: "Slipped in." })).rejects.toMatchObject({
			code: "not_running",
		});
		// an edit still creates its version, but its note is not steered: nothing follows the Stop to read it
		await run.handle({
			type: "edit",
			runId: run.runId,
			edits: [{ moduleId: "M2", changes: { instructions: "Write b.txt in capitals" } }],
			note: "Edit while stopping.",
		});
		await stopping;
		await run.settled();

		const state = reduceTrace(run.trace.events);
		expect(state.interventions.some((i) => i.kind === "note")).toBe(false);
		expect(state.modules.M2?.latest.instructions).toBe("Write b.txt in capitals");
		const messages = factory.sessions[0]!.session.messages;
		expect(messages.some((m) => textOf(m).includes("Slipped in."))).toBe(false);
		expect(messages.some((m) => textOf(m).includes("Edit while stopping."))).toBe(false);
		expect(messages.some((m) => m.role === "assistant" && m.stopReason === "aborted")).toBe(false);
	});

	it("shutdown's fallback (the abort hung) drops a queued note as run_ended", async () => {
		const thinking = untilAborted();
		const { run, factory } = await create("note-shutdown-hung", [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			thinking.step,
			fauxAssistantMessage(fauxText("never")),
		]);
		run.start();
		await thinking.called;
		await run.handle({ type: "note", runId: run.runId, text: "Keep a.txt short." });
		const session = factory.sessions[0]!.session;
		const realAbort = session.abort.bind(session);
		const hung = deferred();
		session.abort = async () => {
			await hung.promise;
			await realAbort();
		};
		vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(await run.shutdown("The server shut down (SIGTERM)", 200)).toBe("timed_out");

		const events = run.trace.events;
		const dropped = ofType(events, "intervention_dropped");
		expect(dropped).toEqual([expect.objectContaining({ reason: "run_ended" })]);
		const ended = ofType(events, "run_ended");
		expect(ended).toEqual([expect.objectContaining({ reason: "shutdown" })]);
		expect(dropped[0]!.seq).toBeLessThan(ended[0]!.seq);
		// the hung abort finishes after all: the trace is sealed, nothing more is written
		const count = events.length;
		hung.resolve();
		await run.settled();
		expect(run.trace.events).toHaveLength(count);
		expect(session.messages.some((m) => textOf(m).includes("Keep a.txt short."))).toBe(false);
	});
});

describe("note queue with the scripted demo agent", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	const repo = join(import.meta.dirname, "../../..");
	const python = join(repo, "tasks", ".venv", "bin");

	async function demoRun(runId: string, pauseAfterPlan: boolean) {
		if (!process.env.PATH?.startsWith(python)) process.env.PATH = `${python}:${process.env.PATH}`;
		const root = mkdtempSync(join(tmpdir(), "vcm-notes-demo-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const run = await Run.create({
			runId,
			runDir: join(root, runId),
			task: loadTask(join(repo, "tasks", DEMO_TASK)),
			createSession: demoSessionFactory(1_000_000),
			pauseAfterPlan,
		});
		cleanups.push(() => run.dispose());
		return run;
	}

	it("a note at the plan hold, then Stop: intervention_dropped {reason: stop}", async () => {
		const run = await demoRun("demo-note-stop", true);
		run.start();
		await heldAt(run, "after_plan");
		await run.handle({ type: "note", runId: run.runId, text: "Round half up." });
		await run.handle({ type: "stop", runId: run.runId });
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([expect.objectContaining({ reason: "stop" })]);
		expect(ofType(run.trace.events, "intervention_delivered")).toEqual([]);
		expect(reduceTrace(run.trace.events).status).toBe("aborted");
	});

	it("two notes at a hold, then Redo: the redo prompt carries both, delivered via prompt", async () => {
		const run = await demoRun("demo-note-redo", false);
		run.trace.subscribe((event) => {
			if (event.type === "attempt_started" && event.attempt.attemptId === "M1.1") {
				void run.handle({ type: "set_pause_at_boundary", runId: run.runId, value: true });
			}
		});
		run.start();
		await heldAt(run, "after_finish", "M1");
		await run.handle({ type: "note", runId: run.runId, text: "Keep the money helpers small." });
		await run.handle({ type: "note", runId: run.runId, text: "Name the tests clearly." });
		const before = run.trace.events.at(-1)!.seq;
		await run.revise("M1.1", [], undefined);
		await waitFor(run.trace.events, run, (e) => e.type === "attempt_started" && e.seq > before);
		const state = reduceTrace(run.trace.events);
		expect(state.interventions.filter((i) => i.kind === "note").map((i) => i.deliveredVia)).toEqual([
			"prompt",
			"prompt",
		]);
		await run.stop();
		expect(ofType(run.trace.events, "intervention_dropped")).toEqual([]);
	});
});
