import { type ModuleVersion, type PlanGoalNode, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GoalDetails, GoalEditor, GoalFolders } from "../src/components/GoalDetails.tsx";
import { Metro } from "../src/components/Metro.tsx";
import { Work } from "../src/components/ModuleCard.tsx";
import { PlanOverview } from "../src/components/PlanOverview.tsx";
import { NO_CONTROLS } from "../src/controls.ts";
import { goalLevels, topGoalId, topLevelPlan } from "../src/model/goal-navigation.ts";
import { buildPanel, PRE } from "../src/model/panel.ts";
import { initialUi, type Ui, UiStore } from "../src/state/ui.ts";

const goal = (id: string, label: string, children: PlanGoalNode[] = [], moduleId?: string): PlanGoalNode => ({
	id,
	goal: label,
	description: "",
	input: [],
	output: [],
	children,
	moduleId,
});
const tree = goal("root", "Build app", [
	goal("ui", "Browser interface", [goal("render", "Render the board", [], "M1")]),
	goal("server", "Backend", [goal("serve", "Serve the app", [], "M2")]),
]);

function panel(hierarchy?: PlanGoalNode, deps: Record<string, string[]> = {}) {
	const leafIds = (node: PlanGoalNode): string[] => (node.moduleId ? [node.moduleId] : node.children.flatMap(leafIds));
	const ids = hierarchy ? leafIds(hierarchy) : ["M1", "M2"];
	const modules: ModuleVersion[] = ids.map((moduleId) => ({
		moduleId,
		version: 1,
		author: "agent",
		createdAt: 2,
		title: moduleId,
		purpose: "One outcome",
		instructions: "Implement it",
		inputs: [],
		outputs: [],
		skills: [],
		dependsOn: deps[moduleId] ?? [],
		validation: [],
	}));
	const events: TraceEvent[] = [
		{
			type: "run_started",
			seq: 0,
			t: 1,
			prompt: "Build app",
			run: { runId: "r", taskId: "test", model: "test", workspace: "/tmp/work" },
		},
		{
			type: "plan_version",
			seq: 1,
			t: 2,
			plan: { version: 1, author: "agent", createdAt: 2, moduleOrder: ids, tree: hierarchy },
			modules,
		},
	];
	return buildPanel(reduceTrace(events), {
		events,
		replaying: false,
		now: 3,
		control: { runId: "r", live: true, busy: false, pauseAtBoundary: false },
	});
}

const nested = goal("root", "Build app", [
	goal("M1", "Server", [
		goal("M1.1", "Leaderboard", [
			goal("M1.1.1", "Save scores", [], "M1.1.1"),
			goal("M1.1.2", "Read scores", [], "M1.1.2"),
		]),
		goal("M1.2", "Serve files", [], "M1.2"),
	]),
	goal("M2", "UI", [goal("M2.1", "Draw game", [], "M2.1"), goal("M2.2", "Handle controls", [], "M2.2")]),
]);
const render = (view = panel(nested), path: string[] = []) =>
	renderToStaticMarkup(
		createElement(PlanOverview, {
			panel: view,
			ui: { s: initialUi({ goalPath: path }), toggleOverview: () => {} } as Ui,
		}),
	);

describe("hierarchical plan overview", () => {
	it("shows goal changes in the selected card for root, parent and leaf nodes", () => {
		const view = panel(nested);
		for (const id of ["root", "M1", "M1.1", "M1.1.1"]) {
			const html = renderToStaticMarkup(createElement(Work, { panel: view, ui: { s: initialUi({ sel: id }) } as Ui }));
			expect(html).toContain(`aria-label="Details of ${id}"`);
			expect(html).toContain(`aria-label="Change ${id} goal"`);
			expect(html).toContain('id="cardT"');
		}
		view.live = false;
		const html = renderToStaticMarkup(
			createElement(GoalDetails, { panel: view, node: nested.children[0]!, ui: { s: initialUi() } as Ui }),
		);
		expect(html).not.toContain('aria-label="Change M1 goal"');
	});

	it("sends goal contracts with a plan version and refuses stale or busy requests", () => {
		const store = new UiStore();
		store.panel = panel(nested);
		const sent: unknown[] = [];
		store.controls = {
			...NO_CONTROLS,
			changeGoal: (edit) => {
				sent.push(edit);
				return true;
			},
		};
		const edit = {
			planVersion: 1,
			nodeId: "M1",
			goal: "New storage",
			description: "SQLite",
			input: [],
			output: ["rows"],
		};
		expect(store.changeGoal(edit)).toBe(true);
		expect(sent).toEqual([edit]);
		expect(store.changeGoal({ ...edit, planVersion: 0 })).toBe(false);
		store.panel.busy = true;
		expect(store.changeGoal(edit)).toBe(false);
	});

	it("renders the contract fields and a stale-plan message without losing the draft", () => {
		const edit = {
			planVersion: 1,
			nodeId: "M1",
			goal: "New storage",
			description: "SQLite",
			input: ["score"],
			output: ["rows"],
		};
		const html = renderToStaticMarkup(
			createElement(GoalEditor, {
				edit,
				stale: true,
				requested: false,
				disabled: false,
				onChange: () => {},
				onSave: () => {},
				onClose: () => {},
			}),
		);
		expect(html).toContain("New storage");
		expect(html).toContain("Inputs (one per line)");
		expect(html).toContain("Expected outputs (one per line)");
		expect(html).toContain("The plan changed");
		// the same parts as the module editors, so every skin styles it as it styles those
		expect(html).toContain('class="ov-goal-editor ed"');
		expect(html).toContain('class="lab" for="goalTitle"');
		expect(html).toMatch(/<div class="row"><button type="button" class="btn">Cancel<\/button><button type="submit"/);
	});

	it("marks the top-level branch in the overview while one of its leaves is open", () => {
		const html = renderToStaticMarkup(
			createElement(PlanOverview, {
				panel: panel(nested),
				ui: { s: initialUi({ sel: "M1.1.1" }), toggleOverview: () => {} } as Ui,
			}),
		);
		const row = (id: string) => html.match(new RegExp(`<button[^>]*data-k="ov-${id}"[^>]*>`))?.[0] ?? "";
		expect(row("M1")).toContain('aria-current="true"');
		expect(row("M2")).toContain('aria-current="false"');
		expect(html).toContain('class="ov-level-label lab"');
	});

	it("does not repeat a leaf's purpose as its goal description", () => {
		const leafTree = goal("root", "Build app", [goal("ui", "Browser interface", [goal("render", "Render", [], "M1")])]);
		leafTree.children[0]!.children[0]!.description = "One outcome";
		leafTree.children[0]!.description = "Everything the browser shows";
		const view = panel(leafTree);
		const leaf = renderToStaticMarkup(createElement(Work, { panel: view, ui: { s: initialUi({ sel: "M1" }) } as Ui }));
		expect(leaf.match(/One outcome/g)).toHaveLength(1);
		const parent = renderToStaticMarkup(
			createElement(Work, { panel: view, ui: { s: initialUi({ sel: "ui" }) } as Ui }),
		);
		expect(parent).toContain('class="goal-description">Everything the browser shows');
	});
	it("keeps execution rows as leaves and preserves old flat plans under the request", () => {
		expect(panel(tree).overview?.rows.map((row) => row.id)).toEqual(["M1", "M2"]);
		expect(panel().overview?.tree.children.map((node) => node.moduleId)).toEqual(["M1", "M2"]);
	});

	it("initially renders only the root and its direct children in one container", () => {
		const html = render();
		expect(html.match(/<section class="ov-level"/g)).toHaveLength(1);
		expect(html).toContain("Build app");
		expect(html).toContain('data-k="ov-M1"');
		expect(html).toContain('data-k="ov-M2"');
		expect(html).not.toContain('data-k="ov-M1.1"');
		expect(html).not.toContain("<details");
	});

	it("keeps the overview at root and depth one regardless of expanded folders", () => {
		const html = render(panel(nested), ["M1", "M1.1"]);
		expect(html.match(/<section class="ov-level"/g)).toHaveLength(1);
		expect(html).not.toContain('data-k="ov-M1.1"');
		expect(html).not.toContain('data-k="ov-M1.1.1"');
	});

	it("expands folders inside the detail card and retains siblings while selecting descendants", () => {
		const store = new UiStore();
		store.panel = panel(nested);
		store.reconcile();
		store.openGoal("M1");
		expect(store.state.sel).toBe("M1");
		const folders = (node = nested.children[0]!) =>
			renderToStaticMarkup(createElement(GoalFolders, { panel: store.panel!, ui: { s: store.state } as Ui, node }));
		expect(folders()).not.toContain('data-k="goal-M1.1"');
		store.toggleGoal("M1");
		expect(folders()).toContain('data-k="goal-M1.1"');
		expect(folders()).not.toContain('data-k="goal-M1.1.1"');
		store.toggleGoal("M1.1");
		expect(folders()).toContain('data-k="goal-M1.1.1"');
		expect(store.state.sel).toBe("M1");
		store.openGoal("M1.1.1");
		expect(store.state.sel).toBe("M1.1.1");
		const html = folders(nested.children[0]!.children[0]!.children[0]!);
		expect(html).toContain('data-k="goal-M1.1.2"');
		expect(html).toContain('data-k="goal-M1.2"');
		expect(html).toContain('aria-current="true"');
		store.toggleGoal("M1.1");
		expect(folders()).not.toContain('data-k="goal-M1.1.1"');
		expect(store.state.sel).toBe("M1.1.1");
		store.openGoal("root");
		expect(store.state.sel).toBe("root");
		store.openGoal("M2");
		expect(store.state.sel).toBe("M2");
		expect(goalLevels(nested, ["missing", "M1"])).toEqual([nested]);
	});

	it("resets open folders when the plan version changes", () => {
		const store = new UiStore();
		store.panel = panel(nested);
		store.reconcile();
		store.openGoal("M1");
		store.panel.overview = { ...store.panel.overview!, version: 2 };
		store.reconcile();
		expect(store.state.goalPath).toEqual([]);
	});

	it("shows only top-level stations and aggregates cross-parent dependencies without mutating execution", () => {
		const view = panel(nested, { "M1.1.2": ["M1.1.1"], "M2.1": ["M1.1.2"], "M2.2": ["M1.2"] });
		const top = topLevelPlan(view);
		expect(top.ids).toEqual(["M1", "M2"]);
		expect(top.edges).toEqual([["M1", "M2"]]);
		expect(top.byId.M2?.deps).toEqual(["M1"]);
		expect(view.ids).toEqual(["M1.1.1", "M1.1.2", "M1.2", "M2.1", "M2.2"]);
		expect(topGoalId(view, "M1.1.2")).toBe("M1");
		const html = renderToStaticMarkup(createElement(Metro, { panel: view, ui: { s: initialUi() } as Ui }));
		const stations = [...html.matchAll(/class="st[^"]*" data-id="([^"]+)"/g)].map((match) => match[1]);
		expect(stations).toEqual([PRE, "M1", "M2"]);
		expect(html).not.toContain('data-k="st-M1.1.2"');
	});

	it("summarizes descendant progress on the top-level station", () => {
		const view = panel(nested);
		view.byId["M1.1.1"]!.status = "working";
		expect(topLevelPlan(view).byId.M1?.status).toBe("working");
		for (const id of ["M1.1.1", "M1.1.2", "M1.2"]) view.byId[id]!.status = "verified";
		expect(topLevelPlan(view).byId.M1?.status).toBe("verified");
		expect(topLevelPlan(view).byId.M1?.canChange).toBe(false);
	});

	it("rolls a partly finished branch up as under way, and as unfinished once the run ended", () => {
		const view = panel(nested);
		view.byId["M1.1.1"]!.status = "unverified";
		expect(topLevelPlan(view).byId.M1?.status).toBe("working");
		const ended = { ...view, summary: {} as NonNullable<typeof view.summary> };
		expect(topLevelPlan(ended).byId.M1?.status).toBe("stopped");
		// a leaf a re-plan replaced does not hold the branch back
		for (const id of ["M1.1.2", "M1.2"]) view.byId[id]!.status = "verified";
		view.byId["M1.1.1"]!.status = "replaced";
		expect(topLevelPlan(view).byId.M1?.status).toBe("verified");
		expect(topLevelPlan(view).byId.M2?.status).toBe("pending");
	});

	it("navigates top-level stations without visiting deeper leaf stations", () => {
		const store = new UiStore();
		store.panel = panel(nested);
		store.reconcile();
		const station = (id: string) =>
			({
				closest: (selector: string) =>
					selector === "#stations" ? {} : selector === ".st" ? { dataset: { k: `st-${id}` } } : null,
			}) as unknown as Element;
		store.move(1, station("M1"));
		expect(store.state.sel).toBe("M2");
		expect(store.state.focus).toEqual(["st-M2"]);
		store.move(-1, station("M2"));
		expect(store.state.sel).toBe("M1");
		expect(store.state.focus).toEqual(["st-M1"]);
	});
});
