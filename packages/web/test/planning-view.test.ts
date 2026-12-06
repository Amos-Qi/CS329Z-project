// @vitest-environment happy-dom
/**
 * Planning in the Now bar and the Log (PR17-8 Track B; protocol-plumbing §7.2-7.5; plan X6, X7). While the planner
 * builds the goal tree, the Now bar says so with how many goals it has checked and for how long, and shows no
 * action. Each goal-tree planning has a Log row (running, planned, failed, stopped) whose detail lists the planner's
 * answers, tokens and cost; the before-plan card lists it and its Steps tab has it as a step. A goal repair's
 * planning has no row of its own: it goes into the goal-change row's detail, and its count into the Revising
 * title. A module tool's rejection (module_tool_error) is a row and a step of the module it belongs to. A trace
 * without these events reads as before.
 */
import {
	type GoalContract,
	goalRepairInvalidation,
	goalRepairRationale,
	legacyGoalEditNote,
	type ModelUsage,
	type ModuleToolErrorCode,
	type ModuleVersion,
	type PlanGoalNode,
	type PlanningPurpose,
	type RunControlState,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogView } from "../src/components/LogView.tsx";
import { ModuleCard } from "../src/components/ModuleCard.tsx";
import { NowBar } from "../src/components/NowBar.tsx";
import { buildPanel, type Panel, PRE, type StepView } from "../src/model/panel.ts";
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
const tree = (m2 = "Cart integration"): PlanGoalNode => ({
	id: "root",
	goal: "Add discount codes",
	description: "Add discount codes.",
	input: [],
	output: [],
	children: [leaf("M1", "Discount model"), leaf("M2", m2)],
});
const contract = (goal: string): GoalContract => ({ goal, description: `${goal}.`, input: [], output: [] });
const usage = (input: number, output: number, cost: number, cacheRead = 0): ModelUsage => ({
	tokens: { input, output, cacheRead, cacheWrite: 0, total: input + output + cacheRead },
	cost,
});

interface Step {
	purpose?: PlanningPurpose;
	path?: string;
	goal?: string;
	outcome: "leaf" | "split" | "review" | "invalid" | "error";
	children?: number;
	error?: string;
	checked: number;
	pending: number;
	usage?: ModelUsage;
}

/** A synthetic trace builder: every event is one second after the previous one. */
function trace() {
	const events: TraceEvent[] = [];
	let actions = 0;
	let attempt: string | null = null;
	const time = () => T0 + 1000 * events.length;
	const push = (body: TraceEventBody) => {
		events.push({ ...body, seq: events.length, t: time() } as TraceEvent);
	};
	const version = (moduleId: string, v = 1, author: "agent" | "repair" = "agent"): ModuleVersion => ({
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
		start() {
			push({
				type: "run_started",
				run: { runId: "r1", taskId: "toy", model: "m", workspace: "/ws" },
				prompt: "Add discount codes",
			});
			return b;
		},
		read(path: string) {
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: { actionId, attemptId: attempt, tool: "read", args: { path }, startedAt: time() },
			});
			push({ type: "action_ended", actionId, isError: false, resultPreview: "x\n" });
			return b;
		},
		planning(planningId: string, kind: "plan" | "repair", extra: { toolCallId?: string; nodeId?: string } = {}) {
			push({ type: "planning_started", planningId, kind, ...extra, limits: { maxDepth: 3, maxNodes: 24 } });
			return b;
		},
		step(planningId: string, s: Step) {
			const { purpose = "plan-node", ...rest } = s;
			push({ type: "planning_step", planningId, purpose, ...rest, durationMs: 900 });
			return b;
		},
		planned(
			planningId: string,
			status: "completed" | "failed" | "aborted",
			extra: { checked: number; calls: number; usage: ModelUsage; error?: string; planVersion?: number },
		) {
			push({ type: "planning_ended", planningId, status, durationMs: 4000, ...extra });
			return b;
		},
		plan(order = ["M1", "M2"]) {
			push({
				type: "plan_version",
				plan: { version: 1, moduleOrder: order, author: "agent", createdAt: time(), tree: tree() },
				modules: order.map((id) => version(id)),
			});
			return b;
		},
		begin(moduleId: string) {
			attempt = `${moduleId}.1`;
			push({
				type: "attempt_started",
				attempt: { attemptId: attempt, moduleId, moduleVersion: 1, n: 1, status: "running", startedAt: time() },
			});
			return b;
		},
		finish(moduleId: string) {
			push({
				type: "attempt_ended",
				attemptId: `${moduleId}.1`,
				status: "completed",
				summary: `${moduleId} done`,
				validation: [{ criterion: `${moduleId} works`, met: true }],
			});
			attempt = null;
			return b;
		},
		toolError(
			tool: "plan_modules" | "start_module" | "finish_module",
			toolCallId: string,
			message: string,
			extra: { moduleId?: string; attemptId?: string; code?: ModuleToolErrorCode } = {},
		) {
			push({ type: "module_tool_error", tool, toolCallId, message, ...extra });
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
		repaired(nodeId: string) {
			push({
				type: "plan_version",
				plan: {
					version: 2,
					moduleOrder: ["M1", "M2"],
					author: "repair",
					createdAt: time(),
					tree: tree("Cart with stacking"),
					rationale: goalRepairRationale(nodeId),
					cause: { kind: "goal_edit", nodeId, interventionId: "g1" },
				},
				modules: [version("M2", 2, "repair")],
			});
			push({ type: "goal_repair_ended", interventionId: "g1", outcome: "applied", planVersion: 2, affected: [] });
			return b;
		},
		/** How a server without edit_goal records a goal change: after its repair applied (plan, invalidation, then it). */
		legacyRepaired(nodeId: string, interventionId: string) {
			push({
				type: "plan_version",
				plan: {
					version: 2,
					moduleOrder: ["M1", "M2"],
					author: "user",
					createdAt: time(),
					tree: tree("Cart with stacking"),
					rationale: goalRepairRationale(nodeId),
				},
				modules: [version("M2", 2, "repair")],
			});
			push({ type: "attempts_invalidated", attemptIds: [], reason: goalRepairInvalidation(nodeId) });
			push({
				type: "intervention",
				intervention: {
					interventionId,
					kind: "edit_instructions",
					at: time(),
					moduleId: nodeId,
					note: legacyGoalEditNote(nodeId),
				},
			});
			return b;
		},
		end(status: "completed" | "aborted" | "error" = "completed") {
			push({ type: "run_ended", status, reason: status === "completed" ? "done" : "stopped" });
			return b;
		},
	};
	return b;
}

const LIVE: RunControlState = { runId: "r1", live: true, busy: false, pauseAtBoundary: false };

function panelOf(events: TraceEvent[], extra: { control?: RunControlState; now?: number } = {}): Panel {
	return buildPanel(reduceTrace(events), {
		events,
		now: extra.now ?? (events.at(-1)?.t ?? T0) + 500,
		replaying: false,
		...(extra.control ? { control: extra.control } : {}),
	});
}

function uiOf(init: Partial<UiState> = {}): Ui {
	const store = new UiStore(init);
	return { ...bindActions(store), s: store.state };
}

const row = (panel: Panel, id: string) => panel.events.find((e) => e.id === id);
/** Text content of rendered markup (tags dropped). */
const text = (html: string) => html.replace(/<[^>]+>/g, "");
const bar = (panel: Panel) => renderToStaticMarkup(createElement(NowBar, { panel, ui: uiOf() }));
const events = (steps: StepView[]) =>
	steps.filter((s): s is Extract<StepView, { kind: "event" }> => s.kind === "event");
const card = (panel: Panel, id: string, exp: string | null = null) => {
	const mod = id === PRE ? panel.pre : panel.byId[id]!;
	return renderToStaticMarkup(
		createElement(ModuleCard, { panel, ui: uiOf({ sel: id, pinned: true, evOpen: true, exp }), mod }),
	);
};

/** The goal tree being planned: two answers so far. */
const planning = () =>
	trace()
		.start()
		.read("README.md")
		.planning("p1", "plan", { toolCallId: "tc1" })
		.step("p1", { path: "root", goal: "Add discount codes", outcome: "split", children: 2, checked: 1, pending: 2 })
		.step("p1", { path: "root.1", goal: "Discount model", outcome: "leaf", checked: 2, pending: 1 });

/** The same planning, ended and its plan written. */
const planned = () =>
	planning()
		.step("p1", { path: "root.2", outcome: "invalid", error: "missing goal", checked: 2, pending: 1 })
		.step("p1", {
			path: "root.2",
			goal: "Cart integration",
			outcome: "leaf",
			checked: 3,
			pending: 0,
			usage: usage(250, 50, 0.003),
		})
		.planned("p1", "completed", { checked: 3, calls: 4, usage: usage(1000, 234, 0.0123, 50), planVersion: 1 })
		.plan();

describe("the Now bar while the goal tree is planned", () => {
	it("says how many goals were checked and for how long, and shows no action", () => {
		const b = planning();
		const startedAt = b.events.find((e) => e.type === "planning_started")!.t;
		const panel = panelOf(b.events, { control: LIVE, now: startedAt + 42_000 });
		expect(panel.now.kind).toBe("starting");
		expect(panel.now.planning).toEqual({ kind: "plan", checked: 2, pending: 1, since: startedAt, clock: "0:42" });
		// the read before it is not what the agent is doing now
		expect(panel.now.action).toBeUndefined();
		const html = bar(panel);
		expect(text(html)).toContain("Planning the goal tree · 2 checked, 1 waiting");
		expect(html).toContain('aria-label="Planning for 0:42"');
		expect(html).not.toContain("README.md");
	});

	it("before the planner's first answer: the title alone", () => {
		const b = trace().start().planning("p1", "plan", { toolCallId: "tc1" });
		const html = bar(panelOf(b.events, { control: LIVE }));
		expect(text(html)).toContain("Planning the goal tree");
		expect(text(html)).not.toContain("checked");
	});

	it("once planned, the bar reads as before (no planning, no clock)", () => {
		const panel = panelOf(planned().events, { control: LIVE });
		expect(panel.now.planning).toBeUndefined();
		expect(bar(panel)).not.toContain("Planning for");
	});

	it("a re-plan inside a module: the planner is what runs, so the bar says so instead of the module's last action", () => {
		const b = planned()
			.begin("M1")
			.read("shop/cart.py")
			.planning("p2", "plan", { toolCallId: "tc5" })
			.step("p2", { path: "root", goal: "Add discount codes", outcome: "split", children: 3, checked: 1, pending: 3 });
		const startedAt = b.events.at(-2)!.t;
		const panel = panelOf(b.events, { control: LIVE, now: startedAt + 7_000 });
		expect(panel.now.kind).toBe("working");
		expect(panel.now.module?.id).toBe("M1");
		expect(panel.now.planning).toMatchObject({ kind: "plan", checked: 1, pending: 3, clock: "0:07" });
		expect(panel.now.action).toBeUndefined();
		const html = bar(panel);
		expect(text(html)).toContain("Planning the goal tree · 1 checked, 3 waiting");
		expect(text(html)).not.toContain("Working on");
		expect(html).toContain('aria-label="Planning for 0:07"');
		expect(html).not.toContain("shop/cart.py");
		// once it is planned, the module's own title and action come back
		const after = b
			.planned("p2", "completed", { checked: 4, calls: 3, usage: usage(10, 5, 0.001), planVersion: 2 })
			.read("shop/money.py");
		const back = panelOf(after.events, { control: LIVE });
		expect(back.now.planning).toBeUndefined();
		expect(text(bar(back))).toContain("Working on");
		expect(back.now.action?.object).toBe("shop/money.py");
	});

	it("in a replay of a live prefix the bar shows it too, without controls", () => {
		const b = planning();
		const panel = buildPanel(reduceTrace(b.events), { events: b.events, now: b.events.at(-1)!.t, replaying: true });
		expect(panel.now.planning?.kind).toBe("plan");
		expect(bar(panel)).not.toContain('data-k="stopbtn"');
	});
});

describe("a goal-tree planning in the Log and the before-plan station", () => {
	it("running: a row with the working glyph, listed under the before-plan station", () => {
		const panel = panelOf(planning().events, { control: LIVE });
		expect(row(panel, "planning:p1")).toMatchObject({
			mod: "plan",
			type: "plan",
			glyph: "working",
			text: "Planning the goal tree · 2 goals checked",
			mods: [PRE],
		});
		expect(panel.pre.planning?.map((p) => [p.status, p.text])).toEqual([
			["running", "Planning the goal tree · 2 goals checked"],
		]);
	});

	it("completed: what it checked and how long it took; its detail lists every answer, tokens and cost", () => {
		const panel = panelOf(planned().events);
		const r = row(panel, "planning:p1");
		expect(r).toMatchObject({ icon: "plan", text: "Planned the goal tree · 3 goals checked · 0:05" });
		expect(r?.detail).toEqual({
			kind: "text",
			icon: "plan",
			head: "planning p1 · 4 model calls · 1,284 tokens · $0.01",
			text: [
				"root “Add discount codes” → split into 2",
				"root.1 “Discount model” → a module",
				"root.2 → invalid answer: missing goal",
				"root.2 “Cart integration” → a module",
				"Tokens: 1,284 (1,000 in, 234 out, 50 cache read) · cost $0.01",
				"Took 0:05",
			].join("\n"),
		});
		// it comes before the plan it produced
		const ids = panel.events.map((e) => e.id);
		const plan = panel.events.findIndex((e) => e.text.startsWith("Plan v1"));
		expect(plan).toBeGreaterThan(0);
		expect(ids.indexOf("planning:p1")).toBeLessThan(plan);
	});

	it("completed: the before-plan card lists it, and its Steps tab has it as a step with the same detail", () => {
		const panel = panelOf(planned().events);
		const step = events(panel.pre.steps)[0];
		expect(step).toMatchObject({
			icon: "plan",
			text: "Planned the goal tree · 3 goals checked · 0:05",
			detail: { icon: "plan", head: "planning p1 · 4 model calls · 1,284 tokens · $0.01" },
		});
		const html = card(panel, PRE, step?.key);
		expect(text(html)).toContain("Planning");
		expect(html).toContain('data-tip="Started at 0:03 · its steps are in the Steps tab"');
		expect(text(html)).toContain("Tokens: 1,284 (1,000 in, 234 out, 50 cache read) · cost $0.01");
	});

	it("failed: the planner's error; the plan_modules rejection it caused has no second row", () => {
		const b = planning()
			.planned("p1", "failed", { checked: 2, calls: 3, usage: usage(800, 100, 0.01), error: "model returned no JSON" })
			.toolError("plan_modules", "tc1", "Planning failed: model returned no JSON", { code: "invalid_plan" });
		const panel = panelOf(b.events, { control: LIVE });
		expect(row(panel, "planning:p1")).toMatchObject({
			glyph: "failed",
			text: "Planning failed · model returned no JSON",
		});
		expect(row(panel, "planning:p1")?.detail).toMatchObject({
			text: expect.stringContaining("Error: model returned no JSON"),
		});
		expect(panel.events.filter((e) => e.id.startsWith("te:"))).toEqual([]);
		expect(events(panel.pre.steps).map((s) => [s.text, s.fail])).toEqual([
			["Planning failed · model returned no JSON", true],
		]);
	});

	it("stopped: the run ended while it ran (also a recorded trace that stops mid-planning)", () => {
		const ended = planning().end("aborted");
		expect(row(panelOf(ended.events), "planning:p1")).toMatchObject({
			glyph: "stopped",
			text: "Planning stopped · 2 goals checked",
		});
		// the server no longer runs it: the trace never ended, the planning did not finish
		const cut = panelOf(planning().events, { control: { ...LIVE, live: false } });
		expect(row(cut, "planning:p1")?.text).toBe("Planning stopped · 2 goals checked");
		expect(cut.now.planning).toBeUndefined();
	});
});

describe("a goal repair's planning (X6)", () => {
	const upToRepair = () =>
		planned()
			.begin("M1")
			.finish("M1")
			.editGoal("M2")
			.planning("p2", "repair", { nodeId: "M2" })
			.step("p2", {
				purpose: "repair-review",
				outcome: "review",
				checked: 4,
				pending: 0,
				usage: usage(300, 40, 0.004),
			});

	it("while it runs: the Revising title counts its goals; no row of its own", () => {
		const panel = panelOf(upToRepair().events, { control: LIVE });
		expect(panel.now.kind).toBe("revising");
		expect(panel.now.planning).toMatchObject({ kind: "repair", nodeId: "M2", checked: 4 });
		expect(text(bar(panel))).toContain("Revising the plan · after your change to M2 · 4 checked");
		expect(row(panel, "planning:p2")).toBeUndefined();
		expect(row(panel, "u:g1")?.text).toBe("Goal M2 changed · by you · revising…");
	});

	it("once applied: its answers, tokens and cost are in the goal-change row's detail", () => {
		const b = upToRepair()
			.planned("p2", "completed", { checked: 4, calls: 2, usage: usage(600, 80, 0.008), planVersion: 2 })
			.repaired("M2")
			.begin("M2")
			.finish("M2")
			.end();
		const panel = panelOf(b.events);
		expect(panel.events.filter((e) => e.id.startsWith("planning:")).map((e) => e.id)).toEqual(["planning:p1"]);
		const detail = row(panel, "u:g1")?.detail;
		expect(detail?.kind).toBe("goal");
		const repair = detail?.kind === "goal" ? detail.planning : undefined;
		expect(repair?.map((p) => [p.kind, p.interventionId, p.status, p.text])).toEqual([
			["repair", "g1", "completed", "Revised the plan after your change to goal M2 · 4 goals checked · 0:02"],
		]);
		expect(repair?.[0]?.detail.head).toBe("plan revision p2 · 2 model calls · 680 tokens · $0.0080");
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: uiOf({ view: "log", lexp: "u:g1" }) }));
		expect(text(html)).toContain(
			"Revised the plan after your change to goal M2 · 4 goals checked · 0:02 · plan revision p2 · 2 model calls",
		);
		expect(text(html)).toContain("reviewed the change");
		// the before-plan station lists both planner runs
		expect(panel.pre.planning?.map((p) => p.kind)).toEqual(["plan", "repair"]);
	});
});

describe("a goal repair's planning with its goal unknown", () => {
	it("reads 'after your goal change' (no goal to name), on the before-plan card and as its step", () => {
		const b = planned()
			.begin("M1")
			.finish("M1")
			.planning("p2", "repair")
			.planned("p2", "completed", { checked: 2, calls: 1, usage: usage(10, 5, 0) })
			.end();
		const panel = panelOf(b.events);
		const words = "Revised the plan after your goal change · 2 goals checked · 0:01";
		expect(panel.pre.planning?.map((p) => [p.kind, p.nodeId, p.text])).toEqual([
			["plan", undefined, "Planned the goal tree · 3 goals checked · 0:05"],
			["repair", undefined, words],
		]);
		expect(events(panel.pre.steps).map((s) => s.text)).toContain(words);
		// no goal-change row to go into: a row of its own, so the Log lists every planner run the card does
		expect(row(panel, "planning:p2")?.text).toBe(words);
	});
});

describe("a goal repair's planning from a server without edit_goal (legacy recording)", () => {
	it("an applied repair: its planning goes into the goal-change row recorded after it, with no row of its own", () => {
		const b = planned()
			.begin("M1")
			.finish("M1")
			.planning("p2", "repair", { nodeId: "M2" })
			.step("p2", { purpose: "repair-review", outcome: "review", checked: 1, pending: 0, usage: usage(300, 40, 0.004) })
			.planned("p2", "completed", { checked: 1, calls: 1, usage: usage(300, 40, 0.004), planVersion: 2 })
			.legacyRepaired("M2", "i9")
			.end();
		const panel = panelOf(b.events);
		expect(row(panel, "u:i9")?.text).toBe("Goal M2 changed · by you");
		const detail = row(panel, "u:i9")?.detail;
		const repair = detail?.kind === "goal" ? detail.planning : undefined;
		expect(repair?.map((p) => [p.planningId, p.interventionId, p.status])).toEqual([["p2", "i9", "completed"]]);
		expect(panel.events.filter((e) => e.id.startsWith("planning:")).map((e) => e.id)).toEqual(["planning:p1"]);
	});

	it("a failed repair (no goal change recorded): its own row with the planner's error, as on the before-plan card", () => {
		const b = planned()
			.begin("M1")
			.finish("M1")
			.planning("p2", "repair", { nodeId: "M2" })
			.planned("p2", "failed", { checked: 0, calls: 1, usage: usage(10, 5, 0), error: "planner said no" })
			// a later repair of the same goal that applied: the failed one's planning is not its
			.planning("p3", "repair", { nodeId: "M2" })
			.planned("p3", "completed", { checked: 1, calls: 1, usage: usage(10, 5, 0), planVersion: 2 })
			.legacyRepaired("M2", "i9")
			.end();
		const panel = panelOf(b.events);
		expect(row(panel, "planning:p2")).toMatchObject({
			glyph: "failed",
			text: "Plan revision failed · planner said no",
		});
		expect(row(panel, "planning:p3")).toBeUndefined();
		const detail = row(panel, "u:i9")?.detail;
		expect(detail?.kind === "goal" ? detail.planning?.map((p) => p.planningId) : undefined).toEqual(["p3"]);
		expect(panel.pre.planning?.map((p) => p.planningId)).toEqual(["p1", "p2", "p3"]);
	});

	it("live: a repair's planning that runs or just completed has no row of its own, then joins the goal change", () => {
		const repairRows = (panel: Panel) => panel.events.filter((e) => e.id === "planning:p2");
		const b = planned().begin("M1").finish("M1").planning("p2", "repair", { nodeId: "M2" });
		expect(repairRows(panelOf(b.events))).toEqual([]);
		b.planned("p2", "completed", { checked: 1, calls: 1, usage: usage(300, 40, 0.004), planVersion: 2 });
		// the goal change is recorded right after: no row that would vanish in between
		expect(repairRows(panelOf(b.events))).toEqual([]);
		b.legacyRepaired("M2", "i9");
		const panel = panelOf(b.events);
		expect(repairRows(panel)).toEqual([]);
		const detail = row(panel, "u:i9")?.detail;
		expect(detail?.kind === "goal" ? detail.planning?.map((p) => p.planningId) : undefined).toEqual(["p2"]);
	});
});

describe("a module tool's rejection (module_tool_error)", () => {
	it("finish_module inside M1: a row and a failed step of M1, with the reason's words", () => {
		const b = planned()
			.begin("M1")
			.toolError("finish_module", "tc9", "No evidence for criterion 'M1 works'", {
				moduleId: "M1",
				attemptId: "M1.1",
				code: "missing_evidence",
			})
			.finish("M1");
		const panel = panelOf(b.events, { control: LIVE });
		const te = panel.events.find((e) => e.id.startsWith("te:"));
		expect(te).toMatchObject({
			mod: "M1",
			type: "module",
			icon: "x",
			text: "finish_module M1 rejected · No evidence for criterion 'M1 works'",
			detail: {
				kind: "text",
				icon: "x",
				head: "finish_module M1 rejected · missing evidence",
				text: "No evidence for criterion 'M1 works'",
			},
			moduleId: "M1",
			attemptId: "M1.1",
		});
		expect(events(panel.byId.M1!.steps).map((s) => [s.text, s.fail])).toEqual([
			["finish_module M1 rejected · No evidence for criterion 'M1 works'", true],
		]);
		expect(events(panel.pre.steps).map((s) => s.kind)).toEqual(["event"]);
		const html = card(panel, "M1");
		expect(html).toContain('class="step fail"');
	});

	it("start_module with no attempt: the before-plan station's, with where it happened", () => {
		const b = planned()
			.begin("M1")
			.finish("M1")
			.toolError("start_module", "tc10", "Another module is active", { moduleId: "M2", code: "module_active" });
		const panel = panelOf(b.events, { control: LIVE });
		const te = panel.events.find((e) => e.id.startsWith("te:"));
		expect(te).toMatchObject({ mod: PRE, type: "module", text: "start_module M2 rejected · Another module is active" });
		expect(te?.moduleId).toBeUndefined();
		const step = events(panel.pre.steps).find((s) => s.text.startsWith("start_module"));
		expect(step).toMatchObject({ fail: true, where: "after M1" });
	});

	it("plan_modules rejected after its planning completed (the planning row says nothing of it): its own row", () => {
		const b = planned().toolError("plan_modules", "tc1", "Checkpoint failed: disk full");
		const panel = panelOf(b.events, { control: LIVE });
		expect(row(panel, "planning:p1")?.text).toBe("Planned the goal tree · 3 goals checked · 0:05");
		expect(panel.events.find((e) => e.id.startsWith("te:"))).toMatchObject({
			mod: PRE,
			type: "plan",
			text: "plan_modules rejected · Checkpoint failed: disk full",
		});
		expect(events(panel.pre.steps).map((s) => s.text)).toEqual([
			"Planned the goal tree · 3 goals checked · 0:05",
			"plan_modules rejected · Checkpoint failed: disk full",
		]);
	});

	it("plan_modules rejected outside any planning (the agent's own plan was invalid): its own row", () => {
		const b = trace()
			.start()
			.toolError("plan_modules", "tc2", "Plan has a cycle: M1 → M2 → M1", { code: "invalid_plan" });
		const panel = panelOf(b.events, { control: LIVE });
		expect(panel.events.find((e) => e.id.startsWith("te:"))).toMatchObject({
			mod: PRE,
			type: "plan",
			text: "plan_modules rejected · Plan has a cycle: M1 → M2 → M1",
			detail: { head: "plan_modules rejected · invalid plan" },
		});
	});
});

describe("a trace without planning events", () => {
	it("reads as before: no planning rows, lines, steps or Now bar planning", () => {
		const b = trace().start().read("README.md").plan().begin("M1").finish("M1");
		const live = panelOf(b.events, { control: LIVE });
		expect(live.now.planning).toBeUndefined();
		expect(live.pre.planning).toBeUndefined();
		expect(events(live.pre.steps)).toEqual([]);
		const ended = panelOf(b.begin("M2").finish("M2").end().events);
		expect(ended.events.some((e) => e.id.startsWith("planning:") || e.id.startsWith("te:"))).toBe(false);
		expect(ended.pre.planning).toBeUndefined();
		expect(text(card(ended, PRE))).not.toContain("Planning");
	});

	it("before the plan with no planner: the bar's starting title is unchanged", () => {
		const b = trace().start().read("README.md");
		const html = bar(panelOf(b.events, { control: LIVE }));
		expect(text(html)).not.toContain("Planning");
	});
});
