// @vitest-environment happy-dom
/**
 * A goal change in both views (web-live-gaps T1, T2; plan X3, X4, X6). A goal edit is not a redo: its files
 * stay, the modules it set aside run again, and the summary counts a goal change instead of a redo. The change
 * itself is recorded in the Log (at the edit and at the repair's outcome), the plan row and the overview lead
 * with it, the repair's versions read "by goal repair", the summary lists `Changed goal M2` and counts it for
 * each leaf under the goal, and the goal card says when you changed it.
 *
 * Synthetic traces in the shape of the audit's sim-goal-edit (plan v1 tree M1, M2{M2.1, M2.2}, M3; M1 done;
 * M2.1 running; goal edit on M2; plan v2 adds M2.3; invalidation; reruns; end), in the shape the server will
 * write (edit_goal intervention first, plan_version author "repair" with its cause, attempts_invalidated cause
 * goal_edit, goal_repair_ended, the review hold with its cause) and in the shape it writes today (no cause, the
 * fixed rationale and reason, the post-success edit_instructions), which must read the same.
 *
 * Then the panel while the repair runs (T3: "Revising the plan", Stop only, nothing can be changed, corrected or
 * redone; a redo being set up reads the same way) and the review after it (T10: the overview opens at the review
 * hold with what the repair changed marked, the Log's held row says so).
 */

import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import {
	type AttemptCloseCause,
	type Author,
	GOAL_REVISION_SUMMARY,
	type GoalContract,
	goalRepairInvalidation,
	goalRepairRationale,
	type HoldCause,
	legacyGoalEditNote,
	type ModuleVersion,
	type PlanGoalNode,
	type PlanVersion,
	type RunControlState,
	redoRestoreRationale,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GoalDetails } from "../src/components/GoalDetails.tsx";
import { LogView } from "../src/components/LogView.tsx";
import { Metro } from "../src/components/Metro.tsx";
import { RunSummary, Work } from "../src/components/ModuleCard.tsx";
import { NowBar } from "../src/components/NowBar.tsx";
import { PlanOverview } from "../src/components/PlanOverview.tsx";
import { changeCountText, changeWords, goalTarget, planChanges, rerunWords } from "../src/model/goal-change.ts";
import { goalRow, topLevelPlan } from "../src/model/goal-navigation.ts";
import {
	buildPanel,
	GOAL_DROP_LABEL,
	GOAL_EDIT_LABEL,
	type LogEvent,
	NEVER_FINISHED_LABEL,
	type Panel,
	planLead,
	STATUS_LABEL,
} from "../src/model/panel.ts";
import { bindActions, initialUi, type Ui, UiStore, visibleEvents } from "../src/state/ui.ts";

const T0 = 1_000_000;

const node = (id: string, goal: string, children: PlanGoalNode[] = [], extra: Partial<PlanGoalNode> = {}) =>
	({
		id,
		goal,
		description: `${goal}.`,
		input: [],
		output: [],
		children,
		...(children.length ? {} : { moduleId: id }),
		...extra,
	}) as PlanGoalNode;

/** Plan v1: the audit's sim tree. */
const TREE1 = node("root", "Add discount codes to the cart", [
	node("M1", "Discount model"),
	node("M2", "Cart integration", [node("M2.1", "Apply code"), node("M2.2", "Round totals")], {
		input: ["shop/cart.py"],
	}),
	node("M3", "Tests"),
]);
/** Plan v2, after the change to M2: a new goal and one more input; the repair adds M2.3. */
const TREE2 = node("root", "Add discount codes to the cart", [
	node("M1", "Discount model"),
	node(
		"M2",
		"Cart integration with stacking",
		[node("M2.1", "Apply code"), node("M2.2", "Round totals"), node("M2.3", "Stack two codes")],
		{ description: "Cart integration.", input: ["shop/cart.py", "shop/codes.py"] },
	),
	node("M3", "Tests"),
]);
/** Plan v2 of a change to M2 whose repair dropped M2.2 (its goal went into M2.3). */
const TREE3 = node("root", "Add discount codes to the cart", [
	node("M1", "Discount model"),
	node("M2", "Cart integration with stacking", [node("M2.1", "Apply code"), node("M2.3", "Stack and round codes")], {
		description: "Cart integration.",
		input: ["shop/cart.py", "shop/codes.py"],
	}),
	node("M3", "Tests"),
]);
const contract = (n: PlanGoalNode): GoalContract => ({
	goal: n.goal,
	description: n.description,
	input: [...n.input],
	output: [...n.output],
});
const BEFORE = contract(TREE1.children[1]!);
const AFTER = contract(TREE2.children[1]!);

type Shape = "new" | "legacy";

/** A synthetic trace builder: every event is one second after the previous one. */
function trace() {
	const events: TraceEvent[] = [];
	let actions = 0;
	let boundaries = 0;
	const time = () => T0 + 1000 * events.length;
	const push = (body: TraceEventBody) => {
		events.push({ ...body, seq: events.length, t: time() } as TraceEvent);
	};
	const version = (moduleId: string, v = 1, author: Author = "agent"): ModuleVersion => ({
		moduleId,
		version: v,
		author,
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
		version,
		start() {
			push({
				type: "run_started",
				run: { runId: "r1", taskId: "toy-shop-discounts", model: "m", workspace: "/ws" },
				prompt: "Add discount codes to the cart",
			});
			return b;
		},
		plan(tree: PlanGoalNode, order: string[], extra: Partial<PlanVersion> = {}, modules?: ModuleVersion[]) {
			push({
				type: "plan_version",
				plan: { version: 1, moduleOrder: order, author: "agent", createdAt: time(), tree, ...extra },
				modules: modules ?? order.map((id) => version(id)),
			});
			return b;
		},
		/**
		 * The goal repair's plan: v2 over TREE2. new: author "repair" with its cause; legacy: author "user", no cause.
		 * `rewritten`: the modules it writes a new version of (default: every one but M1).
		 */
		repairPlan(
			shape: Shape,
			nodeId = "M2",
			tree = TREE2,
			order = ["M1", "M2.1", "M2.2", "M2.3", "M3"],
			rewritten = order.filter((id) => id !== "M1"),
		) {
			const author: Author = shape === "new" ? "repair" : "user";
			const changed = rewritten;
			return b.plan(
				tree,
				order,
				{
					version: 2,
					author,
					rationale: goalRepairRationale(nodeId),
					...(shape === "new" ? { cause: { kind: "goal_edit", nodeId, interventionId: "i1" } } : {}),
				},
				changed.map((id) => version(id, id === "M2.3" ? 1 : 2, author)),
			);
		},
		begin(moduleId: string, n = 1, moduleVersion = 1) {
			push({
				type: "attempt_started",
				attempt: {
					attemptId: `${moduleId}.${n}`,
					moduleId,
					moduleVersion,
					n,
					status: "running",
					startedAt: time(),
				},
			});
			return b;
		},
		edit(attemptId: string | null, path: string) {
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: { actionId, attemptId, tool: "edit", args: { path }, startedAt: time() },
			});
			push({
				type: "action_ended",
				actionId,
				isError: false,
				fileChanges: [{ path, kind: "edit", patch: "@@ -1 +1,2 @@\n-old\n+new\n+more" }],
			});
			return b;
		},
		/** A command still running when the goal change cut its module off (no action_ended). */
		running(attemptId: string, command: string) {
			push({
				type: "action_started",
				action: { actionId: `a${++actions}`, attemptId, tool: "bash", args: { command }, startedAt: time() },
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
			return b;
		},
		/** An attempt closed without finish_module (a failed repair: goal_revision; the run's end: stop). */
		close(attemptId: string, cause: AttemptCloseCause, summary?: string) {
			push({ type: "attempt_ended", attemptId, status: "abandoned", cause, ...(summary ? { summary } : {}) });
			return b;
		},
		/** The edit_goal intervention the server records when the repair starts (new shape only). */
		editGoal(nodeId = "M2", before = BEFORE, after = AFTER) {
			push({
				type: "intervention",
				intervention: {
					interventionId: "i1",
					kind: "edit_goal",
					at: time(),
					goal: { nodeId, planVersion: 1, before, after },
				},
			});
			return b;
		},
		/** The goal repair's invalidation: new carries its cause and intervention; legacy only today's reason. */
		invalidate(shape: Shape, ids: string[], nodeId = "M2") {
			push({
				type: "attempts_invalidated",
				attemptIds: ids,
				reason: goalRepairInvalidation(nodeId),
				...(shape === "new" ? { cause: "goal_edit" as const, interventionId: "i1" } : {}),
			});
			return b;
		},
		/** Today's server: the post-success edit_instructions with the goal's id and the fixed note. */
		legacyNote(nodeId = "M2") {
			push({
				type: "intervention",
				intervention: {
					interventionId: "i1",
					kind: "edit_instructions",
					moduleId: nodeId,
					note: legacyGoalEditNote(nodeId),
					at: time(),
				},
			});
			return b;
		},
		repairEnded(outcome: "applied" | "failed" | "stopped", extra: { affected?: string[]; error?: string } = {}) {
			push({
				type: "goal_repair_ended",
				interventionId: "i1",
				outcome,
				...(outcome === "applied" ? { planVersion: 2 } : {}),
				...extra,
			});
			return b;
		},
		hold(boundary: "after_plan" | "before_start", cause?: HoldCause, moduleId?: string) {
			push({
				type: "boundary_paused",
				boundaryId: `b${events.length}`,
				boundary,
				...(moduleId ? { moduleId } : {}),
				...(cause ? { cause } : {}),
			});
			push({ type: "boundary_resumed", boundaryId: `b${events.length - 1}`, decision: "continue" });
			return b;
		},
		/** A hold the agent waits at (no answer yet). */
		held(boundary: "after_plan" | "before_start", cause?: HoldCause, moduleId?: string) {
			push({
				type: "boundary_paused",
				boundaryId: `h${++boundaries}`,
				boundary,
				...(moduleId ? { moduleId } : {}),
				...(cause ? { cause } : {}),
			});
			return b;
		},
		/** Continue at the hold `held` started. */
		resume() {
			push({ type: "boundary_resumed", boundaryId: `h${boundaries}`, decision: "continue" });
			return b;
		},
		/** The redo's intervention alone: the server is still setting it up (abort, restore, rewind). */
		redoStarted(moduleId: string, attemptId: string) {
			push({
				type: "intervention",
				intervention: { interventionId: "r1", kind: "revise", moduleId, attemptId, at: time() },
			});
			return b;
		},
		redo(moduleId: string, ids: string[], legacy = false) {
			push({ type: "intervention", intervention: { interventionId: "r1", kind: "revise", moduleId, at: time() } });
			push({
				type: "attempts_invalidated",
				attemptIds: ids,
				reason: `The overseer revised ${moduleId}`,
				...(legacy ? {} : { cause: "redo" as const }),
			});
			return b;
		},
		stop() {
			push({ type: "intervention", intervention: { interventionId: "s1", kind: "stop", at: time() } });
			return b;
		},
		/** A correction for the running module, delivered right away. */
		correct(moduleId: string, note: string) {
			push({
				type: "intervention",
				intervention: { interventionId: "c1", kind: "correct", moduleId, note, at: time() },
			});
			push({ type: "intervention_delivered", interventionId: "c1" });
			return b;
		},
		audit() {
			push({
				type: "audit",
				report: { missingActions: [], unattributedChanges: [], assignedActions: 6, unassignedActions: 1 },
			});
			return b;
		},
		end(status: "completed" | "aborted", reason?: "done" | "stopped") {
			push({ type: "run_ended", status, ...(reason ? { reason } : {}) });
			return b;
		},
		/** Any other event. */
		raw(body: TraceEventBody) {
			push(body);
			return b;
		},
	};
	return b;
}

/** Up to the goal change: M1 done, M2.1 running with an edit to shop/cart.py, an edit outside any module. */
function upToChange() {
	return trace()
		.start()
		.plan(TREE1, ["M1", "M2.1", "M2.2", "M3"])
		.begin("M1")
		.edit("M1.1", "shop/discounts.py")
		.finish("M1")
		.begin("M2.1")
		.edit("M2.1.1", "shop/cart.py")
		.edit(null, "shop/money.py")
		.running("M2.1.1", "python -m shop.cart");
}

/** The reruns after an applied repair (the files stayed: M2.2 builds on M2.1's shop/cart.py), then the end. */
function reruns(b: ReturnType<typeof trace>) {
	return b
		.begin("M2.1", 2, 2)
		.finish("M2.1", 2)
		.begin("M2.2", 1, 2)
		.edit("M2.2.1", "shop/cart.py")
		.finish("M2.2")
		.begin("M2.3")
		.edit("M2.3.1", "shop/codes.py")
		.finish("M2.3")
		.begin("M3", 1, 2)
		.edit("M3.1", "tests/test_discounts.py")
		.finish("M3")
		.audit()
		.end("completed", "done");
}

/**
 * The change to M2 that applied. new: edit_goal → plan v2 (repair) → invalidation → goal_repair_ended → the
 * review hold (cause goal_repair); legacy: plan v2 (user) → invalidation → edit_instructions → the armed pause's
 * hold before the next module (no cause). `hold: false` leaves the holds out (they differ by design).
 */
function applied(shape: Shape, opts: { hold?: boolean; end?: boolean } = {}) {
	const { hold = false, end = true } = opts;
	const b = upToChange();
	if (shape === "new") {
		b.editGoal()
			.repairPlan("new")
			.invalidate("new", ["M2.1.1"])
			.repairEnded("applied", { affected: ["M2.1"] });
		if (hold) b.hold("after_plan", "goal_repair");
	} else {
		b.repairPlan("legacy").invalidate("legacy", ["M2.1.1"]).legacyNote();
		if (hold) b.hold("before_start", undefined, "M2.1");
	}
	return end ? reruns(b) : b;
}

/** The same run with a redo of M2.1 instead of a goal change (a real redo rewinds the files). */
function redone(legacy = false) {
	const b = upToChange().redo("M2.1", ["M2.1.1"], legacy);
	return b
		.begin("M2.1", 2)
		.finish("M2.1", 2)
		.begin("M2.2")
		.edit("M2.2.1", "shop/cart.py")
		.finish("M2.2")
		.begin("M3")
		.edit("M3.1", "tests/test_discounts.py")
		.finish("M3")
		.audit()
		.end("completed", "done");
}

const LIVE: RunControlState = { runId: "r1", live: true, busy: false, pauseAtBoundary: false };

function panelOf(events: TraceEvent[], live = false): Panel {
	return buildPanel(reduceTrace(events), {
		events,
		now: (events.at(-1)?.t ?? T0) + 500,
		replaying: false,
		...(live ? { control: LIVE } : {}),
	});
}

const row = (panel: Panel, id: string) => panel.events.find((e) => e.id === id);
const rowWith = (panel: Panel, text: string | RegExp) =>
	panel.events.find((e) => (typeof text === "string" ? e.text === text : text.test(e.text)));
const ui = (init: Parameters<typeof initialUi>[0] = {}) => ({ s: initialUi(init) }) as Ui;
/** Text content of rendered markup (tags dropped). */
const text = (html: string) => html.replace(/<[^>]+>/g, "");

describe("T1: a goal edit is not a redo", () => {
	it("counts a goal change, not a redo, in the summary's outcome", () => {
		const s = panelOf(applied("new").events).summary!;
		expect(s.counts.redos).toBe(0);
		expect(s.counts.goalEdits).toBe(1);
		expect(s.outcome).toContain("1 goal change");
		expect(s.outcome).not.toMatch(/redo/);
		// every goal and every module of the final plan finished (a tree plan leads with its goals); nothing was rewound
		expect(s.outcome).toMatch(/^3 of 3 goals done · 5 of 5 modules finished/);
	});

	it("mid-run, the module it set aside reads 'Runs again after your goal change' (not 'Replaced by redo')", () => {
		const panel = panelOf(applied("new", { end: false }).events, true);
		const m = panel.byId["M2.1"]!;
		expect(m.status).toBe("replaced");
		expect(m.replacedBy).toBe("goal_edit");
		expect(m.statusLabel).toBe(GOAL_EDIT_LABEL);
		expect(GOAL_EDIT_LABEL).toBe("Runs again after your goal change");
		// a module that never ran is just not started
		expect(panel.byId["M2.2"]!.statusLabel).toBe(STATUS_LABEL.pending);
	});

	it("keeps the set-aside attempt's files in the summary, and the link they make to the next module", () => {
		const s = panelOf(applied("new").events).summary!;
		const cart = s.files.find((f) => f.path === "shop/cart.py");
		expect(cart?.by).toContain("M2.1");
		expect(cart?.by).toContain("M2.2");
		// M2.2 edited the shop/cart.py M2.1 wrote (kept by the goal change), and the plan does not declare it
		expect(s.dependencies).toContainEqual({ from: "M2.1", to: "M2.2", via: "shop/cart.py" });
	});

	it("keeps flagging an edit outside any module made while the set-aside attempt ran (nothing was rewound)", () => {
		const flags = panelOf(applied("new").events).flags.filter((f) => f.rule === "unassigned_edit");
		expect(flags.map((f) => f.text)).toEqual(["Edit outside any module: shop/money.py"]);
	});

	it("says the module runs again in the Log row of the invalidation, its card chips and the summary row", () => {
		const live = panelOf(applied("new", { end: false }).events, true);
		const x = rowWith(live, /^Runs again: /);
		expect(x).toMatchObject({ text: "Runs again: M2.1 #1 (goal M2 changed)", glyph: "replaced", mods: ["M2.1"] });
		expect(x?.detail).toMatchObject({
			kind: "text",
			text: `${goalRepairInvalidation("M2")}\nFiles are kept; the module runs again.`,
		});
		expect(live.events.some((e) => e.text.startsWith("Replaced "))).toBe(false);
		const summaryRow = live.byId["M2.1"]!;
		expect(summaryRow.attempts).toEqual([
			// the card shows it until the module runs again
			{ attemptId: "M2.1.1", n: 1, status: "invalidated", replaced: true, cause: "goal_edit", current: true },
		]);
		const done = panelOf(applied("new").events);
		const card = renderToStaticMarkup(createElement(Work, { panel: done, ui: ui({ sel: "M2.1" }) }));
		expect(card).toContain("Attempts: #1 re-run after goal change, #2 shown");
		expect(card).not.toContain("replaced by redo");
	});

	it("notes a command the goal change cut off as stopped for your goal change", () => {
		const panel = panelOf(applied("new", { end: false }).events, true);
		const act = panel.byId["M2.1"]!.actions.find((a) => a.tool === "bash");
		expect(act).toMatchObject({ stopped: true, live: false });
		expect(act?.out.at(-1)?.[1]).toBe("  stopped for your goal change before python -m shop.cart finished");
	});

	it("lists a set-aside module as running again in the summary while the run is cut short", () => {
		// the run ends right after the repair (stopped at the review hold): M2.1 is set aside, M2.2 never ran
		const b = applied("new", { hold: true, end: false }).stop().audit().end("aborted", "stopped");
		const s = panelOf(b.events).summary!;
		const m21 = s.modules.find((m) => m.id === "M2.1")!;
		expect(m21).toMatchObject({ outcome: "rerun", cell: "runs again after your goal change" });
		expect(m21.end).toBeUndefined();
		expect(s.counts.rerun).toBe(1);
		expect(s.counts.replaced).toBe(0);
		expect(s.outcome).toContain("1 to run again after a goal change");
		expect(s.outcome).not.toMatch(/redo/);
	});

	it("a real redo still says '1 redo', rewinds the edit made in its window and the link through it", () => {
		for (const legacy of [false, true]) {
			const panel = panelOf(redone(legacy).events);
			const s = panel.summary!;
			expect(s.counts.redos).toBe(1);
			expect(s.counts.goalEdits).toBe(0);
			expect(s.outcome).toContain("1 redo");
			expect(s.outcome).not.toContain("goal change");
			expect(panel.flags.filter((f) => f.rule === "unassigned_edit")).toEqual([]);
			expect(s.files.find((f) => f.path === "shop/cart.py")?.by).toEqual(["M2.2"]);
			expect(s.dependencies).toEqual([]);
			expect(rowWith(panel, /^Replaced M2\.1 #1$/)).toBeDefined();
			expect(panel.goalChanges).toEqual([]);
			expect(panel.byId["M2.1"]!.attempts[0]).not.toHaveProperty("cause");
		}
		const mid = panelOf(upToChange().redo("M2.1", ["M2.1.1"]).events, true);
		expect(mid.byId["M2.1"]).toMatchObject({ statusLabel: "Replaced by redo", replacedBy: "redo" });
		const act = mid.byId["M2.1"]!.actions.find((a) => a.tool === "bash");
		expect(act?.out.at(-1)?.[1]).toBe("  stopped before python -m shop.cart finished");
	});
});

describe("T2: the goal change in the Log", () => {
	it("records the change at the edit_goal intervention, with what changed in its detail", () => {
		const b = applied("new");
		const panel = panelOf(b.events);
		const at = b.events.findIndex((e) => e.type === "intervention" && e.intervention.kind === "edit_goal");
		const r = row(panel, "u:i1");
		expect(r).toMatchObject({
			seq: at,
			mod: "plan",
			type: "user",
			icon: "target",
			text: "Goal M2 changed · by you",
			mods: ["M2.1", "M2.2", "M2.3"],
		});
		if (r?.detail.kind !== "goal") throw new Error("no goal detail");
		expect(r.detail.change).toMatchObject({
			nodeId: "M2",
			root: false,
			outcome: "applied",
			changed: ["goal", "input"],
			before: BEFORE,
			after: AFTER,
			fromPlan: 1,
			planVersion: 2,
			affected: ["M2.1"],
			leaves: ["M2.1", "M2.2", "M2.3"],
			legacy: false,
		});
		expect(changeWords(r.detail.change)).toBe(
			"goal: Cart integration → Cart integration with stacking; inputs: shop/cart.py → shop/cart.py, shop/codes.py",
		);
	});

	it("says the repair is under way while it runs, then nothing more on that row", () => {
		const pending = panelOf(upToChange().editGoal().events, true);
		expect(row(pending, "u:i1")?.text).toBe("Goal M2 changed · by you · revising…");
		expect(pending.goalChanges[0]).toMatchObject({ outcome: "pending", held: false, affected: [] });
		// the plan the change is about stays the old one until the repair applies
		expect(pending.goalChanges[0]?.leaves).toEqual(["M2.1", "M2.2"]);
		expect(row(panelOf(applied("new").events), "u:i1")?.text).toBe("Goal M2 changed · by you");
	});

	it("labels the repair's plan row and leads its detail with your change", () => {
		const panel = panelOf(applied("new").events);
		const plan = row(panel, "plan:2");
		expect(plan?.text).toBe("Plan v2 · 5 modules · after your goal change (M2)");
		if (plan?.detail.kind !== "plan") throw new Error("no plan detail");
		expect(plan.detail.lead).toEqual({
			by: "you",
			head: "after your change to goal M2",
			text: goalRepairRationale("M2"),
		});
		// the agent's own reason, as before (a repair plan has none)
		expect(plan.detail.rationale).toBeUndefined();
		expect(row(panel, "plan:1")?.text).toBe("Plan v1 · 4 modules");
	});

	it("records the outcome: applied (with what runs again and the review hold), failed, cancelled by Stop", () => {
		const ok = panelOf(applied("new", { hold: true }).events);
		expect(row(ok, "g:i1")).toMatchObject({
			mod: "plan",
			icon: "plan",
			text: "Plan repaired after your change to M2 · 1 module runs again · held for your review",
			mods: ["M2.1", "M2.2", "M2.3"],
		});
		expect(row(ok, "g:i1")?.detail).toMatchObject({
			kind: "text",
			head: "plan v2 · after your change to goal M2",
			text: "Runs again: M2.1.\nFiles are kept.",
		});
		// no hold recorded: no review words
		expect(row(panelOf(applied("new").events), "g:i1")?.text).toBe(
			"Plan repaired after your change to M2 · 1 module runs again",
		);

		const failed = upToChange()
			.editGoal()
			.close("M2.1.1", "goal_revision", GOAL_REVISION_SUMMARY)
			.repairEnded("failed", { error: "The planner returned no tree for goal M2" })
			.hold("after_plan", "goal_repair_failed");
		const f = panelOf(failed.events, true);
		expect(row(f, "g:i1")).toMatchObject({
			glyph: "failed",
			text: "Goal change failed · The planner returned no tree for goal M2 · held for your review",
		});
		expect(row(f, "g:i1")?.detail).toMatchObject({
			kind: "text",
			head: "goal repair failed · the previous plan stays",
		});
		expect(row(f, "f:M2.1.1")?.text).toBe("Stopped M2.1 · for a goal change");
		expect(row(f, "u:i1")?.text).toBe("Goal M2 changed · by you");
		expect(f.byId["M2.1"]!.status).not.toBe("replaced");
		// the closed attempt's running command was cut off by the goal change too
		const act = f.byId["M2.1"]!.actions.find((a) => a.tool === "bash");
		expect(act?.out.at(-1)?.[1]).toBe("  stopped for your goal change before python -m shop.cart finished");
		// a failed repair is not a goal change that applied
		const fEnd = panelOf(failed.stop().audit().end("aborted", "stopped").events);
		expect(fEnd.summary?.counts.goalEdits).toBe(0);
		expect(fEnd.summary?.interventions.find((i) => i.goalId)).toMatchObject({ what: "Changed goal M2 (failed)" });

		const stopped = upToChange()
			.editGoal()
			.repairEnded("stopped")
			.stop()
			.close("M2.1.1", "stop")
			.audit()
			.end("aborted", "stopped");
		const st = panelOf(stopped.events);
		expect(row(st, "g:i1")).toMatchObject({ glyph: "stopped", text: "Goal change cancelled by Stop" });
		expect(st.goalChanges[0]?.held).toBe(false);
		expect(st.summary?.interventions.find((i) => i.goalId)).toMatchObject({ what: "Changed goal M2 (cancelled)" });
	});

	it("keeps the goal rows in the filter of each module they are about", () => {
		const panel = panelOf(applied("new").events);
		const ids = (mod: string) =>
			visibleEvents(panel, { lf: { mod, type: "all", flag: false, q: "" }, editor: null }).map((e) => e.id);
		const x = rowWith(panel, /^Runs again: /)!.id;
		expect(ids("M2.1")).toEqual(expect.arrayContaining(["u:i1", "g:i1", x]));
		expect(ids("M2.3")).toEqual(expect.arrayContaining(["u:i1", "g:i1"]));
		expect(ids("M2.3")).not.toContain(x);
		expect(ids("M1")).not.toContain("u:i1");
		expect(ids("M1")).not.toContain("g:i1");
	});

	it("renders what changed, before and after, then what runs again; no goal control in the Log", () => {
		const panel = panelOf(applied("new", { hold: true }).events);
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log", lexp: "u:i1" }) }));
		const body = text(html);
		for (const s of [
			"goal · before",
			"Cart integration",
			"goal · after",
			"Cart integration with stacking",
			"inputs · before",
			"inputs · after",
			"shop/codes.py",
			"plan v2 · files are kept",
			rerunWords(["M2.1"]),
		])
			expect(body).toContain(s);
		expect(body).not.toContain("description · before");
		expect(html).toContain('class="gchg"');
		// read-only, as the plan's goal tree is (plan-hierarchy.test.ts): no goal editor or control here
		expect(html).not.toContain("goal-change");
		expect(html).not.toContain("goalEditor");
		expect(body).not.toMatch(/Change (goal|M2)/);
	});

	it("shows the agent's finish summary above the criteria of a finish row", () => {
		const panel = panelOf(applied("new").events);
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log", lexp: "f:M1.1" }) }));
		const body = text(html);
		expect(body).toContain("agent’s summary");
		expect(body.indexOf("M1 done")).toBeGreaterThan(-1);
		expect(body.indexOf("M1 done")).toBeLessThan(body.indexOf("M1 works"));
	});
});

describe("T2: the goal change in the Modules view and the summary", () => {
	it("leads the overview with your change and attributes the repair's versions to the goal repair", () => {
		const panel = panelOf(applied("new", { end: false }).events, true);
		expect(panel.overview?.lead).toEqual({ by: "you", text: "Re-planned after your change to goal M2" });
		const html = renderToStaticMarkup(createElement(PlanOverview, { panel, ui: ui() }));
		expect(html).toContain("Your change:");
		expect(html).toContain("Re-planned after your change to goal M2");
		for (const id of ["M2.1", "M2.2", "M2.3", "M3"]) {
			expect(panel.byId[id]!.cur.by).toBe("repair");
			expect(panel.byId[id]!.cur.note).toBe("after your change to goal M2");
		}
		expect(panel.byId.M1!.cur.by).toBe("agent");
		// the repair's versions are not yours
		expect(panel.overview?.rows.filter((r) => r.yours)).toEqual([]);
		const card = renderToStaticMarkup(createElement(Work, { panel, ui: ui({ sel: "M2.2" }) }));
		expect(card).toContain("Instructions v2 · by goal repair");
		expect(card).toContain("Instructions v2, written by the goal repair. Show history");
	});

	it("leads with the agent's reason for an agent's plan, and with nothing for a restored one", () => {
		expect(planLead({ author: "agent", rationale: "Split by layer" })).toEqual({
			by: "agent",
			head: "agent’s reason",
			text: "Split by layer",
		});
		expect(planLead({ author: "user", cause: { kind: "redo_restore", moduleId: "M2" } })).toBeUndefined();
		expect(planLead({ author: "repair", cause: { kind: "goal_edit", nodeId: "root" }, tree: TREE1 })).toMatchObject({
			by: "you",
			head: "after your change to the request",
		});
	});

	it("lists the change as 'Changed goal M2' in the summary, counted for each leaf under the goal", () => {
		const panel = panelOf(applied("new").events);
		const s = panel.summary!;
		const iv = s.interventions.filter((i) => i.goalId);
		expect(iv).toHaveLength(1);
		expect(iv[0]).toMatchObject({
			kind: "edit_goal",
			icon: "target",
			goalId: "M2",
			what: "Changed goal M2",
			note: "goal: Cart integration → Cart integration with stacking; inputs: shop/cart.py → shop/cart.py, shop/codes.py",
			undelivered: false,
		});
		expect(iv[0]).not.toHaveProperty("moduleId");
		expect(s.interventions.some((i) => i.what === "Changed instructions")).toBe(false);
		const count = (id: string) => s.modules.find((m) => m.id === id)?.interventions;
		expect([count("M1"), count("M2.1"), count("M2.2"), count("M2.3"), count("M3")]).toEqual([0, 1, 1, 1, 0]);
		const card = renderToStaticMarkup(createElement(RunSummary, { panel, ui: ui(), summary: s }));
		expect(card).toMatch(/<span class="tag">M2<\/span>/);
		expect(card).toContain("Changed goal M2");
	});

	it("says on the goal card when you changed it", () => {
		const panel = panelOf(applied("new").events);
		const m2 = TREE2.children[1]!;
		const html = renderToStaticMarkup(createElement(GoalDetails, { panel, node: m2, ui: ui() }));
		expect(text(html)).toContain(`Changed by you at ${panel.goalChanges[0]!.t} · plan v2`);
		// a goal you did not change says nothing of the kind
		const m1 = renderToStaticMarkup(createElement(GoalDetails, { panel, node: TREE2.children[0]!, ui: ui() }));
		expect(m1).not.toContain("Changed by you");
	});

	it("names the request for a change to the root", () => {
		const root2: PlanGoalNode = { ...TREE2, goal: "Add stackable discount codes to the cart" };
		const b = upToChange()
			.editGoal("root", contract(TREE1), contract(root2))
			.repairPlan("new", "root", root2)
			.invalidate("new", ["M2.1.1"], "root")
			.repairEnded("applied", { affected: ["M2.1"] });
		const panel = panelOf(b.events, true);
		expect(row(panel, "u:i1")?.text).toBe("Request changed · by you");
		expect(row(panel, "plan:2")?.text).toBe("Plan v2 · 5 modules · after your change to the request");
		expect(row(panel, "g:i1")?.text).toBe("Plan repaired after your change to the request · 1 module runs again");
		expect(goalTarget(panel.goalChanges[0]!)).toBe("the request");
		expect(panel.overview?.lead?.text).toBe("Re-planned after your change to the request");
	});
});

describe("a top-level module a goal change set aside, on the line", () => {
	/** A two-leaf tree; the change to M1 sets its running attempt aside. */
	function leafChange() {
		const tree = node("root", "Build app", [node("M1", "Server"), node("M2", "UI")]);
		const tree2 = node("root", "Build app", [node("M1", "Server with a cache"), node("M2", "UI")]);
		return trace()
			.start()
			.plan(tree, ["M1", "M2"])
			.begin("M1")
			.edit("M1.1", "server.py")
			.editGoal("M1", contract(tree.children[0]!), contract(tree2.children[0]!))
			.repairPlan("new", "M1", tree2, ["M1", "M2"])
			.invalidate("new", ["M1.1"], "M1")
			.repairEnded("applied", { affected: ["M1"] });
	}

	it("says it runs again in its station's name and tooltip, not 'Replaced by redo'", () => {
		const panel = panelOf(leafChange().events, true);
		expect(panel.byId.M1!.statusLabel).toBe(GOAL_EDIT_LABEL);
		const top = topLevelPlan(panel);
		expect(top.byId.M1!.tip).toContain(`— ${GOAL_EDIT_LABEL}.`);
		const html = renderToStaticMarkup(createElement(Metro, { panel, ui: ui() }));
		expect(html).toContain(`aria-label="M1 Module M1, ${GOAL_EDIT_LABEL}"`);
		expect(html).not.toContain("Replaced by redo");
	});
});

describe("the same change recorded by today's server (no cause, fixed texts, post-success edit_instructions)", () => {
	/** Log rows without their positions (the change's row comes after the plan there), the outcome row left out. */
	const rows = (panel: Panel) =>
		panel.events
			.filter((e) => !e.id.startsWith("g:"))
			.map((e: LogEvent) => ({
				id: e.id.replace(/^x:\d+$/, "x").replace(/^a:a\d+$/, "a"),
				text: e.text,
				glyph: e.glyph,
				icon: e.icon,
				mods: e.mods,
			}))
			.sort((a, b) => `${a.id} ${a.text}`.localeCompare(`${b.id} ${b.text}`));
	/** A goal change without its positions and the facts only the new record has. */
	const change = (c: Panel["goalChanges"][number]) => {
		const { seq, t, legacy, held, ...rest } = c;
		return rest;
	};
	/** The summary without times. */
	const summary = (panel: Panel) => {
		const s = panel.summary!;
		return {
			...s,
			runClock: undefined,
			modules: s.modules.map((m) => ({ ...m, end: undefined })),
			interventions: s.interventions.map((i) => ({ ...i, t: undefined })),
		};
	};

	it("reads the same in both views, except the outcome row only the new record has", () => {
		const fresh = panelOf(applied("new").events);
		const old = panelOf(applied("legacy").events);
		expect(old.goalChanges).toHaveLength(1);
		expect(old.goalChanges[0]).toMatchObject({ legacy: true, outcome: "applied" });
		expect(change(old.goalChanges[0]!)).toEqual(change(fresh.goalChanges[0]!));
		expect(rows(old)).toEqual(rows(fresh));
		expect(row(old, "g:i1")).toBeUndefined();
		expect(row(fresh, "g:i1")).toBeDefined();
		expect(summary(old)).toEqual(summary(fresh));
		expect(old.flags).toEqual(fresh.flags);
		for (const id of fresh.ids) {
			const [a, b] = [old.byId[id]!, fresh.byId[id]!];
			expect([a.status, a.statusLabel, a.cur.by, a.cur.note, a.attempts]).toEqual([
				b.status,
				b.statusLabel,
				b.cur.by,
				b.cur.note,
				b.attempts,
			]);
		}
		expect(old.overview?.lead).toEqual(fresh.overview?.lead);
	});

	it("records the change at the post-success intervention, after the plan and the invalidation", () => {
		const b = applied("legacy", { end: false });
		const panel = panelOf(b.events, true);
		const at = b.events.findIndex((e) => e.type === "intervention" && e.intervention.kind === "edit_instructions");
		expect(row(panel, "u:i1")).toMatchObject({ seq: at, text: "Goal M2 changed · by you", icon: "target" });
		expect(row(panel, "plan:2")?.text).toBe("Plan v2 · 5 modules · after your goal change (M2)");
		expect(rowWith(panel, /^Runs again: /)?.text).toBe("Runs again: M2.1 #1 (goal M2 changed)");
		expect(panel.byId["M2.1"]!.statusLabel).toBe(GOAL_EDIT_LABEL);
		// not a change of instructions you wrote
		expect(panel.events.some((e) => /Changed instructions|instructions .* by you/.test(e.text))).toBe(false);
	});

	it("never says 'held for your review' for the armed pause today's server holds at (no cause)", () => {
		const panel = panelOf(applied("legacy", { hold: true }).events);
		expect(panel.goalChanges[0]?.held).toBe(false);
		expect(panel.events.some((e) => e.text.includes("held for your review"))).toBe(false);
		// the new record's hold after a different change does not count either: only the one with the cause
		const fresh = panelOf(applied("new", { hold: true }).events);
		expect(fresh.goalChanges[0]?.held).toBe(true);
	});

	it("shows a failed repair only as the interrupted module (no change was recorded)", () => {
		const b = upToChange().close("M2.1.1", "goal_revision", GOAL_REVISION_SUMMARY);
		const panel = panelOf(b.events, true);
		expect(panel.goalChanges).toEqual([]);
		expect(row(panel, "f:M2.1.1")?.text).toBe("Stopped M2.1 · for a goal change");
		expect(panel.events.some((e) => e.text.startsWith("Goal "))).toBe(false);
	});
});

describe("review fixes: what a goal change set aside, in every place that names it", () => {
	/** Plan v2 after a change to M2 that re-planned it under other leaves: M2.1 is gone, M2.3 replaces it. */
	const TREE3 = node("root", "Add discount codes to the cart", [
		node("M1", "Discount model"),
		node(
			"M2",
			"Cart integration with stacking",
			[node("M2.3", "Apply up to two codes"), node("M2.2", "Round totals")],
			{
				description: "Cart integration.",
				input: ["shop/cart.py", "shop/codes.py"],
			},
		),
		node("M3", "Tests"),
	]);
	const AFTER3 = contract(TREE3.children[1]!);

	function droppedChange(shape: Shape) {
		const b = upToChange();
		const order = ["M1", "M2.3", "M2.2", "M3"];
		if (shape === "new")
			b.editGoal("M2", BEFORE, AFTER3)
				.repairPlan("new", "M2", TREE3, order)
				.invalidate("new", ["M2.1.1"])
				// today's repair lists every module it changed, the dropped M2.1 and the new M2.3 too
				.repairEnded("applied", { affected: ["M2.1", "M2.3"] });
		else b.repairPlan("legacy", "M2", TREE3, order).invalidate("legacy", ["M2.1.1"]).legacyNote();
		return b;
	}

	it("never says a module the repaired plan dropped runs again", () => {
		for (const shape of ["new", "legacy"] as const) {
			const panel = panelOf(droppedChange(shape).events, true);
			const x = rowWith(panel, /\(goal M2 changed\)$/);
			expect(x?.text).toBe("Dropped: M2.1 #1 (goal M2 changed)");
			expect(x?.mods).toEqual(["M2.1"]);
			if (x?.detail.kind !== "text") throw new Error("no text detail");
			expect(x.detail.text).toBe(`${goalRepairInvalidation("M2")}\nFiles are kept.\nNo longer in the plan: M2.1.`);
			expect(panel.byId["M2.1"]).toMatchObject({
				status: "replaced",
				replacedBy: "goal_edit",
				statusLabel: GOAL_DROP_LABEL,
			});
			const change = panel.goalChanges[0]!;
			expect(change.dropped).toEqual(["M2.1"]);
			expect(change.affected).toEqual(shape === "new" ? ["M2.3"] : []);
			expect(row(panel, "u:i1")?.mods).toEqual(expect.arrayContaining(["M2.1", "M2.2", "M2.3"]));
			const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log", lexp: "u:i1" }) }));
			expect(text(html)).toContain("No longer in the plan: M2.1");
		}
		const fresh = panelOf(droppedChange("new").events, true);
		expect(row(fresh, "g:i1")?.text).toBe("Plan repaired after your change to M2 · 1 module runs again · 1 dropped");
		expect(row(fresh, "g:i1")?.detail).toMatchObject({
			text: "Runs again: M2.3.\nNo longer in the plan: M2.1.\nFiles are kept.",
		});
	});

	it("lists a module the repaired plan dropped after it ran under 'Dropped from the plan', with its files", () => {
		for (const shape of ["new", "legacy"] as const) {
			const b = droppedChange(shape)
				.begin("M2.3")
				.edit("M2.3.1", "shop/cart.py")
				.finish("M2.3")
				.begin("M2.2", 1, 2)
				.finish("M2.2")
				.begin("M3", 1, 2)
				.finish("M3")
				.audit()
				.end("completed", "done");
			const panel = panelOf(b.events);
			const s = panel.summary!;
			expect(s.modules.map((m) => m.id)).toEqual(["M1", "M2.3", "M2.2", "M3", "M2.1"]);
			expect(s.modules.at(-1)).toMatchObject({
				id: "M2.1",
				dropped: true,
				outcome: "set_aside",
				words: "set aside by your goal change, dropped from the plan",
				tests: null,
			});
			// only the final plan's modules count
			expect(s.counts.modules).toBe(4);
			expect(s.outcome).not.toMatch(/run again/);
			expect(s.files.find((f) => f.path === "shop/cart.py")?.by.toSorted()).toEqual(["M2.1", "M2.3"]);
			const html = text(renderToStaticMarkup(createElement(RunSummary, { panel, ui: ui(), summary: s })));
			expect(html).toContain("Dropped from the plan · changes kept");
			expect(html).toContain("set aside by your goal change");
		}
	});

	it("names a module once in the invalidation's words, however many of its attempts were set aside", () => {
		const b = upToChange().editGoal().repairPlan("new");
		// a second open attempt of M2.1 (synthetic): both are set aside, one module runs again
		b.begin("M2.1", 2).invalidate("new", ["M2.1.1", "M2.1.2"]);
		const panel = panelOf(b.events, true);
		const x = rowWith(panel, /^Runs again: /);
		expect(x?.text).toBe("Runs again: M2.1 #1, M2.1 #2 (goal M2 changed)");
		expect(x?.mods).toEqual(["M2.1"]);
		expect(x?.detail).toMatchObject({
			text: `${goalRepairInvalidation("M2")}\nFiles are kept; the module runs again.`,
		});
	});

	it("rolls a goal whose leaves a goal change all set aside up as running again, not 'Replaced by redo'", () => {
		// M2's two leaves both finished; the change to M2 at the next hold sets both aside, nothing else ran
		const b = trace()
			.start()
			.plan(TREE1, ["M1", "M2.1", "M2.2", "M3"])
			.begin("M1")
			.finish("M1")
			.begin("M2.1")
			.edit("M2.1.1", "shop/cart.py")
			.finish("M2.1")
			.begin("M2.2")
			.finish("M2.2")
			.editGoal()
			.repairPlan("new", "M2", TREE1, ["M1", "M2.1", "M2.2", "M3"])
			.invalidate("new", ["M2.1.1", "M2.2.1"])
			.repairEnded("applied", { affected: ["M2.1", "M2.2"] });
		const panel = panelOf(b.events, true);
		const top = topLevelPlan(panel).byId.M2!;
		expect(top).toMatchObject({ status: "replaced", statusLabel: GOAL_EDIT_LABEL });
		expect(top.tip).toContain(`— ${GOAL_EDIT_LABEL}.`);
		const rows = new Map(panel.overview!.rows.map((r) => [r.id, r]));
		// both leaves set aside and rewritten by the repair: they read changed until each runs again (T10)
		expect(goalRow(TREE1.children[1]!, rows).label).toBe(
			`M2 Cart integration, ${GOAL_EDIT_LABEL}, 2 subgoals, 2 changed after your goal change`,
		);
		const plan = row(panel, "plan:2");
		if (plan?.detail.kind !== "plan") throw new Error("no plan detail");
		const m2 = plan.detail.tree?.children[1];
		expect(m2).toMatchObject({ status: "replaced", statusLabel: GOAL_EDIT_LABEL });
		expect(m2?.children[0]).toMatchObject({ status: "replaced", statusLabel: GOAL_EDIT_LABEL });
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log", lexp: "plan:2" }) }));
		expect(html).toContain(`${GOAL_EDIT_LABEL}, rolled up from M2.1 and M2.2`);
		expect(html).not.toContain(STATUS_LABEL.replaced);
		// a goal a redo emptied still says so
		const redo = panelOf(upToChange().redo("M2.1", ["M2.1.1"]).events, true);
		const leaf = row(redo, "plan:1");
		if (leaf?.detail.kind !== "plan") throw new Error("no plan detail");
		expect(leaf.detail.tree?.children[1]?.children[0]).toMatchObject({ statusLabel: STATUS_LABEL.replaced });
	});

	it("marks a correction sent to an attempt the goal change set aside as set aside, not replaced by a redo", () => {
		const b = upToChange().correct("M2.1", "Round half up");
		const changed = reruns(
			b
				.editGoal()
				.repairPlan("new")
				.invalidate("new", ["M2.1.1"])
				.repairEnded("applied", { affected: ["M2.1"] }),
		);
		const step = panelOf(changed.events).byId["M2.1"]!.steps.find((s) => s.kind === "you");
		expect(step).toMatchObject({ kind: "you", attemptN: 1, attemptCause: "goal_edit" });
		const redone = upToChange().correct("M2.1", "Round half up").redo("M2.1", ["M2.1.1"]).begin("M2.1", 2);
		const after = panelOf(redone.events).byId["M2.1"]!.steps.find((s) => s.kind === "you");
		expect(after).toMatchObject({ kind: "you", attemptN: 1 });
		expect(after).not.toHaveProperty("attemptCause");
	});
});

describe("review fixes: carried items", () => {
	it("says why a finish row's attempt was not finished, above its criteria", () => {
		const b = upToChange().stop().close("M2.1.1", "stop").audit().end("aborted", "stopped");
		const panel = panelOf(b.events);
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log", lexp: "f:M2.1.1" }) }));
		const body = text(html);
		expect(body).toContain("not finished");
		expect(body).toContain("The run was stopped before the agent finished this module.");
		expect(body).not.toContain("agent’s summary");
	});

	it("names a module the agent left open as never finished on its station", () => {
		const b = trace().start().plan(TREE1, ["M1", "M2.1", "M2.2", "M3"]).begin("M1").edit("M1.1", "shop/a.py");
		b.end("completed", "done");
		const panel = panelOf(b.events);
		expect(panel.byId.M1!.statusLabel).toBe(NEVER_FINISHED_LABEL);
		expect(topLevelPlan(panel).byId.M1!.tip).toContain(`— ${NEVER_FINISHED_LABEL}.`);
		const html = renderToStaticMarkup(createElement(Metro, { panel, ui: ui() }));
		expect(html).toContain(`aria-label="M1 Module M1, ${NEVER_FINISHED_LABEL}`);
	});
});

describe("integration review fixes", () => {
	const ORDER = ["M1", "M2.1", "M2.2", "M3"];
	/** The review hold the host starts after an applied repair, left open. */
	const held = (b: ReturnType<typeof trace>) =>
		b.raw({ type: "boundary_paused", boundaryId: "bh", boundary: "after_plan", cause: "goal_repair" });
	/** A Stop at that hold, then the run's end. */
	const stopAtHold = (b: ReturnType<typeof trace>) =>
		b.stop().raw({ type: "boundary_resumed", boundaryId: "bh", decision: "stop" }).audit().end("aborted", "stopped");

	it("keeps the part of a long field that changed in the change's words", () => {
		const long =
			"Add Cart.code and Cart.apply_code (case-insensitive, ValueError on unknown codes), then apply it in total_cents.";
		const files = ["shop/cart.py", "shop/codes.py", "shop/money.py", "shop/discounts.py", "shop/registry/lookup.py"];
		const before = { ...BEFORE, description: long, input: files };
		const after = {
			...before,
			description: `${long} Also reject an expired code with a clear error.`,
			input: [...files, "shop/expiry.py"],
		};
		const b = upToChange()
			.editGoal("M2", before, after)
			.repairPlan("new")
			.invalidate("new", ["M2.1.1"])
			.repairEnded("applied", { affected: ["M2.1"] });
		const words = changeWords(panelOf(b.events, true).goalChanges[0]!) ?? "";
		const [description, inputs] = words.split("; ");
		const [was, now] = (description ?? "").replace(/^description: /, "").split(" → ");
		expect(was).not.toBe(now);
		expect(now).toContain("Also reject an expired code with a clear error.");
		expect(inputs).toBe("inputs: + shop/expiry.py");
	});

	it("rolls a goal with one leaf a goal change set aside up as under way, then stopped: never done", () => {
		const M21 = TREE1.children[1]!.children[0]!;
		const changedLeaf = node("M2.1", "Apply code", [], { description: "Apply a code, case-insensitively." });
		const LEAF = node("root", TREE1.goal, [
			TREE1.children[0]!,
			node("M2", "Cart integration", [changedLeaf, TREE1.children[1]!.children[1]!], { input: ["shop/cart.py"] }),
			TREE1.children[2]!,
		]);
		const b = trace()
			.start()
			.plan(TREE1, ORDER)
			.begin("M1")
			.edit("M1.1", "shop/discounts.py")
			.finish("M1")
			.begin("M2.1")
			.edit("M2.1.1", "shop/cart.py")
			.finish("M2.1")
			.begin("M2.2")
			.edit("M2.2.1", "shop/money.py")
			.finish("M2.2")
			.editGoal("M2.1", contract(M21), contract(changedLeaf))
			.repairPlan("new", "M2.1", LEAF, ORDER)
			.invalidate("new", ["M2.1.1"], "M2.1")
			.repairEnded("applied", { affected: ["M2.1"] });
		held(b);
		const m2 = (panel: Panel) => {
			const rows = new Map(panel.overview!.rows.map((r) => [r.id, r]));
			const plan = row(panel, "plan:2");
			if (plan?.detail.kind !== "plan") throw new Error("no plan detail");
			return [
				topLevelPlan(panel).byId.M2!.status,
				goalRow(LEAF.children[1]!, rows, !!panel.summary).status,
				plan.detail.tree?.children[1]?.status,
			];
		};
		const live = panelOf(b.events, true);
		expect(live.byId["M2.1"]).toMatchObject({ status: "replaced", statusLabel: GOAL_EDIT_LABEL });
		expect(m2(live)).toEqual(["working", "working", "working"]);
		expect(m2(panelOf(stopAtHold(b).events))).toEqual(["stopped", "stopped", "stopped"]);

		// the set-aside leaf ran: with the other leaves not started, its goal was left unfinished, not "not started"
		const fresh = panelOf(stopAtHold(held(applied("new", { end: false }))).events);
		expect(topLevelPlan(fresh).byId.M2!.status).toBe("stopped");
	});

	it("calls a goal change's attempt a later redo rewound past replaced by the redo (its files are gone)", () => {
		const b = held(applied("new", { end: false }))
			.redo("M1", ["M1.1"])
			.plan(TREE1, ORDER, { version: 3, author: "user", rationale: redoRestoreRationale("M1") }, [])
			.begin("M1", 2)
			.stop()
			.close("M1.2", "stop")
			.audit()
			.end("aborted", "stopped");
		const panel = panelOf(b.events);
		const m = panel.byId["M2.1"]!;
		expect(m).toMatchObject({ status: "replaced", replacedBy: "redo", statusLabel: STATUS_LABEL.replaced });
		expect(m.attempts.find((a) => a.attemptId === "M2.1.1")).not.toHaveProperty("cause");
		const s = panel.summary!;
		expect(s.modules.find((x) => x.id === "M2.1")?.outcome).toBe("replaced");
		expect(s.counts.rerun).toBe(0);
		expect(s.files.some((f) => f.path === "shop/cart.py")).toBe(false);
	});

	it("keeps the files of an attempt a failed goal repair closed, once its module ran again", () => {
		for (const shape of ["new", "legacy"] as const) {
			const b = upToChange();
			if (shape === "new") b.editGoal();
			b.close("M2.1.1", "goal_revision", GOAL_REVISION_SUMMARY);
			if (shape === "new") b.repairEnded("failed", { error: "The planner failed" });
			b.begin("M2.1", 2)
				.edit("M2.1.2", "shop/other.py")
				.finish("M2.1", 2)
				.begin("M2.2")
				.finish("M2.2")
				.begin("M3")
				.finish("M3")
				.audit()
				.end("completed", "done");
			const files = panelOf(b.events).summary!.files;
			expect(files.find((f) => f.path === "shop/cart.py")?.by).toEqual(["M2.1"]);
			expect(files.find((f) => f.path === "shop/other.py")?.by).toEqual(["M2.1"]);
		}
	});

	it("says on the goal card when the plan shown no longer has your change", () => {
		const b = held(applied("new", { end: false }));
		const card = (panel: Panel, goal: PlanGoalNode) =>
			text(renderToStaticMarkup(createElement(GoalDetails, { panel, node: goal, ui: ui() })));
		expect(card(panelOf(b.events, true), TREE2.children[1]!)).not.toContain("no longer in the current plan");
		// a redo from M1 restores plan v1's tree as plan v3: M2's contract is the one from before your change
		b.redo("M1", ["M1.1"]).plan(
			TREE1,
			ORDER,
			{ version: 3, author: "user", rationale: redoRestoreRationale("M1") },
			[],
		);
		const panel = panelOf(b.events, true);
		expect(panel.overview?.version).toBe(3);
		expect(card(panel, panel.overview!.tree.children[1]!)).toContain(
			`Changed by you at ${panel.goalChanges[0]!.t} · plan v2 · no longer in the current plan`,
		);
	});

	it("does not count the request's own input, which follows a new request, as a change of its own", () => {
		const R1: PlanGoalNode = { ...TREE1, input: [TREE1.goal] };
		const goal = "Add stacking discount codes to the cart";
		const R2: PlanGoalNode = { ...TREE2, goal, input: [goal] };
		for (const shape of ["new", "legacy"] as const) {
			const b = trace().start().plan(R1, ORDER).begin("M1").finish("M1");
			if (shape === "new")
				b.editGoal("root", contract(R1), contract(R2))
					.repairPlan("new", "root", R2)
					.repairEnded("applied", { affected: [] });
			else b.repairPlan("legacy", "root", R2).legacyNote("root");
			const panel = panelOf(b.events, true);
			const change = panel.goalChanges[0]!;
			expect(change.changed).toEqual(["goal"]);
			expect(changeWords(change)).toBe(`goal: ${TREE1.goal} → ${goal}`);
		}
	});

	it("shows the test run before one a Stop killed, with no counts, as the module's tests", () => {
		const PYTEST = "python -m pytest -q";
		const b = trace()
			.start()
			.plan(TREE1, ORDER)
			.begin("M1")
			.edit("M1.1", "shop/a.py")
			.raw({
				type: "action_started",
				action: { actionId: "t1", attemptId: "M1.1", tool: "bash", args: { command: PYTEST }, startedAt: T0 },
			})
			.raw({
				type: "action_ended",
				actionId: "t1",
				isError: false,
				resultPreview: "...\n3 passed in 0.1s",
				test: { command: PYTEST, passed: 3, ok: true },
			})
			.raw({
				type: "action_started",
				action: { actionId: "t2", attemptId: "M1.1", tool: "bash", args: { command: PYTEST }, startedAt: T0 },
			})
			.raw({
				type: "action_ended",
				actionId: "t2",
				isError: true,
				resultPreview: "..F\n\nCommand aborted",
				test: { command: PYTEST, ok: false },
			})
			.stop()
			.close("M1.1", "stop")
			.audit()
			.end("aborted", "stopped");
		const panel = panelOf(b.events);
		const m = panel.byId.M1!;
		expect(m.tests).toMatchObject({ pass: 3, fail: 0 });
		expect(m.tests?.act.id).toBe("t1");
		expect(m.evidenceText).toContain("tests 3 passed, 0 failed");
		expect(panel.summary!.modules.find((x) => x.id === "M1")?.tests).toEqual({ pass: 3, fail: 0 });
		// the steps still list the killed run
		expect(m.actions.map((a) => a.id)).toContain("t2");
	});
});

// ---- T3: the panel while the repair (or a redo's setup) runs -----------------------------------------

describe("T3: while the plan is revised after a goal change, or a redo is set up", () => {
	const busy = (extra: Partial<RunControlState> = {}): RunControlState => ({ ...LIVE, busy: true, ...extra });
	const live = (events: TraceEvent[], control: RunControlState, now = (events.at(-1)?.t ?? T0) + 500) =>
		buildPanel(reduceTrace(events), { events, now, replaying: false, control });
	const bar = (panel: Panel, init: Parameters<typeof initialUi>[0] = {}) => {
		const store = new UiStore(init);
		return renderToStaticMarkup(createElement(NowBar, { panel, ui: { ...bindActions(store), s: store.state } }));
	};

	it("today's server, busy while M2.1 runs: Revising the plan, Stop only, nothing to change, correct or redo", () => {
		const b = upToChange();
		const panel = live(b.events, busy());
		expect(panel.now.kind).toBe("revising");
		// today's server says neither why nor since when: a goal change, no clock
		expect(panel.revising).toEqual({ what: "goal" });
		expect(panel.now.revising).toEqual({ what: "goal" });
		expect(panel.now.module).toBeUndefined();
		expect(panel.byId["M2.1"]!.canCorrect).toBe(false);
		for (const id of panel.ids) {
			const m = panel.byId[id]!;
			expect([id, m.canChange, m.canCorrect, m.canRedo, m.primary]).toEqual([id, false, false, false, null]);
		}
		expect(panel.now).toMatchObject({ armed: false, slot: undefined, decision: undefined });
		const html = bar(panel);
		expect(text(html)).toContain("Revising the plan · after your goal change");
		expect(html).toContain('data-k="stopbtn"');
		expect(html).not.toContain('data-k="pausebtn"');
		expect(html).not.toContain('data-k="notebtn"');
		expect(html).not.toContain("Revising for");
		// the same moment, not busy: M2.1 is worked on, with every control
		const free = live(b.events, LIVE);
		expect(free.now.kind).toBe("working");
		expect(free.revising).toBeUndefined();
		expect(free.byId["M2.1"]!.canCorrect).toBe(true);
		expect(free.byId.M3!.canChange).toBe(true);
		expect(bar(free)).toContain('data-k="pausebtn"');
	});

	it("parks no train between modules while revising", () => {
		const b = trace().start().plan(TREE1, ["M1", "M2.1", "M2.2", "M3"]).begin("M1").finish("M1");
		expect(live(b.events, LIVE).between).toEqual({ after: "M1", next: "M2.1" });
		expect(live(b.events, busy()).between).toBeUndefined();
	});

	it("names the goal and shows the clock when the server says why and since when", () => {
		const b = upToChange();
		const now = (b.events.at(-1)?.t ?? T0) + 60_000;
		const panel = live(b.events, busy({ busyReason: "goal_repair", busySince: now - 42_000 }), now);
		expect(panel.revising).toEqual({ what: "goal", since: now - 42_000, clock: "0:42" });
		const html = bar(panel);
		expect(html).toContain('aria-label="Revising for 0:42"');
		expect(text(html)).toContain("0:42");
	});

	it("reads the goal change from the trace (edit_goal, its repair not ended), also in a replay without a server", () => {
		const b = upToChange().editGoal();
		const at = b.events.at(-1)!.t;
		const panel = buildPanel(reduceTrace(b.events), { events: b.events, now: at + 7000, replaying: true });
		expect(panel.now.kind).toBe("revising");
		expect(panel.revising).toEqual({ what: "goal", nodeId: "M2", root: false, since: at, clock: "0:07" });
		const html = bar(panel);
		expect(text(html)).toContain("Revising the plan · after your change to M2");
		// a replay sends nothing: no controls
		expect(html).not.toContain('data-k="stopbtn"');
		// the repair ended: no longer revising
		const ended = b
			.repairPlan("new")
			.invalidate("new", ["M2.1.1"])
			.repairEnded("applied", { affected: ["M2.1"] });
		expect(panelOf(ended.events, true).now.kind).not.toBe("revising");
	});

	it("names the request for a change to the root", () => {
		const b = upToChange().editGoal("root", contract(TREE1), { ...contract(TREE1), goal: "Add stacked codes" });
		const panel = live(b.events, busy({ busyReason: "goal_repair" }));
		expect(panel.revising).toMatchObject({ what: "goal", nodeId: "root", root: true });
		expect(text(bar(panel))).toContain("Revising the plan · after your change to the request");
	});

	it("a redo being set up: Setting up the redo from M1, its card selected, Stop cancels it", () => {
		const b = trace()
			.start()
			.plan(TREE1, ["M1", "M2.1", "M2.2", "M3"])
			.begin("M1")
			.finish("M1")
			.begin("M2.1")
			.edit("M2.1.1", "shop/cart.py")
			.redoStarted("M1", "M1.1");
		// today's server: the latest intervention is a redo nothing has started since
		const panel = live(b.events, busy());
		expect(panel.revising).toEqual({ what: "redo", moduleId: "M1" });
		expect(panel.now).toMatchObject({ kind: "revising", module: { id: "M1" } });
		expect(panel.defaultSel).toBe("M1");
		expect(text(bar(panel))).toContain("Setting up the redo from M1");
		// the server ends the run before the redo's restore when it sees a Stop: the code is kept
		const stop = text(bar(panel, { pop: "stop" }));
		expect(stop).toContain("The run ends before M1 runs again. Code is kept.");
		expect(stop).not.toContain("Files go back");
		// the server's reason wins over the inference
		expect(live(b.events, busy({ busyReason: "goal_repair" })).revising).toEqual({ what: "goal" });
		expect(live(b.events, busy({ busyReason: "redo" })).revising).toEqual({ what: "redo", moduleId: "M1" });
		// once the redo's invalidation is recorded the restore is under way: a Stop ends the run with the files rewound
		const rewinding = b.raw({
			type: "attempts_invalidated",
			attemptIds: ["M1.1", "M2.1"],
			reason: "The overseer revised M1",
			cause: "redo",
		});
		const restoring = live(rewinding.events, busy({ busyReason: "redo" }));
		expect(text(bar(restoring))).toContain("Setting up the redo from M1");
		const late = text(bar(restoring, { pop: "stop" }));
		expect(late).toContain("The run ends before M1 runs again. Files go back to before M1.");
		expect(late).not.toContain("Code is kept");
		expect(restoring.revising).toEqual({ what: "redo", moduleId: "M1", rewinding: true });
		// a redo that has started since is not what the server is busy with now
		const later = b.begin("M1", 2).edit("M1.2", "shop/discounts.py");
		expect(live(later.events, busy()).revising).toEqual({ what: "goal" });
	});

	it("a Stop or a pause toggled during the redo's setup leaves it a redo (busy until the run has ended)", () => {
		const setup = () =>
			trace()
				.start()
				.plan(TREE1, ["M1", "M2.1", "M2.2", "M3"])
				.begin("M1")
				.finish("M1")
				.begin("M2.1")
				.redoStarted("M1", "M1.1");
		// today's server: Stop records its intervention at once and stays busy while the run ends
		const stopped = setup().stop();
		const panel = live(stopped.events, busy());
		expect(panel.revising).toEqual({ what: "redo", moduleId: "M1" });
		expect(text(bar(panel))).toContain("Setting up the redo from M1");
		// a pause armed (or disarmed) from another tab meanwhile
		const paused = setup();
		paused.events.push({
			type: "intervention",
			intervention: { interventionId: "p1", kind: "pause", at: T0 },
			seq: paused.events.length,
			t: T0 + 1000 * paused.events.length,
		} as TraceEvent);
		expect(live(paused.events, busy()).revising).toEqual({ what: "redo", moduleId: "M1" });
		// a goal change recorded after the redo (an older server's note after its repair): the redo is not it
		const repaired = setup().legacyNote();
		expect(live(repaired.events, busy()).revising).toEqual({ what: "goal" });
	});

	it("a goal change at a hold after a redo was set up is a goal change, not the redo (today's server)", () => {
		const setup = () =>
			trace()
				.start()
				.plan(TREE1, ["M1", "M2.1", "M2.2", "M3"])
				.begin("M1")
				.finish("M1")
				.begin("M2.1")
				.redo("M1", ["M1.1", "M2.1"]);
		// the interrupted turn's last words come before the rewind; still setting up
		const rewinding = trace()
			.start()
			.plan(TREE1, ["M1", "M2.1", "M2.2", "M3"])
			.begin("M1")
			.finish("M1")
			.begin("M2.1")
			.redoStarted("M1", "M1.1")
			.raw({ type: "assistant_text", attemptId: "M2.1", text: "Editing the cart" })
			.raw({
				type: "attempts_invalidated",
				attemptIds: ["M1.1", "M2.1"],
				reason: "The overseer revised M1",
				cause: "redo",
			});
		expect(live(rewinding.events, busy()).revising).toEqual({ what: "redo", moduleId: "M1", rewinding: true });
		expect(live(setup().events, busy()).revising).toEqual({ what: "redo", moduleId: "M1", rewinding: true });
		// set up: the agent was prompted and is held before M1 (a pause armed before the redo), where the goal changed
		const panel = live(setup().held("before_start", undefined, "M1").events, busy());
		expect(panel.revising).toEqual({ what: "goal" });
		expect(text(bar(panel))).toContain("Revising the plan · after your goal change");
		expect(text(bar(panel, { pop: "stop" }))).toContain(
			"The plan revision is cancelled and the run ends. Code is kept.",
		);
		// or on its way to start_module
		const said = setup().raw({ type: "assistant_text", attemptId: null, text: "Starting M1 again" });
		expect(live(said.events, busy()).revising).toEqual({ what: "goal" });
	});

	it("says what Stop cancels while the plan is revised", () => {
		const panel = live(upToChange().events, busy());
		expect(text(bar(panel, { pop: "stop" }))).toContain(
			"The plan revision is cancelled and the run ends. Code is kept.",
		);
	});

	it("shows no decision while busy at a hold (the hold the repair answers is still on record)", () => {
		const b = trace().start().plan(TREE1, ["M1", "M2.1", "M2.2", "M3"]).held("after_plan");
		expect(live(b.events, LIVE).now.kind).toBe("waiting");
		const panel = live(b.events, busy());
		expect(panel.now.kind).toBe("revising");
		expect(panel.now.decision).toBeUndefined();
		expect(bar(panel)).not.toContain('data-k="dc-cont"');
	});

	it("a run that ended is not revising, whatever the server says", () => {
		const b = upToChange().stop().audit().end("aborted", "stopped");
		const panel = live(b.events, busy());
		expect(panel.revising).toBeUndefined();
		expect(panel.now.kind).toBe("stopped");
	});
});

// ---- T10: the review after a repair ------------------------------------------------------------------

describe("T10: the plan after a goal repair, reviewed at the hold that follows it", () => {
	const ORDER = ["M1", "M2.1", "M2.2", "M2.3", "M3"];
	/**
	 * The change to M2 applied: plan v2 rewrites M2.2 and adds M2.3; M2.1's work is set aside (it runs again as it
	 * is); M1 and M3 are untouched.
	 */
	const repaired = (shape: Shape, tree = TREE2, order = ORDER, rewritten = ["M2.2", "M2.3"]) => {
		const b = upToChange();
		if (shape === "new") b.editGoal();
		b.repairPlan(shape, "M2", tree, order, rewritten).invalidate(shape, ["M2.1.1"]);
		if (shape === "new") b.repairEnded("applied", { affected: ["M2.1"] });
		else b.legacyNote();
		return b;
	};
	const rowsOf = (panel: Panel) => new Map(panel.overview!.rows.map((r) => [r.id, r]));
	const overviewHtml = (panel: Panel) => renderToStaticMarkup(createElement(PlanOverview, { panel, ui: ui() }));

	it("opens the overview at the host's review hold, with what the repair changed marked", () => {
		const panel = panelOf(repaired("new").held("after_plan", "goal_repair").events, true);
		expect(panel.now.kind).toBe("waiting");
		const ov = panel.overview!;
		expect(ov.expand).toBe(true);
		expect(ov.changes).toMatchObject({
			planVersion: 2,
			nodeId: "M2",
			marks: { "M2.1": "rerun", "M2.2": "changed", "M2.3": "new" },
			dropped: [],
		});
		const rows = rowsOf(panel);
		expect(rows.get("M2.3")).toMatchObject({
			change: "new",
			label: "M2.3 Module M2.3, Not started, new after your goal change",
		});
		expect(rows.get("M2.2")?.desc).toMatch(/^Changed after your goal change · /);
		// a module set aside already says it runs again in its status words
		expect(rows.get("M2.1")).toMatchObject({ change: "rerun", statusLabel: GOAL_EDIT_LABEL });
		expect(rows.get("M2.1")?.label).toBe(`M2.1 Module M2.1, ${GOAL_EDIT_LABEL}`);
		expect(rows.get("M1")?.change).toBeUndefined();
		expect(rows.get("M3")?.change).toBeUndefined();
		// the parent goal counts its leaves' marks, in its tag and its name
		const m2 = goalRow(TREE2.children[1]!, rows);
		expect(m2.changeCount).toEqual({ new: 1, changed: 1, rerun: 1 });
		expect(changeCountText(m2.changeCount!)).toBe("1 changed · 1 new · 1 runs again");
		expect(m2.label).toBe(
			`M2 Cart integration with stacking, ${m2.statusLabel}, 3 subgoals, 1 changed · 1 new · 1 runs again after your goal change`,
		);
		const html = overviewHtml(panel);
		// drawn with no-break spaces inside each part and before its dot, so a narrow row wraps it only between them
		expect(html).toContain('<span class="tag">1\u00a0changed\u00a0· 1\u00a0new\u00a0· 1\u00a0runs\u00a0again</span>');
		// and a narrow overview wraps it there: on one line it would widen the facts' shared auto column, which
		// takes its width from every title (the narrow rows' titles are minmax(0, 1fr))
		const base = readFileSync(new NodeURL("../src/styles/base.css", import.meta.url), "utf8").replace(
			/\/\*[\s\S]*?\*\//g,
			"",
		);
		const narrow = base.slice(base.indexOf("@container workflow (max-width: 768px)"));
		expect(narrow.slice(0, narrow.indexOf("@container workflow (max-width: 480px)"))).toMatch(
			/\.ov-f \.tag \{\s*max-width: min-content;\s*\}/,
		);
		expect(html).not.toContain("Dropped by the repair");
		expect(rowWith(panel, /^Held after plan/)?.text).toBe(
			"Held after plan · review the repaired plan · waiting for you",
		);
	});

	it("today's server: opens at the first hold after the repair's plan (its armed pause), with the same marks", () => {
		const old = panelOf(repaired("legacy").held("before_start", undefined, "M2.1").events, true);
		const fresh = panelOf(repaired("new").held("after_plan", "goal_repair").events, true);
		expect(old.overview?.expand).toBe(true);
		expect(old.overview?.changes?.marks).toEqual(fresh.overview?.changes?.marks);
		expect(old.overview?.rows.map((r) => r.label)).toEqual(fresh.overview?.rows.map((r) => r.label));
		expect(rowWith(old, /^Held before M2\.1/)?.text).toBe(
			"Held before M2.1 · review the repaired plan · waiting for you",
		);
	});

	it("today's server: the agent re-plans before the hold; that hold is still the review, with the repair's marks", () => {
		// the server prompts the agent after the repair; the scripted agent plans again (nothing changed) and holds
		const b = repaired("legacy").plan(TREE2, ORDER, { version: 3 }, []).held("after_plan");
		const panel = panelOf(b.events, true);
		expect(panel.overview?.version).toBe(3);
		expect(panel.overview?.expand).toBe(true);
		expect(panel.overview?.changes).toMatchObject({
			planVersion: 2,
			marks: { "M2.1": "rerun", "M2.2": "changed", "M2.3": "new" },
		});
		expect(rowWith(panel, /^Held after plan/)?.text).toBe(
			"Held after plan · review the repaired plan · waiting for you",
		);
		// a module the agent's re-plan added is not the repair's
		const base = repaired("legacy");
		const added = base.plan(TREE2, [...ORDER, "M4"], { version: 3 }, [base.version("M4")]).held("after_plan");
		expect(panelOf(added.events, true).overview?.changes?.marks.M4).toBeUndefined();
	});

	it("keeps a mark until its module starts again; the review is over once one has started", () => {
		const b = repaired("new").held("after_plan", "goal_repair").resume().begin("M2.1", 2);
		let panel = panelOf(b.events, true);
		expect(panel.overview?.expand).toBe(false);
		expect(panel.overview?.changes?.marks).toEqual({ "M2.2": "changed", "M2.3": "new" });
		expect(goalRow(TREE2.children[1]!, rowsOf(panel)).changeCount).toEqual({ new: 1, changed: 1, rerun: 0 });
		// a later hold is not the review: the overview stays folded, the held row says nothing more
		b.finish("M2.1", 2).held("before_start", undefined, "M2.2");
		panel = panelOf(b.events, true);
		expect(panel.overview?.expand).toBe(false);
		expect(rowWith(panel, /^Held before M2\.2/)?.text).toBe("Held before M2.2 · waiting for you");
		b.resume().begin("M2.2", 1, 2).finish("M2.2").begin("M2.3");
		panel = panelOf(b.events, true);
		expect(panel.overview?.changes).toBeUndefined();
		expect(panel.overview?.rows.some((r) => r.change)).toBe(false);
		expect(overviewHtml(panel)).not.toContain('class="tag"');
	});

	it("lists what the repair dropped under the overview's header", () => {
		const b = repaired("new", TREE3, ["M1", "M2.1", "M2.3", "M3"], ["M2.3"]).held("after_plan", "goal_repair");
		const panel = panelOf(b.events, true);
		expect(panel.overview?.changes?.dropped).toEqual([{ id: "M2.2", title: "Module M2.2" }]);
		const html = overviewHtml(panel);
		expect(text(html)).toContain("Dropped by the repair: M2.2 Module M2.2");
		expect(html).toContain('<span class="mono">M2.2</span>');
		// one line, cut at a narrow width: focusable, with all of it in its tooltip (as the lead line above it)
		expect(html).toContain('class="ov-why ov-drop" tabindex="0" data-tip="Dropped by the repair: M2.2 Module M2.2"');
	});

	it("tags the goal card's folders as the overview tags its rows", () => {
		const panel = panelOf(repaired("new").held("after_plan", "goal_repair").events, true);
		const html = renderToStaticMarkup(
			createElement(GoalDetails, { panel, node: TREE2.children[1]!, ui: ui({ goalPath: ["M2"] }) }),
		);
		// drawn with no-break spaces inside a part, never broken mid-word (base.css: the folder row breaks anywhere,
		// its tag only between parts; its id never shrinks), so a narrow card wraps it only between parts
		const tag = (words: string) =>
			`<span class="tag">${words}<span class="sr-only"> after your goal change</span></span>`;
		const base = readFileSync(new NodeURL("../src/styles/base.css", import.meta.url), "utf8").replace(
			/\/\*[\s\S]*?\*\//g,
			"",
		);
		expect(base).toMatch(/\.goal-folder-select \.tag \{\s*overflow-wrap: normal;\s*\}/);
		expect(base).toMatch(/\.goal-folder-select \.cid \{\s*flex-shrink: 0;/);
		expect(html).toContain('<span class="cid">M2.1</span>');
		expect(html).toContain(tag("runs\u00a0again"));
		expect(html).toContain(tag("changed"));
		expect(html).toContain(tag("new"));
		// the root's folders count the leaves under M2
		const root = renderToStaticMarkup(
			createElement(GoalDetails, { panel, node: TREE2, ui: ui({ goalPath: ["root"] }) }),
		);
		expect(root).toContain(tag("1\u00a0changed\u00a0· 1\u00a0new\u00a0· 1\u00a0runs\u00a0again"));
	});

	it("holds after a failed repair with the plan as it was: no marks, the held row says it failed", () => {
		const b = upToChange()
			.editGoal()
			.close("M2.1.1", "goal_revision", GOAL_REVISION_SUMMARY)
			.repairEnded("failed", { error: "The planner gave up" })
			.held("after_plan", "goal_repair_failed");
		const panel = panelOf(b.events, true);
		expect(panel.overview?.changes).toBeUndefined();
		expect(rowWith(panel, /^Held after plan/)?.text).toBe(
			"Held after plan · the goal change failed, the plan stays · waiting for you",
		);
	});

	it("marks nothing for a plan the agent re-planned, or one a redo restored", () => {
		const b = trace()
			.start()
			.plan(TREE1, ["M1", "M2.1", "M2.2", "M3"])
			.begin("M1")
			.finish("M1")
			.plan(TREE2, ORDER, { version: 2 })
			.held("after_plan");
		const panel = panelOf(b.events, true);
		expect(planChanges(reduceTrace(b.events), b.events)).toBeUndefined();
		expect(panel.overview?.expand).toBe(true);
		expect(panel.overview?.rows.some((r) => r.change)).toBe(false);
		expect(rowWith(panel, /^Held after plan/)?.text).toBe("Held after plan · waiting for you");
		// a redo past the repair restores the plan before it (cause redo_restore): nothing is marked any more
		const restored = repaired("new")
			.held("after_plan", "goal_repair")
			.resume()
			.plan(
				TREE1,
				["M1", "M2.1", "M2.2", "M3"],
				{
					version: 3,
					author: "user",
					rationale: "Restored the plan from before M1 for the redo",
					cause: { kind: "redo_restore", moduleId: "M1" },
				},
				[],
			);
		expect(panelOf(restored.events, true).overview?.changes).toBeUndefined();
	});
});
