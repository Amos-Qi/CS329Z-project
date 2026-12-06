// @vitest-environment happy-dom
/**
 * Where a note to the agent stands (K-note web; steering-stop §2.4 "Web (Track B)"; D4), the same in the Steps tab,
 * the Log and the summary: queued while it may still reach the agent (live only); never delivered, and why (the
 * run was stopped first, the run ended first, or an older trace that recorded neither); carried into a later
 * prompt (the redo's, the one after a goal change, or simply the next one); delivered when the agent continued at
 * a hold. A note steered as usual reads as before. Synthetic traces in the shape the server writes
 * (intervention_delivered with `via`, intervention_dropped with its reason) and the older shape without them.
 */
import {
	type GoalContract,
	type ModuleVersion,
	type NoteDeliveryVia,
	type NoteDropReason,
	type PlanGoalNode,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogView } from "../src/components/LogView.tsx";
import { ModuleCard, RunSummary } from "../src/components/ModuleCard.tsx";
import { buildPanel, type Panel, type StepView } from "../src/model/panel.ts";
import { bindActions, type Ui, type UiState, UiStore } from "../src/state/ui.ts";

const T0 = 1_000_000;

const leaf = (id: string, goal: string): PlanGoalNode => ({
	id,
	goal,
	description: `${goal}.`,
	input: [],
	output: [],
	children: [],
	moduleId: id,
});
const TREE: PlanGoalNode = {
	id: "root",
	goal: "Add discount codes",
	description: "Add discount codes.",
	input: [],
	output: [],
	children: [leaf("M1", "Discount model"), leaf("M2", "Cart integration")],
};
const contract = (goal: string): GoalContract => ({ goal, description: `${goal}.`, input: [], output: [] });

/** A synthetic trace builder: every event is one second after the previous one. */
function trace() {
	const events: TraceEvent[] = [];
	let attempt: string | null = null;
	const time = () => T0 + 1000 * events.length;
	const push = (body: TraceEventBody) => {
		events.push({ ...body, seq: events.length, t: time() } as TraceEvent);
	};
	const version = (moduleId: string): ModuleVersion => ({
		moduleId,
		version: 1,
		author: "agent",
		createdAt: time(),
		title: `Module ${moduleId}`,
		label: `L${moduleId}`,
		purpose: `Purpose of ${moduleId}`,
		instructions: `Do ${moduleId}`,
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation: [`${moduleId} works`],
	});
	const b = {
		events,
		start() {
			push({
				type: "run_started",
				run: { runId: "r1", taskId: "toy", model: "m", workspace: "/ws" },
				prompt: "Add discount codes",
			});
			return b;
		},
		plan(order = ["M1", "M2"]) {
			push({
				type: "plan_version",
				plan: { version: 1, moduleOrder: order, author: "agent", createdAt: time(), tree: TREE },
				modules: order.map(version),
			});
			return b;
		},
		begin(moduleId: string, n = 1) {
			attempt = `${moduleId}.${n}`;
			push({
				type: "attempt_started",
				attempt: { attemptId: attempt, moduleId, moduleVersion: 1, n, status: "running", startedAt: time() },
			});
			return b;
		},
		finish(moduleId: string, n = 1) {
			push({
				type: "attempt_ended",
				attemptId: `${moduleId}.${n}`,
				status: "completed",
				summary: `${moduleId} done`,
				validation: [{ criterion: `${moduleId} works`, met: true }],
			});
			attempt = null;
			return b;
		},
		/** The attempt the run's end closed (Stop, or the run ending under it). */
		close(moduleId: string, cause: "stop" | "unfinished") {
			push({ type: "attempt_ended", attemptId: `${moduleId}.1`, status: "abandoned", cause });
			attempt = null;
			return b;
		},
		note(interventionId: string, note: string) {
			push({ type: "intervention", intervention: { interventionId, kind: "note", note, at: time() } });
			return b;
		},
		delivered(interventionId: string, via?: NoteDeliveryVia) {
			push({ type: "intervention_delivered", interventionId, ...(via ? { via } : {}) });
			return b;
		},
		dropped(interventionId: string, reason: NoteDropReason) {
			push({ type: "intervention_dropped", interventionId, reason });
			return b;
		},
		redo(moduleId: string, attemptIds: string[]) {
			push({ type: "intervention", intervention: { interventionId: "r1", kind: "revise", moduleId, at: time() } });
			push({
				type: "attempts_invalidated",
				attemptIds,
				reason: `The overseer revised ${moduleId}`,
				cause: "redo",
			});
			attempt = null;
			return b;
		},
		editGoal(nodeId: string) {
			push({
				type: "intervention",
				intervention: {
					interventionId: "g1",
					kind: "edit_goal",
					at: time(),
					goal: { nodeId, planVersion: 1, before: contract("Cart integration"), after: contract("Cart with stacking") },
				},
			});
			return b;
		},
		/** A goal repair's planner run (a server without edit_goal records only this when the repair fails). */
		repairPlanning(nodeId: string, status: "completed" | "failed") {
			push({
				type: "planning_started",
				planningId: "p1",
				kind: "repair",
				nodeId,
				limits: { maxDepth: 3, maxNodes: 24 },
			});
			push({
				type: "planning_ended",
				planningId: "p1",
				status,
				durationMs: 1000,
				checked: 1,
				calls: 1,
				usage: { tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 },
			});
			return b;
		},
		repairFailed() {
			push({ type: "goal_repair_ended", interventionId: "g1", outcome: "failed", error: "planner gave up" });
			return b;
		},
		hold(moduleId: string) {
			push({ type: "boundary_paused", boundaryId: "b1", boundary: "before_start", moduleId });
			return b;
		},
		resume() {
			push({ type: "boundary_resumed", boundaryId: "b1", decision: "continue" });
			return b;
		},
		stop() {
			push({ type: "intervention", intervention: { interventionId: "s1", kind: "stop", at: time() } });
			return b;
		},
		end(status: "completed" | "aborted" | "error", reason: "done" | "stopped" | "incomplete_plan") {
			push({ type: "run_ended", status, reason });
			return b;
		},
	};
	return b;
}

function panelOf(events: TraceEvent[], live = false): Panel {
	return buildPanel(reduceTrace(events), {
		events,
		now: (events.at(-1)?.t ?? T0) + 500,
		replaying: false,
		...(live ? { control: { runId: "r1", live: true, busy: false, pauseAtBoundary: false } } : {}),
	});
}

function uiOf(init: Partial<UiState> = {}): Ui {
	const store = new UiStore(init);
	return { ...bindActions(store), s: store.state };
}

const row = (panel: Panel, id: string) => panel.events.find((e) => e.id === id);
/** Text content of rendered markup (tags dropped). */
const text = (html: string) => html.replace(/<[^>]+>/g, "");
/** The note's step in a module's Steps tab. */
const noteStep = (panel: Panel, moduleId: string, id = "i1") =>
	panel.byId[moduleId]?.steps.find(
		(s): s is Extract<StepView, { kind: "you" }> => s.kind === "you" && s.interventionId === id,
	);
const card = (panel: Panel, moduleId: string, exp?: string) =>
	renderToStaticMarkup(
		createElement(ModuleCard, {
			panel,
			ui: uiOf({ sel: moduleId, pinned: true, evOpen: true, exp: exp ?? null }),
			mod: panel.byId[moduleId]!,
		}),
	);
const log = (panel: Panel, lexp: string | null = null) =>
	renderToStaticMarkup(createElement(LogView, { panel, ui: uiOf({ view: "log", lexp }) }));
const summary = (panel: Panel) =>
	renderToStaticMarkup(createElement(RunSummary, { panel, ui: uiOf(), summary: panel.summary! }));

describe("a note that never reached the agent", () => {
	/** A note queued while M1 runs, then Stop: the server drops it. */
	const stopped = () =>
		trace()
			.start()
			.plan()
			.begin("M1")
			.note("i1", "Use integer cents")
			.stop()
			.dropped("i1", "stop")
			.close("M1", "stop")
			.end("aborted", "stopped");

	it("stopped first: 'Not delivered · the run was stopped first' in the Log row, its detail and the step", () => {
		const panel = panelOf(stopped().events);
		const words = "Not delivered · the run was stopped first";
		expect(row(panel, "u:i1")).toMatchObject({
			text: "Note to agent · by you",
			queued: false,
			delivery: { kind: "dropped", reason: "stop", words },
			detail: { kind: "text", head: `by you · ${words}`, text: "Use integer cents" },
		});
		expect(noteStep(panel, "M1")).toMatchObject({ queued: false, delivery: { kind: "dropped", reason: "stop" } });
		const html = card(panel, "M1", noteStep(panel, "M1")?.key);
		expect(html).toContain(`data-tip="${words}"`);
		expect(html).toContain('class="sum-nd"');
		expect(text(html)).toContain(`by you · ${words}`);
		const rows = log(panel, "u:i1");
		expect(rows).toContain(", not delivered · the run was stopped first");
		expect(text(rows)).toContain("not delivered");
	});

	it("stopped first: the summary says it was not delivered and why", () => {
		const panel = panelOf(stopped().events);
		const iv = panel.summary!.interventions.find((i) => i.id === "i1");
		expect(iv).toMatchObject({
			undelivered: true,
			undeliveredWhy: "Not delivered · the run was stopped first",
			delivery: { kind: "dropped", reason: "stop" },
		});
		const html = summary(panel);
		expect(html).toContain(
			'aria-label="0:03, Note to the agent: Use integer cents, not delivered · the run was stopped first"',
		);
		expect(html).toContain(
			'data-tip="Note to the agent: Use integer cents · Not delivered · the run was stopped first"',
		);
		// the Log's summary row: its badge and its detail
		const rows = log(panel, "sum:i:i1");
		expect(rows).toContain('data-tip="Not delivered · the run was stopped first"');
		expect(text(rows)).toContain("Note to the agent · by you · Not delivered · the run was stopped first");
	});

	it("with no text: the Log summary's row says why in words once, its chip hidden from screen readers", () => {
		const b = trace()
			.start()
			.plan()
			.begin("M1")
			.note("i1", "  ")
			.stop()
			.dropped("i1", "stop")
			.close("M1", "stop")
			.end("aborted", "stopped");
		const rows = log(panelOf(b.events));
		expect(rows).toContain('<span class="sr-only">, not delivered · the run was stopped first</span>');
		expect(rows).toContain(
			'<span class="sum-nd" data-tip="Not delivered · the run was stopped first" aria-hidden="true">not delivered</span>',
		);
	});

	it("the run ended first: 'Not delivered · the run ended first'", () => {
		const b = trace()
			.start()
			.plan()
			.begin("M1")
			.note("i1", "Use integer cents")
			.close("M1", "unfinished")
			.dropped("i1", "run_ended")
			.end("error", "incomplete_plan");
		const panel = panelOf(b.events);
		const words = "Not delivered · the run ended first";
		expect(row(panel, "u:i1")?.delivery).toEqual({ kind: "dropped", reason: "run_ended", words });
		expect(noteStep(panel, "M1")?.delivery?.words).toBe(words);
		expect(panel.summary!.interventions.find((i) => i.id === "i1")?.undeliveredWhy).toBe(words);
	});

	it("an older trace that recorded neither its delivery nor its drop: 'Not delivered'", () => {
		const b = trace().start().plan().begin("M1").note("i1", "Use integer cents").finish("M1");
		const panel = panelOf(b.begin("M2").finish("M2").end("completed", "done").events);
		expect(row(panel, "u:i1")).toMatchObject({
			queued: false,
			delivery: { kind: "dropped", reason: "unknown", words: "Not delivered" },
			detail: { head: "by you · Not delivered" },
		});
		expect(panel.summary!.interventions.find((i) => i.id === "i1")).toMatchObject({
			undelivered: true,
			undeliveredWhy: "Not delivered",
		});
	});
});

describe("a note carried into a later prompt", () => {
	it("after a redo: 'Delivered with the redo prompt'", () => {
		const b = trace()
			.start()
			.plan()
			.begin("M1")
			.note("i1", "Use integer cents")
			.redo("M1", ["M1.1"])
			.delivered("i1", "prompt")
			.begin("M1", 2)
			.finish("M1", 2);
		const panel = panelOf(b.begin("M2").finish("M2").end("completed", "done").events);
		const words = "Delivered with the redo prompt";
		expect(row(panel, "u:i1")).toMatchObject({
			queued: false,
			delivery: { kind: "carried", words },
			detail: { head: `by you · ${words}` },
		});
		const iv = panel.summary!.interventions.find((i) => i.id === "i1");
		expect(iv).toMatchObject({ undelivered: false, delivery: { kind: "carried", words } });
		expect(iv?.undeliveredWhy).toBeUndefined();
		expect(summary(panel)).toContain(`Use integer cents, ${words.toLowerCase()}"`);
		// no "not delivered" chip anywhere
		expect(log(panel)).not.toContain('class="sum-nd"');
	});

	it("after a goal change: 'Delivered after the goal change'", () => {
		const b = trace()
			.start()
			.plan()
			.begin("M1")
			.note("i1", "Use integer cents")
			.editGoal("M2")
			.repairFailed()
			.delivered("i1", "prompt")
			.finish("M1");
		const panel = panelOf(b.begin("M2").finish("M2").end("completed", "done").events);
		expect(row(panel, "u:i1")?.delivery).toEqual({ kind: "carried", words: "Delivered after the goal change" });
	});

	it("after a goal change whose failed repair recorded only its planning: 'Delivered after the goal change'", () => {
		// an earlier redo is not the cause: the later failed repair is (a server without edit_goal)
		const b = trace()
			.start()
			.plan()
			.begin("M1")
			.redo("M1", ["M1.1"])
			.begin("M1", 2)
			.finish("M1", 2)
			.note("i1", "Use integer cents")
			.repairPlanning("M2", "failed")
			.delivered("i1", "prompt");
		const panel = panelOf(b.begin("M2").finish("M2").end("completed", "done").events);
		expect(row(panel, "u:i1")?.delivery).toEqual({ kind: "carried", words: "Delivered after the goal change" });
		const plain = trace().start().plan().begin("M1").note("i1", "Use integer cents").repairPlanning("M2", "failed");
		const later = panelOf(plain.delivered("i1", "prompt").finish("M1").end("completed", "done").events);
		expect(row(later, "u:i1")?.delivery).toEqual({ kind: "carried", words: "Delivered after the goal change" });
	});

	it("with no redo or goal change before it: 'Delivered with the next prompt'", () => {
		const b = trace().start().plan().begin("M1").note("i1", "Use integer cents").delivered("i1", "prompt");
		const panel = panelOf(b.finish("M1").begin("M2").finish("M2").end("completed", "done").events);
		expect(row(panel, "u:i1")?.delivery).toEqual({ kind: "carried", words: "Delivered with the next prompt" });
		expect(noteStep(panel, "M1")?.delivery?.words).toBe("Delivered with the next prompt");
	});

	it("at a hold: 'Delivered when the agent continued'", () => {
		const b = trace()
			.start()
			.plan()
			.begin("M1")
			.finish("M1")
			.hold("M2")
			.note("i1", "Use integer cents")
			.resume()
			.delivered("i1", "boundary");
		const panel = panelOf(b.begin("M2").finish("M2").end("completed", "done").events);
		const words = "Delivered when the agent continued";
		expect(row(panel, "u:i1")).toMatchObject({
			delivery: { kind: "boundary", words },
			detail: { head: `by you · ${words}` },
		});
		expect(panel.summary!.interventions.find((i) => i.id === "i1")?.delivery?.words).toBe(words);
	});
});

describe("a note steered as usual, or still queued", () => {
	it.each([undefined, "steer"] as const)("delivered (via %s): reads as before, with no fate", (via) => {
		const b = trace().start().plan().begin("M1").note("i1", "Use integer cents").delivered("i1", via);
		const panel = panelOf(b.finish("M1").begin("M2").finish("M2").end("completed", "done").events);
		const r = row(panel, "u:i1");
		expect(r).toMatchObject({ queued: false, detail: { head: "by you" } });
		expect(r?.delivery).toBeUndefined();
		const step = noteStep(panel, "M1");
		expect(step?.delivery).toBeUndefined();
		expect(card(panel, "M1")).not.toContain('class="sum-nd"');
		const iv = panel.summary!.interventions.find((i) => i.id === "i1");
		expect(iv).toMatchObject({ undelivered: false });
		expect(iv?.delivery).toBeUndefined();
		expect(summary(panel)).toContain('aria-label="0:03, Note to the agent: Use integer cents"');
	});

	it("queued while live: 'queued' in the row, its detail and the step; never delivered once the trace ends", () => {
		const b = trace().start().plan().begin("M1").note("i1", "Use integer cents");
		const panel = panelOf(b.events, true);
		expect(row(panel, "u:i1")).toMatchObject({ queued: true, detail: { head: "by you · queued" } });
		expect(row(panel, "u:i1")?.delivery).toBeUndefined();
		expect(noteStep(panel, "M1")).toMatchObject({ queued: true });
		const html = card(panel, "M1");
		expect(html).toContain('data-tip="Queued"');
		expect(html).toContain("Use integer cents, queued");
		expect(log(panel)).toContain('<span class="sr-only">, queued</span>');
		// the run ended with nothing recorded about it: not delivered
		const ended = panelOf(b.close("M1", "unfinished").end("error", "incomplete_plan").events);
		expect(row(ended, "u:i1")?.queued).toBe(false);
		expect(row(ended, "u:i1")?.delivery?.words).toBe("Not delivered");
	});
});
