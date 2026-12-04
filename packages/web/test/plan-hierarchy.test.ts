import { type ModuleVersion, type PlanGoalNode, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GoalDetails, GoalEditor, GoalFolders } from "../src/components/GoalDetails.tsx";
import { LogView } from "../src/components/LogView.tsx";
import { Metro } from "../src/components/Metro.tsx";
import { Work } from "../src/components/ModuleCard.tsx";
import { PlanOverview } from "../src/components/PlanOverview.tsx";
import { NO_CONTROLS } from "../src/controls.ts";
import { topGoalId, topLevelPlan } from "../src/model/goal-navigation.ts";
import { buildPanel, type PlanGoalView, PRE } from "../src/model/panel.ts";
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

describe("the log's plan row (read-only goal tree)", () => {
	const contract = (node: PlanGoalNode, input: string[], output: string[], description = "") =>
		Object.assign(node, { input, output, description });
	const logTree = () =>
		goal("root", "Build app", [
			contract(
				goal("ui", "Browser interface", [
					contract(goal("n-M1", "Render the board", [], "M1"), [], ["board.js"], "Draws every cell"),
					goal("n-M2", "Handle keys", [], "M2"),
				]),
				["index.html"],
				["board.js", "keys.js"],
				"Everything the browser shows",
			),
			goal("server", "Backend", [goal("n-M3", "Serve the app", [], "M3")]),
		]);

	/** M1 finished (verified: it edited nothing), M2 and M3 not started; `ended`: the run then ended. */
	function logPanel(hierarchy: PlanGoalNode | undefined, ended = false) {
		const ids = ["M1", "M2", "M3"];
		const modules: ModuleVersion[] = ids.map((moduleId) => ({
			moduleId,
			version: 1,
			author: "agent",
			createdAt: 2,
			title: `Module ${moduleId}`,
			purpose: `Purpose of ${moduleId}`,
			instructions: `Implement ${moduleId}`,
			inputs: [],
			outputs: [],
			skills: [],
			dependsOn: moduleId === "M2" ? ["M1"] : [],
			validation: [`${moduleId} works`],
		}));
		const bodies = [
			{
				type: "run_started",
				prompt: "Build app",
				run: { runId: "r", taskId: "test", model: "test", workspace: "/tmp/work" },
			},
			{
				type: "plan_version",
				plan: { version: 1, author: "agent", createdAt: 2, moduleOrder: ids, tree: hierarchy },
				modules,
			},
			{
				type: "attempt_started",
				attempt: { attemptId: "M1.1", moduleId: "M1", moduleVersion: 1, n: 1, status: "running", startedAt: 3 },
			},
			{ type: "attempt_ended", attemptId: "M1.1", status: "completed", summary: "done", validation: [] },
			...(ended ? [{ type: "run_ended", status: "completed" }] : []),
		];
		const events = bodies.map((body, seq) => ({ ...body, seq, t: seq + 1 }) as TraceEvent);
		return buildPanel(reduceTrace(events), {
			events,
			replaying: false,
			now: events.length + 1,
			control: ended ? undefined : { runId: "r", live: true, busy: false, pauseAtBoundary: false },
		});
	}
	const planDetail = (view: ReturnType<typeof logPanel>) => {
		const detail = view.events.find((e) => e.kind === "plan")?.detail;
		if (detail?.kind !== "plan") throw new Error("no plan row");
		return detail;
	};
	const renderLog = (view: ReturnType<typeof logPanel>) =>
		renderToStaticMarkup(
			createElement(LogView, { panel: view, ui: { s: initialUi({ view: "log", lexp: "plan:1" }) } as Ui }),
		);

	it("carries the tree with each leaf's module status and each parent's roll-up, only when the plan has one", () => {
		const tree = planDetail(logPanel(logTree())).tree;
		expect(tree?.leaves).toEqual(["M1", "M2", "M3"]);
		const [ui, server] = tree?.children ?? [];
		expect([tree?.status, ui?.status, server?.status]).toEqual(["working", "working", "pending"]);
		expect(ui?.children.map((leaf) => [leaf.moduleId, leaf.status])).toEqual([
			["M1", "verified"],
			["M2", "pending"],
		]);
		expect(ui).toMatchObject({ input: ["index.html"], output: ["board.js", "keys.js"], leaves: ["M1", "M2"] });
		// once the run ended, a branch left partly done reads as unfinished, as on the overview
		const ended = planDetail(logPanel(logTree(), true)).tree;
		expect([ended?.status, ended?.children[0]?.status]).toEqual(["stopped", "stopped"]);
		// a plan recorded before trees: the overview synthesizes a flat tree, the log keeps its flat list
		const flat = logPanel(undefined);
		expect(flat.overview?.tree.children).toHaveLength(3);
		expect(planDetail(flat).tree).toBeUndefined();
		expect(planDetail(flat).modules.map((m) => m.id)).toEqual(["M1", "M2", "M3"]);
	});

	it("renders the tree in the plan row's detail with no goal control, and old plans as their flat list", () => {
		const html = renderLog(logPanel(logTree()));
		expect(html).toContain('class="plan gtree" aria-label="Goal tree"');
		// parents by goal id with their roll-up (the root's too), leaves by module id (not their goal id) with
		// their module status and title, and their goal where it is worded unlike the title
		expect(html).toContain('aria-label="Working, rolled up from M1, M2 and M3"');
		expect(html).toContain('aria-label="Working, rolled up from M1 and M2"');
		expect(html).toContain('aria-label="Not started, rolled up from M3"');
		expect(html).toMatch(
			/aria-label="Done, verified by tests"[^>]*>.*?<span class="cid"[^>]*>M1<\/span><span>Module M1</,
		);
		expect(html).toContain("Goal: Render the board");
		expect(html).not.toContain(">n-M1<");
		// the contract: a parent's description, inputs and expected outputs; a leaf's description where it says more
		expect(html).toContain("Everything the browser shows");
		expect(html).toContain("Inputs: index.html");
		expect(html).toContain("Expected outputs: board.js, keys.js");
		expect(html).toContain("Draws every cell");
		// each module once, inside the tree, as planned (deps, purpose, done-when, instructions)
		expect(html.match(/Implement M1/g)).toHaveLength(1);
		expect(html).toContain("Done when: M2 works");
		expect(html).toContain('aria-label="Depends on M1"');
		// read-only: goal edit stays a Modules-only live control
		expect(html).not.toContain("goal-change");
		expect(html).not.toMatch(/Change (root goal|ui|server)/);
		expect(html).not.toContain("goalEditor");

		const flat = renderLog(logPanel(undefined));
		expect(flat).not.toContain("gtree");
		expect(flat).not.toContain("rolled up");
		expect(flat.match(/Implement M\d/g)).toEqual(["Implement M1", "Implement M2", "Implement M3"]);
	});

	it("retains main's end summary alongside the feature branch's goal tree and contracts", () => {
		const html = renderLog(logPanel(logTree(), true));
		expect(html).toContain('aria-label="Goal tree"');
		expect(html).toContain('aria-label="Stopped, rolled up from M1 and M2"');
		expect(html).toContain("Expected outputs: board.js, keys.js");
		expect(html).toContain('id="lsumH"');
		expect(html).toContain('id="lsumMods"');
		expect(html).toContain('id="lsumIv"');
		expect(html).toContain('class="lsum"');
		expect(html.indexOf('class="lsum"')).toBeGreaterThan(html.indexOf('id="logList"'));
		expect(html).not.toContain("goal-change");
	});

	it("gives statuses only to the current plan's tree, so a plan a re-plan replaced misreports nothing", () => {
		// v1: a = M1, M2 and b = M3; M1 finishes; v2 drops M2 and M3 for c = M4; M4 finishes; the run ends
		const v1 = goal("root", "Build app", [
			goal("a", "Board", [goal("n1", "Render", [], "M1"), goal("n2", "Keys", [], "M2")]),
			goal("b", "Backend", [goal("n3", "Serve", [], "M3")]),
		]);
		const v2 = goal("root", "Build app", [
			goal("a", "Board", [goal("n1", "Render", [], "M1")]),
			goal("c", "Scores", [goal("n4", "Save", [], "M4")]),
		]);
		const mod = (moduleId: string): ModuleVersion => ({
			moduleId,
			version: 1,
			author: "agent",
			createdAt: 2,
			title: moduleId,
			purpose: `Purpose of ${moduleId}`,
			instructions: `Implement ${moduleId}`,
			inputs: [],
			outputs: [],
			skills: [],
			dependsOn: [],
			validation: [],
		});
		const attempt = (moduleId: string, startedAt: number) => [
			{
				type: "attempt_started",
				attempt: { attemptId: `${moduleId}.1`, moduleId, moduleVersion: 1, n: 1, status: "running", startedAt },
			},
			{ type: "attempt_ended", attemptId: `${moduleId}.1`, status: "completed", summary: "done", validation: [] },
		];
		const bodies = [
			{
				type: "run_started",
				prompt: "Build app",
				run: { runId: "r", taskId: "test", model: "test", workspace: "/tmp/w" },
			},
			{
				type: "plan_version",
				plan: { version: 1, author: "agent", createdAt: 2, moduleOrder: ["M1", "M2", "M3"], tree: v1 },
				modules: ["M1", "M2", "M3"].map(mod),
			},
			...attempt("M1", 3),
			{
				type: "plan_version",
				plan: { version: 2, author: "agent", createdAt: 5, moduleOrder: ["M1", "M4"], tree: v2 },
				modules: [mod("M4")],
			},
			...attempt("M4", 7),
			{ type: "run_ended", status: "completed" },
		];
		const events = bodies.map((body, seq) => ({ ...body, seq, t: seq + 1 }) as TraceEvent);
		const view = buildPanel(reduceTrace(events), { events, replaying: false, now: events.length + 1 });
		const plans = view.events.flatMap((e) => (e.detail.kind === "plan" ? [e.detail] : []));
		const statuses = (node?: PlanGoalView): [string, string | undefined][] =>
			node ? [[node.moduleId ?? node.id, node.status], ...node.children.flatMap(statuses)] : [];
		expect(plans.map((plan) => plan.version)).toEqual([1, 2]);
		expect(statuses(plans[0]?.tree).every(([, status]) => status === undefined)).toBe(true);
		expect(statuses(plans[1]?.tree)).toEqual([
			["root", "verified"],
			["a", "verified"],
			["M1", "verified"],
			["c", "verified"],
			["M4", "verified"],
		]);
		// the replaced plan's tree keeps its square bullets: no "Not started" or "Stopped" for M2, M3 or v1's root
		const old = renderLog(view);
		expect(old).toContain('class="plan gtree"');
		expect(old).not.toMatch(/aria-label="(Not started|Stopped|Working)/);
		expect(old.match(/class="gst" aria-hidden="true"/g)).toHaveLength(6);
	});
});
