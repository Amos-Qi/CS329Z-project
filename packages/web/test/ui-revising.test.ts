// @vitest-environment happy-dom
/**
 * The UI store and the editors while the plan is revised after a goal change, or a redo is set up (web-live-gaps
 * T3), and right after a goal repair (T10): nothing is sent while the server is busy and open editors keep your
 * text; a Change whose instructions a repair rewrote while it was open asks you to check before it overwrites
 * them; a server error ends GoalDetails' "Goal revision requested"; the open goal folders survive a new plan
 * version of the same run.
 *
 * Synthetic traces: plan v1 tree M1, M2{M2.1, M2.2}, M3; M1 done, M2.1 running; a change to M2 whose repair
 * rewrites M3 and drops M2.2 (its goal goes into a new M2.3), in the shape today's server records it.
 */
import {
	type Author,
	goalRepairInvalidation,
	goalRepairRationale,
	legacyGoalEditNote,
	type ModuleVersion,
	type PlanGoalNode,
	type PlanVersion,
	type RunControlState,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, RedoPanel } from "../src/components/Editors.tsx";
import { GoalDetails } from "../src/components/GoalDetails.tsx";
import type { Controls } from "../src/controls.ts";
import { buildPanel, type Panel } from "../src/model/panel.ts";
import { bindActions, type Ui, UiStore } from "../src/state/ui.ts";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("../src/ui/announce.tsx", async (original) => ({
	...(await original<typeof import("../src/ui/announce.tsx")>()),
	toast: (msg: string) => {
		toasts.push(msg);
	},
}));

const T0 = 1_000_000;

const node = (id: string, goal: string, children: PlanGoalNode[] = []): PlanGoalNode => ({
	id,
	goal,
	description: `${goal}.`,
	input: [],
	output: [],
	children,
	...(children.length ? {} : { moduleId: id }),
});
const TREE1 = node("root", "Add discount codes to the cart", [
	node("M1", "Discount model"),
	node("M2", "Cart integration", [node("M2.1", "Apply code"), node("M2.2", "Round totals")]),
	node("M3", "Tests"),
]);
/** After the change to M2: M2.2's goal went into a new M2.3. */
const TREE2 = node("root", "Add discount codes to the cart", [
	node("M1", "Discount model"),
	node("M2", "Cart integration with stacking", [node("M2.1", "Apply code"), node("M2.3", "Stack and round codes")]),
	node("M3", "Tests"),
]);
/** A re-plan without the M2 branch (its leaves now at the top level). */
const TREE3 = node("root", "Add discount codes to the cart", [
	node("M1", "Discount model"),
	node("M2.1", "Apply code"),
	node("M3", "Tests"),
]);

function trace() {
	const events: TraceEvent[] = [];
	const time = () => T0 + 1000 * events.length;
	const push = (body: TraceEventBody) => {
		events.push({ ...body, seq: events.length, t: time() } as TraceEvent);
		return b;
	};
	const version = (moduleId: string, v = 1, author: Author = "agent"): ModuleVersion => ({
		moduleId,
		version: v,
		author,
		createdAt: time(),
		title: `Module ${moduleId}`,
		purpose: `Purpose of ${moduleId}`,
		instructions: `Do ${moduleId} (v${v})`,
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation: [`${moduleId} works`],
	});
	const b = {
		events,
		start: () =>
			push({
				type: "run_started",
				run: { runId: "r1", taskId: "toy-shop-discounts", model: "m", workspace: "/ws" },
				prompt: "Add discount codes to the cart",
			}),
		plan: (tree: PlanGoalNode, order: string[], extra: Partial<PlanVersion> = {}, modules?: ModuleVersion[]) =>
			push({
				type: "plan_version",
				plan: { version: 1, moduleOrder: order, author: "agent", createdAt: time(), tree, ...extra },
				modules: modules ?? order.map((id) => version(id)),
			}),
		begin: (moduleId: string, n = 1) =>
			push({
				type: "attempt_started",
				attempt: { attemptId: `${moduleId}.${n}`, moduleId, moduleVersion: 1, n, status: "running", startedAt: time() },
			}),
		finish: (moduleId: string, n = 1) =>
			push({ type: "attempt_ended", attemptId: `${moduleId}.${n}`, status: "completed", summary: "done" }),
		/** Today's server's record of the change to M2: plan v2 (author user), the invalidation, the post-success note. */
		repair: () =>
			b
				.plan(
					TREE2,
					["M1", "M2.1", "M2.3", "M3"],
					{ version: 2, author: "user", rationale: goalRepairRationale("M2") },
					[version("M2.3", 1, "user"), version("M3", 2, "user")],
				)
				.push({ type: "attempts_invalidated", attemptIds: ["M2.1.1"], reason: goalRepairInvalidation("M2") })
				.push({
					type: "intervention",
					intervention: {
						interventionId: "i1",
						kind: "edit_instructions",
						moduleId: "M2",
						note: legacyGoalEditNote("M2"),
						at: time(),
					},
				}),
		push,
	};
	return b;
}

/** M1 done, M2.1 running. */
const midRun = () => trace().start().plan(TREE1, ["M1", "M2.1", "M2.2", "M3"]).begin("M1").finish("M1").begin("M2.1");

const LIVE: RunControlState = { runId: "r1", live: true, busy: false, pauseAtBoundary: false };
const BUSY: RunControlState = { ...LIVE, busy: true };

function panelOf(events: TraceEvent[], control: RunControlState = LIVE): Panel {
	return buildPanel(reduceTrace(events), { events, now: (events.at(-1)?.t ?? T0) + 500, replaying: false, control });
}

const sent: string[] = [];
const controls: Controls = {
	armPause: (on) => sent.push(`pause ${on}`) > 0,
	continueRun: () => sent.push("continue") > 0,
	change: (id, text) => sent.push(`change ${id} ${text}`) > 0,
	changeGoal: (edit) => sent.push(`goal ${edit.nodeId}`) > 0,
	correct: (id, text) => sent.push(`correct ${id} ${text}`) > 0,
	note: (text) => sent.push(`note ${text}`) > 0,
	redo: (id) => sent.push(`redo ${id}`) > 0,
	stop: () => sent.push("stop") > 0,
};

function storeFor(panel: Panel): UiStore {
	const store = new UiStore();
	store.panel = panel;
	store.controls = controls;
	store.reconcile();
	return store;
}
const uiOf = (store: UiStore): Ui => ({ ...bindActions(store), s: store.state });
const text = (html: string) => html.replace(/<[^>]+>/g, "");

beforeEach(() => {
	sent.length = 0;
	toasts.length = 0;
});

describe("UiStore while the server is busy", () => {
	it("saving an editor sends nothing and keeps it open with your text", () => {
		const b = midRun();
		const store = storeFor(panelOf(b.events));
		store.openEditor("change", "M3");
		store.setEditorField("text", "Test stacked codes too");
		store.panel = panelOf(b.events, BUSY);
		store.reconcile();
		store.saveEditor();
		expect(sent).toEqual([]);
		expect(store.state.editor).toMatchObject({ kind: "change", id: "M3", text: "Test stacked codes too" });
		expect(toasts).toEqual(["Wait until the plan revision finishes · your text stays here"]);
		// a correction for the module the repair interrupted waits the same way
		store.openEditor("correct", "M2.1");
		store.setEditorField("text", "Round half up");
		store.saveEditor();
		expect(sent).toEqual([]);
		expect(store.state.editor).toMatchObject({ kind: "correct", text: "Round half up" });
	});

	it("keeps an open Change editor through the repair (reconcile waits), then says why it closed", () => {
		const b = midRun();
		const store = storeFor(panelOf(b.events));
		store.openEditor("change", "M2.2");
		store.setEditorField("text", "Round half up");
		// busy: M2.2 can no longer be changed for now, but the editor waits with the rest
		store.panel = panelOf(b.events, BUSY);
		expect(store.panel.byId["M2.2"]!.canChange).toBe(false);
		store.reconcile();
		expect(store.state.editor).toMatchObject({ kind: "change", id: "M2.2" });
		expect(toasts).toEqual([]);
		// the repair dropped M2.2: the editor closes into a draft, and says so
		b.repair();
		store.panel = panelOf(b.events, BUSY);
		store.reconcile();
		expect(store.state.editor).not.toBeNull();
		store.panel = panelOf(b.events);
		store.reconcile();
		expect(store.state.editor).toBeNull();
		expect(store.state.drafts["change:M2.2"]?.text).toBe("Round half up");
		expect(toasts).toEqual(["M2.2 left the plan in the goal change, so your change was kept as a draft"]);
	});

	it("sends no redo, note, Continue or pause while busy", () => {
		const b = midRun();
		const store = storeFor(panelOf(b.events));
		store.openEditor("redo", "M1");
		store.set({ noteDraft: "Keep the API small" });
		store.panel = panelOf(b.events, BUSY);
		store.reconcile();
		store.redoGo();
		expect(toasts).toEqual(["The plan is being revised after your goal change · redo when it has finished"]);
		expect(store.state.editor).toMatchObject({ kind: "redo", id: "M1" });
		store.sendNote();
		expect(store.state.noteDraft).toBe("Keep the API small");
		expect(toasts.at(-1)).toBe("Wait until the plan revision finishes · your note stays here");
		store.continueRun();
		store.togglePause(true, "pausebtn");
		expect(store.changeGoal({ planVersion: 1, nodeId: "M2", goal: "x", description: "", input: [], output: [] })).toBe(
			false,
		);
		expect(sent).toEqual([]);
		// a redo being set up words the wait for it
		b.push({
			type: "intervention",
			intervention: { interventionId: "r1", kind: "revise", moduleId: "M1", attemptId: "M1.1", at: T0 },
		});
		store.panel = panelOf(b.events, BUSY);
		store.redoGo();
		expect(toasts.at(-1)).toBe("A redo is being set up · try again when it has started");
		store.sendNote();
		expect(toasts.at(-1)).toBe("Wait until the redo has started · your note stays here");
		expect(sent).toEqual([]);
	});
});

describe("a Change whose instructions a goal repair rewrote while it was open", () => {
	it("does not overwrite them unseen: the editor says so, the first Save asks you to check, the second sends", () => {
		const b = midRun();
		const store = storeFor(panelOf(b.events));
		store.openEditor("change", "M3");
		expect(store.state.editor?.base).toBe(1);
		store.setEditorField("text", "Test stacked codes too");
		b.repair();
		store.panel = panelOf(b.events);
		store.reconcile();
		const m3 = store.panel.byId.M3!;
		expect(m3).toMatchObject({ canChange: true, cur: { v: 2, by: "repair" } });
		const editor = () => renderToStaticMarkup(createElement(Editor, { panel: store.panel!, ui: uiOf(store), mod: m3 }));
		expect(text(editor())).toContain("Instructions changed to v2 by goal repair since you opened this");
		store.saveEditor();
		expect(sent).toEqual([]);
		expect(store.state.editor).toMatchObject({ id: "M3", text: "Test stacked codes too", base: 2 });
		expect(toasts).toEqual([
			"M3's instructions changed to v2 (by goal repair) while you edited · check your text and save again",
		]);
		expect(text(editor())).not.toContain("since you opened this");
		store.saveEditor();
		expect(sent).toEqual(["change M3 Test stacked codes too"]);
		expect(store.state.editor).toBeNull();
	});

	it("keeps the version a draft started from", () => {
		const b = midRun();
		const store = storeFor(panelOf(b.events));
		store.openEditor("change", "M3");
		store.setEditorField("text", "Draft text");
		store.closeEditor(true);
		expect(store.state.drafts["change:M3"]).toEqual({ text: "Draft text", note: "", base: 1 });
		b.repair();
		store.panel = panelOf(b.events);
		store.openEditor("change", "M3");
		expect(store.state.editor).toMatchObject({ text: "Draft text", base: 1 });
	});
});

describe("the editors while the server is busy", () => {
	const render = (panel: Panel, store: UiStore, id: string) =>
		renderToStaticMarkup(
			createElement(store.state.editor?.kind === "redo" ? RedoPanel : Editor, {
				panel,
				ui: uiOf(store),
				mod: panel.byId[id]!,
			}),
		);

	it("say what sending waits for, and mark the send button aria-disabled", () => {
		const b = midRun();
		const free = panelOf(b.events);
		const busy = panelOf(b.events, BUSY);
		const store = storeFor(free);
		store.openEditor("change", "M3");
		expect(render(free, store, "M3")).not.toContain("waits until");
		expect(render(free, store, "M3")).not.toContain("aria-disabled");
		let html = render(busy, store, "M3");
		expect(text(html)).toContain("Saving waits until the plan revision finishes");
		expect(html).toMatch(/aria-disabled="true"[^>]*data-k="edsave"|data-k="edsave"[^>]*aria-disabled="true"/);
		store.openEditor("correct", "M2.1");
		html = render(busy, store, "M2.1");
		expect(text(html)).toContain("Sending waits until the plan revision finishes");
		expect(text(html)).not.toContain("Reaches the agent");
		store.openEditor("redo", "M1");
		html = render(busy, store, "M1");
		expect(text(html)).toContain("Redo waits until the plan revision finishes");
		expect(html).toMatch(/data-k="rdgo"[^>]*aria-disabled="true"|aria-disabled="true"[^>]*data-k="rdgo"/);
	});
});

describe("the open goal folders after a new plan version", () => {
	it("keep the goals the new plan still has; another run starts with none open", () => {
		const b = midRun();
		const store = storeFor(panelOf(b.events));
		store.toggleGoal("M2");
		expect(store.state.goalPath).toEqual(["M2"]);
		b.repair();
		store.panel = panelOf(b.events);
		store.reconcile();
		expect(store.state.goalPath).toEqual(["M2"]);
		// a plan without the M2 branch drops it
		b.plan(TREE3, ["M1", "M2.1", "M3"], { version: 3 });
		store.panel = panelOf(b.events);
		store.reconcile();
		expect(store.state.goalPath).toEqual([]);
		// another run: nothing carries over
		store.toggleGoal("M2.1");
		const other = midRun();
		other.events[0] = {
			...other.events[0],
			run: { runId: "r2", taskId: "t", model: "m", workspace: "/ws" },
		} as TraceEvent;
		store.panel = panelOf(other.events);
		store.reconcile();
		expect(store.state.goalPath).toEqual([]);
	});
});

describe("GoalDetails after a server error", () => {
	let host: HTMLElement;
	let root: Root;
	beforeEach(() => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
	});
	afterEach(() => {
		act(() => root.unmount());
		host.remove();
	});

	it("stops saying 'Goal revision requested' when the server refuses the change (ui.serverError)", () => {
		const b = midRun();
		const panel = panelOf(b.events);
		const store = storeFor(panel);
		const node = TREE1.children[1]!;
		const draw = () => act(() => root.render(createElement(GoalDetails, { panel, ui: uiOf(store), node })));
		draw();
		act(() => host.querySelector<HTMLButtonElement>('[data-k="goal-change"]')!.click());
		const field = host.querySelector<HTMLTextAreaElement>("#goalTitle")!;
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Stack two codes");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => host.querySelector<HTMLFormElement>("#goalEditor")!.requestSubmit());
		expect(sent).toEqual(["goal M2"]);
		expect(host.textContent).toContain("Goal revision requested");
		// a re-render with nothing new keeps it
		draw();
		expect(host.textContent).toContain("Goal revision requested");
		// the server refused it before it turned busy: not pending any more, the draft stays
		act(() => store.serverError());
		expect(store.state.errorSeq).toBe(1);
		draw();
		expect(host.textContent).not.toContain("Goal revision requested");
		expect(host.querySelector<HTMLTextAreaElement>("#goalTitle")?.value).toBe("Stack two codes");
	});
});
