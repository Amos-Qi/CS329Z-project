// @vitest-environment happy-dom
import { type GoalEdit, type ModuleVersion, type PlanGoalNode, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoalDetails, GoalEditor, GoalFolders } from "../src/components/GoalDetails.tsx";
import { LogView } from "../src/components/LogView.tsx";
import { Metro } from "../src/components/Metro.tsx";
import { Work } from "../src/components/ModuleCard.tsx";
import { PlanOverview } from "../src/components/PlanOverview.tsx";
import { NO_CONTROLS } from "../src/controls.ts";
import { goalChangeCost, goalTrail, likelyAffected, topGoalId, topLevelPlan } from "../src/model/goal-navigation.ts";
import { buildPanel, type PlanGoalView, PRE } from "../src/model/panel.ts";
import { initialUi, type Ui, UiStore } from "../src/state/ui.ts";
import { EvidenceTabsContext, surveyEvidenceTabs } from "../src/ui/evidence-tabs.ts";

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

function panel(hierarchy?: PlanGoalNode, deps: Record<string, string[]> = {}, prompt = "Build app") {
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
			prompt,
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
	it("formats goal descriptions as Markdown lists and code while keeping HTML inert", () => {
		const hierarchy = structuredClone(nested);
		const description =
			"Split an expense fairly:\n\n1. Select the **activity's attendees**.\n2. Call `shareExpense(...)`.\n   - Use integer cents.\n\nKeep the source unchanged.\n\n<script>alert('unsafe')</script>";
		hierarchy.children[0]!.description = description;
		const view = panel(hierarchy);
		const html = renderToStaticMarkup(createElement(Work, { panel: view, ui: { s: initialUi({ sel: "M1" }) } as Ui }));
		expect(html).toContain("<ol>");
		expect(html).toContain("<ul>");
		expect(html).toContain("<strong>activity&#x27;s attendees</strong>");
		expect(html).toContain("<code>shareExpense(...)</code>");
		expect(html).toContain("<p>Keep the source unchanged.</p>");
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;");
		expect(hierarchy.children[0]!.description).toBe(description);
	});

	it("opens Diff by default for modules selected from either the tree or summary", () => {
		expect(initialUi()).toMatchObject({ evOpen: true, evTab: "diff" });
		const store = new UiStore({ evOpen: false, evTab: "steps" });
		store.panel = panel(nested);
		store.openGoal("M1.1.1");
		expect(store.state).toMatchObject({ evOpen: true, evTab: "diff" });
		store.openGoal("M1");
		expect(store.state.evOpen).toBe(false);
		store.selectMod("M1.1.2");
		expect(store.state).toMatchObject({ evOpen: true, evTab: "diff" });
	});

	it("exposes only steps, diff and test evidence in a survey module, even if history was previously selected", () => {
		const module = createElement(Work, {
			panel: panel(nested),
			ui: { s: initialUi({ sel: "M1.1.1", evTab: "versions" }) } as Ui,
		});
		const regular = renderToStaticMarkup(module);
		expect(regular).toContain('data-k="vchip"');
		expect(regular).toContain('id="tab-versions"');
		const survey = renderToStaticMarkup(
			createElement(EvidenceTabsContext.Provider, { value: surveyEvidenceTabs }, module),
		);
		expect(survey).not.toContain('data-k="vchip"');
		expect(survey).not.toContain("Instruction versions");
		expect(survey).not.toContain('id="tab-versions"');
		for (const tab of ["steps", "diff", "tests"]) expect(survey).toContain(`id="tab-${tab}"`);
		expect(survey).toContain('aria-labelledby="tab-steps"');
	});

	it("shows the contract and inputs/outputs before Done when, with its immediate parent", () => {
		const hierarchy = structuredClone(nested);
		const leaf = hierarchy.children[0]!.children[0]!.children[0]!;
		leaf.description = "Save each score to the leaderboard file.";
		leaf.input = ["A score"];
		leaf.output = ["A saved score"];
		const view = panel(hierarchy);
		view.byId["M1.1.1"]!.criteria = [{ text: "The score can be read back", st: "pending" }];
		const html = renderToStaticMarkup(
			createElement(Work, { panel: view, ui: { s: initialUi({ sel: "M1.1.1" }) } as Ui }),
		);
		const done = html.indexOf("Done when");
		expect(done).toBeGreaterThan(0);
		for (const text of ["Goal contract", leaf.description, "A score", "A saved score"])
			expect(html.indexOf(text)).toBeLessThan(done);
		expect(html).toContain("Parent: M1.1");
		expect(html).not.toContain("Parent: Root");
		const top = renderToStaticMarkup(createElement(Work, { panel: view, ui: { s: initialUi({ sel: "M1" }) } as Ui }));
		expect(top).toContain("Parent: Root");
	});

	it("opens the root from the circle beside the user request", async () => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const host = document.createElement("div");
		document.body.append(host);
		const mounted = createRoot(host);
		const openGoal = vi.fn();
		try {
			await act(async () =>
				mounted.render(
					createElement(PlanOverview, {
						panel: panel(nested),
						ui: { s: initialUi(), toggleOverview: () => {}, openGoal } as unknown as Ui,
					}),
				),
			);
			const circle = host.querySelector<HTMLElement>("[data-k=ov-root] .ov-root-open");
			expect(circle).not.toBeNull();
			await act(async () => circle?.click());
			expect(openGoal).toHaveBeenCalledWith("root");
		} finally {
			await act(async () => mounted.unmount());
			host.remove();
		}
	});

	it("shows goal changes in the selected card for root, parent and leaf nodes", () => {
		const view = panel(nested);
		const button = (html: string, k: string) =>
			html.match(new RegExp(`<button[^>]*data-k="${k}"[^>]*>.*?</button>`))?.[0] ?? "";
		// the visible words are the name (no aria-label that says something else): the request, or the goal
		const words: Record<string, string> = {
			root: "Change request…",
			M1: "Change goal M1…",
			"M1.1": "Change goal M1.1…",
			"M1.1.1": "Change goal M1.1.1…",
		};
		for (const [id, label] of Object.entries(words)) {
			const html = renderToStaticMarkup(createElement(Work, { panel: view, ui: { s: initialUi({ sel: id }) } as Ui }));
			expect(html).toContain(`aria-label="Details of ${id}"`);
			const goalButton = button(html, "goal-change");
			expect(goalButton.endsWith(`${label}</button>`)).toBe(true);
			expect(goalButton).not.toContain("aria-label");
			expect(html).toContain('id="cardT"');
		}
		view.live = false;
		const html = renderToStaticMarkup(
			createElement(GoalDetails, { panel: view, node: nested.children[0]!, ui: { s: initialUi() } as Ui }),
		);
		expect(html).not.toContain('data-k="goal-change"');
	});

	it("gives a leaf card both changes, told apart: its instructions (the primary) and its goal", () => {
		const view = panel(nested);
		const button = (html: string, k: string) =>
			html.match(new RegExp(`<button[^>]*data-k="${k}"[^>]*>.*?</button>`))?.[0] ?? "";
		const leaf = renderToStaticMarkup(
			createElement(Work, { panel: view, ui: { s: initialUi({ sel: "M2.1" }) } as Ui }),
		);
		expect(view.byId["M2.1"]?.primary).toBe("change");
		const prim = button(leaf, "prim");
		expect(prim).toContain('class="btn primary"');
		expect(prim.endsWith("Change instructions…</button>")).toBe(true);
		// the goal change steps back beside the primary; a parent goal's card has only it, as its primary
		const goal = button(leaf, "goal-change");
		expect(goal).toContain('class="btn"');
		expect(goal.endsWith("Change goal M2.1…</button>")).toBe(true);
		const parent = renderToStaticMarkup(
			createElement(Work, { panel: view, ui: { s: initialUi({ sel: "M2" }) } as Ui }),
		);
		expect(button(parent, "goal-change")).toContain('class="btn primary"');
		expect(parent).not.toContain('data-k="prim"');
		// a leaf named apart from its module (`n-M1` maps to M1) is named by its module, as its card is
		const named = panel(tree);
		const card = renderToStaticMarkup(createElement(Work, { panel: named, ui: { s: initialUi({ sel: "M1" }) } as Ui }));
		expect(button(card, "goal-change").endsWith("Change goal M1…</button>")).toBe(true);
		// a flat plan's card keeps its one primary, with the same words
		const flat = renderToStaticMarkup(
			createElement(Work, { panel: panel(), ui: { s: initialUi({ sel: "M1" }) } as Ui }),
		);
		expect(button(flat, "prim").endsWith("Change instructions…</button>")).toBe(true);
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
				root: false,
				cost: "Goals under M1 are re-planned.",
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
		expect(parent).toContain('class="goal-description"><p>Everything the browser shows</p>');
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

/**
 * A live tree run whose root is the user's real, multi-paragraph prompt, recorded as typed (with its final
 * line break) as both the root's goal and its one input, as the BFS planner records the request.
 */
const PROMPT =
	"Add discount codes to the shopping cart in this repository.\n\nThe repository is in the current directory. Run the tests with `python -m pytest -q`.";
const RAW = `${PROMPT}\n`;
function promptTree(): PlanGoalNode {
	return Object.assign(
		goal("root", RAW, [
			goal("G1", "Discount codes", [goal("n-M1", "Discount model", [], "M1"), goal("n-M2", "Apply codes", [], "M2")]),
			goal("G2", "Rules and tests", [goal("n-M3", "Rounding", [], "M3"), goal("n-M4", "Tests", [], "M4")]),
			goal("G3", "Docs", [goal("n-M5", "Document the codes", [], "M5")]),
		]),
		{ description: "Original user request", input: [RAW], output: ["Fulfill the user's request"] },
	);
}
/** M2 needs M1, M4 (under G2) needs M2; M3 and M5 need nothing. */
const promptPanel = () => panel(promptTree(), { M2: ["M1"], M4: ["M2"] }, RAW);
const editorProps = (edit: GoalEdit, cost: string, root = false) => ({
	edit,
	root,
	cost,
	disabled: false,
	stale: false,
	requested: false,
	onChange: () => {},
	onSave: () => {},
	onClose: () => {},
});
const editOf = (node: PlanGoalNode): GoalEdit => ({
	planVersion: 1,
	nodeId: node.id,
	goal: node.goal,
	description: node.description,
	input: [...node.input],
	output: [...node.output],
});

describe("the goal editor with a real prompt", () => {
	it("likelyAffected: the leaves under a goal plus everything depending on them, in plan order", () => {
		const view = promptPanel();
		expect(likelyAffected(view, "n-M3")).toEqual(["M3"]); // a leaf nothing depends on
		expect(likelyAffected(view, "n-M2")).toEqual(["M2", "M4"]); // a dependent in another branch
		expect(likelyAffected(view, "n-M1")).toEqual(["M1", "M2", "M4"]); // and its dependents in turn
		expect(likelyAffected(view, "G1")).toEqual(["M1", "M2", "M4"]); // a parent: its leaves and their dependents
		expect(likelyAffected(view, "G2")).toEqual(["M3", "M4"]);
		expect(likelyAffected(view, "root")).toEqual(["M1", "M2", "M3", "M4", "M5"]);
		expect(likelyAffected(view, "unknown")).toEqual([]);
	});

	it("words the cost by what the change re-plans: every module for the request, at least the affected ones below", () => {
		const view = promptPanel();
		expect(goalChangeCost(view, "root")).toBe(
			"Changing the request re-plans every goal: all 5 modules run again (files are kept). The run pauses before the next module.",
		);
		expect(goalChangeCost(view, "G2")).toBe(
			"Goals under G2 are re-planned. At least M3 and M4 run again; the review may add related goals. Unaffected work is kept. The run pauses before the next module.",
		);
		expect(goalChangeCost(view, "n-M3")).toBe(
			"This goal is re-planned. At least M3 runs again; the review may add related goals. Unaffected work is kept. The run pauses before the next module.",
		);
		// a wide branch names a few modules and counts the rest; a one-module request says so
		const parts = Array.from({ length: 12 }, (_, i) => goal(`n${i + 1}`, `Part ${i + 1}`, [], `M${i + 1}`));
		expect(goalChangeCost(panel(goal("root", "Build app", [goal("big", "All parts", parts)])), "big")).toContain(
			"At least M1, M2, M3, M4, M5, M6 and 6 more run again;",
		);
		expect(goalChangeCost(panel(goal("root", "Fix it", [goal("n1", "Fix", [], "M1")])), "root")).toContain(
			"re-plans every goal: its one module runs again (files are kept)",
		);
	});

	it("renders the root's prompt in a Goal textarea with both paragraphs, and no editable inputs or outputs", () => {
		const view = promptPanel();
		const html = renderToStaticMarkup(
			createElement(GoalEditor, editorProps(editOf(promptTree()), goalChangeCost(view, "root"), true)),
		);
		const title = html.match(/<textarea([^>]*id="goalTitle"[^>]*)>([^<]*)<\/textarea>/);
		expect(title?.[2]).toBe(RAW);
		// a row per line (the blank line and the final line break too) and one more where the long line wraps
		expect(title?.[1]).toContain('rows="5"');
		expect(title?.[1]).toContain('aria-describedby="goalCost"');
		expect(html).not.toContain('id="goalInput"');
		expect(html).not.toContain('id="goalOutput"');
		expect(html).toMatch(/The request(&#x27;|')s inputs and expected outputs stay as they are\./);
		expect(html).toContain("all 5 modules run again (files are kept)");
		expect(html).toContain("Ctrl+Enter saves.");
		// any other goal keeps its editable contract and names what runs again
		const parent = goalTrail(promptTree(), "G2")!.at(-1)!;
		parent.input = ["shop/cart.py"];
		const other = renderToStaticMarkup(
			createElement(GoalEditor, editorProps(editOf(parent), goalChangeCost(view, "G2"))),
		);
		expect(other).toMatch(/<textarea[^>]*id="goalTitle"[^>]*rows="1"[^>]*>Rules and tests<\/textarea>/);
		expect(other).toMatch(/<textarea[^>]*id="goalInput"[^>]*>shop\/cart.py<\/textarea>/);
		expect(other).toContain('id="goalOutput"');
		expect(other).toContain("At least M3 and M4 run again");
	});
});

describe("the goal editor in a live run (DOM)", () => {
	let host: HTMLDivElement | undefined;
	let root: Root | undefined;
	afterEach(async () => {
		if (root) await act(async () => root?.unmount());
		host?.remove();
		root = host = undefined;
	});
	/** GoalDetails for `nodeId` as the card mounts it, with a UI store that records what it sends. */
	async function mount(nodeId: string, view = promptPanel()) {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const store = new UiStore();
		store.panel = view;
		const sent: GoalEdit[] = [];
		store.controls = {
			...NO_CONTROLS,
			changeGoal: (edit) => {
				sent.push(edit);
				return true;
			},
		};
		const ui = {
			s: store.state,
			openGoal: store.openGoal,
			toggleGoal: store.toggleGoal,
			changeGoal: store.changeGoal,
		} as unknown as Ui;
		const node = goalTrail(view.overview!.tree, nodeId)!.at(-1)!;
		host = document.createElement("div");
		document.body.append(host);
		const mounted = createRoot(host);
		root = mounted;
		await act(async () => mounted.render(createElement(GoalDetails, { panel: view, ui, node })));
		const $ = <T extends Element = HTMLElement>(sel: string) => host?.querySelector<T>(sel) ?? null;
		await act(async () => $("[data-k=goal-change]")?.click());
		return { $, sent };
	}
	const type = (el: HTMLTextAreaElement | null, value: string) =>
		act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
			el?.dispatchEvent(new Event("input", { bubbles: true }));
		});
	const press = (el: Element | null, init: KeyboardEventInit) =>
		act(async () => {
			el?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
		});

	it("keeps the exact Markdown source when opening the goal editor", async () => {
		const hierarchy = structuredClone(nested);
		const source = "1. Select **attendees**.\n2. Call `shareExpense(...)`.\n\nKeep integer cents.";
		hierarchy.children[0]!.description = source;
		const { $ } = await mount("M1", panel(hierarchy));
		expect($<HTMLTextAreaElement>("#goalDescription")?.value).toBe(source);
	});

	it("opens the root with the whole prompt and saves on Ctrl+Enter with its paragraphs; the prompt input follows the new request", async () => {
		const { $, sent } = await mount("root");
		const title = $<HTMLTextAreaElement>("textarea#goalTitle");
		expect(title?.value).toBe(RAW);
		expect(document.activeElement).toBe(title);
		expect($("#goalInput")).toBeNull();
		expect($("#goalOutput")).toBeNull();
		expect($("#goalCost")?.textContent).toBe(
			"Changing the request re-plans every goal: all 5 modules run again (files are kept). The run pauses before the next module. Ctrl+Enter saves.",
		);
		// Enter alone is a new line, not a save
		await press(title, { key: "Enter" });
		expect(sent).toEqual([]);
		const changed = `  ${PROMPT.replace("current directory", "repo root")}\n\nKeep the public API.\n`;
		await type(title, changed);
		await press(title, { key: "Enter", ctrlKey: true });
		expect(sent).toHaveLength(1);
		// the planner recorded the request as the root's one input: it follows the new request (the old prompt
		// must not stay the root's input under it); the expected outputs go back as they were
		const next = `${PROMPT.replace("current directory", "repo root")}\n\nKeep the public API.`;
		expect(sent[0]).toEqual({
			planVersion: 1,
			nodeId: "root",
			goal: next,
			description: "Original user request",
			input: [next],
			output: ["Fulfill the user's request"],
		});
		expect($('[role="status"]')?.textContent).toContain("Goal revision requested");
	});

	it("sends nothing when only the ends changed (Cmd+Enter closes the editor), and keeps a goal's contract editable", async () => {
		const { $, sent } = await mount("root");
		await type($("textarea#goalTitle"), `  ${PROMPT}  \n\n`);
		await press($("textarea#goalTitle"), { key: "Enter", metaKey: true });
		expect(sent).toEqual([]);
		expect($("#goalEditor")).toBeNull();
		await act(async () => root?.unmount());
		root = undefined;
		host?.remove();

		const leaf = await mount("n-M3");
		expect(leaf.$("#goalInput")).not.toBeNull();
		expect(leaf.$("#goalCost")?.textContent).toContain("This goal is re-planned. At least M3 runs again;");
		await press(leaf.$("textarea#goalTitle"), { key: "Escape" });
		expect(leaf.$("#goalEditor")).toBeNull();
		expect(leaf.sent).toEqual([]);
	});

	it("does not save on Ctrl+Enter for a blank goal, a held key, or a key that ends an IME composition", async () => {
		const { $, sent } = await mount("n-M3");
		const title = () => $<HTMLTextAreaElement>("textarea#goalTitle");
		await type(title(), "  \n ");
		await press(title(), { key: "Enter", ctrlKey: true });
		expect(sent).toEqual([]);
		expect($("#goalEditor")).not.toBeNull(); // blocked like the Save button, not closed as a no-op
		expect($<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
		await type(title(), "Round half up");
		await press(title(), { key: "Enter", ctrlKey: true, isComposing: true });
		await press(title(), { key: "Enter", ctrlKey: true, repeat: true });
		expect(sent).toEqual([]);
		await press(title(), { key: "Enter", ctrlKey: true });
		expect(sent.map((edit) => edit.goal)).toEqual(["Round half up"]);
	});

	it("treats the tree's root as the request whatever its id: copy, fields and kept arrays agree", async () => {
		const request = Object.assign(promptTree(), { id: "app" });
		const view = panel(request, { M2: ["M1"], M4: ["M2"] }, RAW);
		const { $, sent } = await mount("app", view);
		expect($("#goalInput")).toBeNull();
		expect($("#goalCost")?.textContent).toContain("Changing the request re-plans every goal: all 5 modules run again");
		await type($("textarea#goalTitle"), `${PROMPT}\n\nKeep the public API.`);
		await press($("textarea#goalTitle"), { key: "Enter", metaKey: true });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			nodeId: "app",
			input: [`${PROMPT}\n\nKeep the public API.`],
			output: ["Fulfill the user's request"],
		});
		// a request with no modules yet does not count them
		const empty = { ...view, overview: { ...view.overview!, tree: goal("app", "Fix it") } };
		expect(goalChangeCost(empty, "app")).toBe(
			"Changing the request re-plans every goal (files are kept). The run pauses before the next module.",
		);
	});

	it("keeps a root's inputs as they are when they are not just the request, and when only the description changed", async () => {
		// a root whose input is not the prompt itself (another planner, or an edited contract): it goes back unchanged
		const request = Object.assign(promptTree(), { input: ["shop/cart.py", "README.md"] });
		const view = panel(request, { M2: ["M1"], M4: ["M2"] }, RAW);
		const { $, sent } = await mount("root", view);
		await type($("textarea#goalTitle"), `${PROMPT}\n\nKeep the public API.`);
		await press($("textarea#goalTitle"), { key: "Enter", ctrlKey: true });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			nodeId: "root",
			goal: `${PROMPT}\n\nKeep the public API.`,
			input: ["shop/cart.py", "README.md"],
		});
		await act(async () => root?.unmount());
		root = undefined;
		host?.remove();

		// the planner's shape, but the goal unchanged (only the description): the prompt input stays the prompt
		const same = await mount("root");
		await act(async () => {
			const field = same.$<HTMLTextAreaElement>("textarea#goalDescription");
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "The whole request");
			field?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await press(same.$("textarea#goalTitle"), { key: "Enter", ctrlKey: true });
		expect(same.sent).toHaveLength(1);
		expect(same.sent[0]).toMatchObject({ goal: RAW, description: "The whole request", input: [RAW] });
	});
});
