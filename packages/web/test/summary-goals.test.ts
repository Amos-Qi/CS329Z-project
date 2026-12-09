// @vitest-environment happy-dom
/**
 * T7 (PR17-7): a hierarchical run is summarized by goal. SummaryView.goals (tree order, rolled up), the outcome
 * line's `x of N goals done`, the summary card's goal headers, the Log's goal header rows, the module map's order
 * and goal labels; a flat plan keeps its summary as it was. And the Log's latest plan row, past five modules you
 * can change, offers one menu instead of a Change button each.
 */
import { type ModuleVersion, type PlanGoalNode, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LogView } from "../src/components/LogView.tsx";
import { RunSummary, Work } from "../src/components/ModuleCard.tsx";
import { NowBar } from "../src/components/NowBar.tsx";
import { mapModel, SummaryMap } from "../src/components/SummaryMap.tsx";
import { buildPanel, type Panel, STATUS_LABEL, summaryRows } from "../src/model/panel.ts";
import { bindActions, initialUi, type Ui, UiStore } from "../src/state/ui.ts";

const goal = (id: string, label: string, children: PlanGoalNode[] = [], moduleId?: string): PlanGoalNode => ({
	id,
	goal: label,
	description: "",
	input: [],
	output: [],
	children,
	moduleId,
});

/** The nested tree of plan-hierarchy.test.ts: M1 {M1.1 {M1.1.1, M1.1.2}, M1.2}, M2 {M2.1, M2.2}. */
const nested = () =>
	goal("root", "Build app", [
		goal("M1", "Server", [
			goal("M1.1", "Leaderboard", [
				goal("M1.1.1", "Save scores", [], "M1.1.1"),
				goal("M1.1.2", "Read scores", [], "M1.1.2"),
			]),
			goal("M1.2", "Serve files", [], "M1.2"),
		]),
		goal("M2", "UI\nwith the canvas", [
			goal("M2.1", "Draw game", [], "M2.1"),
			goal("M2.2", "Handle controls", [], "M2.2"),
		]),
	]);

const leafIds = (node: PlanGoalNode): string[] => (node.moduleId ? [node.moduleId] : node.children.flatMap(leafIds));

/**
 * A run of `tree` whose plan lists its modules in `order` (default: tree order). The modules in `done` run and
 * finish; `held`: the run holds after its plan; `ended`: the run then ends (else it stays live, nothing started).
 */
function run(
	tree: PlanGoalNode | undefined,
	opts: { order?: string[]; done?: string[]; redone?: string[]; held?: boolean; ended?: boolean } = {},
): Panel {
	const ids = opts.order ?? (tree ? leafIds(tree) : ["M1", "M2", "M3"]);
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
		dependsOn: [],
		validation: [],
	}));
	const bodies: Record<string, unknown>[] = [
		{ type: "run_started", prompt: "Build app", run: { runId: "r", taskId: "t", model: "m", workspace: "/tmp/w" } },
		{
			type: "plan_version",
			plan: { version: 1, author: "agent", createdAt: 2, moduleOrder: ids, ...(tree ? { tree } : {}) },
			modules,
		},
	];
	// each one edits a file and runs no test: done, claimed by the agent
	for (const id of opts.done ?? []) {
		const path = `src/${id}.py`;
		bodies.push(
			{
				type: "attempt_started",
				attempt: { attemptId: `${id}#1`, moduleId: id, moduleVersion: 1, n: 1, status: "running", startedAt: 3 },
			},
			{
				type: "action_started",
				action: { actionId: `a-${id}`, attemptId: `${id}#1`, tool: "edit", args: { path }, startedAt: 3 },
			},
			{
				type: "action_ended",
				actionId: `a-${id}`,
				isError: false,
				fileChanges: [{ path, kind: "edit", patch: "@@ -1 +1,2 @@\n-old\n+new\n+more" }],
			},
			{ type: "attempt_ended", attemptId: `${id}#1`, status: "completed", summary: "done", validation: [] },
		);
	}
	if (opts.held) bodies.push({ type: "boundary_paused", boundaryId: "b1", boundary: "after_plan" });
	// a redo threw these modules' work away, and the run ended before they ran again
	if (opts.redone?.length)
		bodies.push({
			type: "attempts_invalidated",
			attemptIds: opts.redone.map((id) => `${id}#1`),
			reason: "Redo requested",
			cause: "redo",
		});
	if (opts.ended) bodies.push({ type: "run_ended", status: "completed" });
	const events = bodies.map((body, seq) => ({ ...body, seq, t: seq + 1 }) as TraceEvent);
	return buildPanel(reduceTrace(events), {
		events,
		replaying: false,
		now: events.length + 1,
		control: opts.ended ? undefined : { runId: "r", live: true, busy: false, pauseAtBoundary: false },
	});
}

/** Plan order interleaves the goals (as dependencies across them can make it); the summary follows the tree. */
const ORDER = ["M2.1", "M1.1.1", "M1.1.2", "M2.2", "M1.2"];
const finished = () => run(nested(), { order: ORDER, done: ["M1.1.1", "M1.1.2", "M1.2", "M2.1"], ended: true });

const ui = (init: Parameters<typeof initialUi>[0] = {}) =>
	({ s: initialUi(init), selectMod: () => {} }) as unknown as Ui;

describe("SummaryView.goals: a hierarchical run by top-level goal", () => {
	it("lists the top-level goals in tree order, each with its leaves, roll-up and count", () => {
		const s = finished().summary!;
		// the modules stay in plan order (their own field); the goals carry the tree's order
		expect(s.modules.map((m) => m.id)).toEqual(ORDER);
		expect(s.goals).toEqual([
			{
				id: "M1",
				title: "Server",
				status: "unverified",
				statusLabel: STATUS_LABEL.unverified,
				leaf: false,
				leaves: ["M1.1.1", "M1.1.2", "M1.2"],
				finished: 3,
				total: 3,
				label: `M1 Server, ${STATUS_LABEL.unverified}, 3 of 3 modules finished`,
			},
			{
				id: "M2",
				// a goal's first line
				title: "UI",
				// one leaf finished, one never started, and the run is over: left unfinished
				status: "stopped",
				statusLabel: "Stopped",
				leaf: false,
				leaves: ["M2.1", "M2.2"],
				finished: 1,
				total: 2,
				label: "M2 UI, Stopped, 1 of 2 modules finished",
			},
		]);
		expect(s.counts).toMatchObject({ goals: 2, goalsDone: 1, modules: 5, finished: 4 });
		expect(s.outcome).toMatch(/^1 of 2 goals done · 4 of 5 modules finished · /);
		expect(s.outcomeParts.slice(0, 2)).toEqual(["1 of 2 goals done", "4 of 5 modules finished"]);
	});

	it("orders the views' rows by goal: a header before each goal's leaves, a top-level leaf alone", () => {
		const tree = nested();
		tree.children.push(goal("n-M3", "Docs", [], "M3"));
		const s = run(tree, { order: [...ORDER, "M3"], done: ["M3"], ended: true }).summary!;
		expect(s.goals?.map((g) => [g.id, g.leaf, g.leaves])).toEqual([
			["M1", false, ["M1.1.1", "M1.1.2", "M1.2"]],
			["M2", false, ["M2.1", "M2.2"]],
			["n-M3", true, ["M3"]],
		]);
		expect(s.outcome).toMatch(/^1 of 3 goals done · /);
		expect(summaryRows(s).map((r) => (r.kind === "goal" ? `goal ${r.goal.id}` : r.module.id))).toEqual([
			"goal M1",
			"M1.1.1",
			"M1.1.2",
			"M1.2",
			"goal M2",
			"M2.1",
			"M2.2",
			"M3",
		]);
	});

	it("counts a goal done only when every one of its modules finished, and its header does not read done", () => {
		// M2.2's work was thrown away by a redo and never ran again: the roll-up leaves it out (M2 would read
		// unverified, as on the Metro), but M2 is not done: its header says it was left unfinished, as the count does
		const panel = run(nested(), {
			done: ["M1.1.1", "M1.1.2", "M1.2", "M2.1", "M2.2"],
			redone: ["M2.2"],
			ended: true,
		});
		const s = panel.summary!;
		const m2 = s.goals?.find((g) => g.id === "M2");
		expect(m2?.status).toBe("stopped");
		expect(m2?.statusLabel).toBe(STATUS_LABEL.stopped);
		expect(m2?.label).toBe("M2 UI, Stopped, 1 of 2 modules finished");
		expect([m2?.finished, m2?.total]).toEqual([1, 2]);
		// the card's goal header: its words say the same
		const html = renderToStaticMarkup(createElement(RunSummary, { panel, ui: ui(), summary: s }));
		const header = html.match(/<li class="sum-goal" data-id="M2"[\s\S]*?<\/li>/)?.[0] ?? "";
		expect(header).toContain(", Stopped, 1 of 2 modules finished");
		expect(header).not.toContain("Done");
		expect(s.counts).toMatchObject({ goals: 2, goalsDone: 1 });
		expect(s.outcome).toMatch(/^1 of 2 goals done · 4 of 5 modules finished/);
	});

	it("has no goals for a flat plan, or a tree of top-level leaves only: the summary reads as before", () => {
		const flat = run(undefined, { done: ["M1"], ended: true }).summary!;
		expect(flat.goals).toBeUndefined();
		expect(flat.counts).not.toHaveProperty("goals");
		expect(flat.outcome).toMatch(/^1 of 3 modules finished/);
		const shallow = goal("root", "Build app", [goal("a", "A", [], "M1"), goal("b", "B", [], "M2")]);
		expect(run(shallow, { done: ["M1"], ended: true }).summary?.goals).toBeUndefined();
		// with no goals the rows are the modules in plan order
		expect(summaryRows(flat).map((r) => r.kind === "module" && r.module.id)).toEqual(["M1", "M2", "M3"]);
	});
});

describe("the summary card and the Log's end summary group the modules by goal", () => {
	it("omits the card's summary shortcut when a map provides return navigation for root, parent and leaf details", () => {
		const panel = finished();
		for (const sel of ["root", "M1", "M1.1.1"]) {
			const html = renderToStaticMarkup(createElement(Work, { panel, ui: ui({ sel }), hideSummaryButton: true }));
			expect(html).toContain(`aria-label="Details of ${sel}"`);
			expect(html).not.toContain('data-k="card-sumbtn"');
		}
	});

	it("opens parent and leaf nodes from the summary, and returns from both detail cards", async () => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const panel = finished();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const openGoal = vi.fn();
		const selectMod = vi.fn();
		const showSummary = vi.fn();
		const controls = { ...ui(), openGoal, selectMod, showSummary };
		try {
			await act(async () => root.render(createElement(RunSummary, { panel, ui: controls, summary: panel.summary! })));
			await act(async () => host.querySelector<HTMLElement>('[data-k="sum-goal-M1"]')?.click());
			expect(openGoal).toHaveBeenCalledWith("M1");
			await act(async () => host.querySelector<HTMLElement>('[data-k="sum-M1.1.1"]')?.click());
			expect(selectMod).toHaveBeenCalledWith("M1.1.1");
			expect(host.querySelector(".smap-sec")).toBeNull();
			for (const sel of ["M1", "M1.1", "M1.1.1"]) {
				await act(async () => root.render(createElement(Work, { panel, ui: { ...controls, s: initialUi({ sel }) } })));
				const back = host.querySelector<HTMLElement>('[data-k="card-sumbtn"]');
				expect(back?.textContent).toContain("Run summary");
				await act(async () => back?.click());
				expect(host.textContent).toContain(
					sel === "M1" ? "Parent: Root" : sel === "M1.1" ? "Parent: M1" : "Parent: M1.1",
				);
			}
			expect(showSummary).toHaveBeenCalledTimes(3);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});

	it("draws a goal header (glyph, id, title, count) before its leaf rows, in tree order", () => {
		const panel = finished();
		const html = renderToStaticMarkup(createElement(RunSummary, { panel, ui: ui(), summary: panel.summary! }));
		const at = (needle: string) => {
			const i = html.indexOf(needle);
			expect(i, needle).toBeGreaterThan(-1);
			return i;
		};
		const order = [
			'class="sum-goal" data-id="M1"',
			'data-k="sum-M1.1.1"',
			'data-k="sum-M1.1.2"',
			'data-k="sum-M1.2"',
			'class="sum-goal" data-id="M2"',
			'data-k="sum-M2.1"',
			'data-k="sum-M2.2"',
		].map(at);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		// The parent is a control with its id, title, status and count in words.
		const header = html.match(/<li class="sum-goal" data-id="M2"[^>]*>.*?<\/li>/)?.[0] ?? "";
		expect(header).toContain('data-k="sum-goal-M2"');
		expect(header).toContain(
			'<span class="cid">M2</span><span class="sum-gt">UI<span class="sum-gn" aria-hidden="true">1 of 2 finished</span></span>',
		);
		expect(header).toContain('<span class="sr-only">, Stopped, 1 of 2 modules finished</span>');
		// the rows' drift counts the headers too, one after another
		expect([...html.matchAll(/<li class="(?:sum-goal|ovr[^"]*)"[^>]*style="--i:(\d+)"/g)].map((m) => m[1])).toEqual([
			"0",
			"1",
			"2",
			"3",
			"4",
			"5",
			"6",
		]);
	});

	it("marks a top-level leaf's row where the rail starts again (a goal of its own)", () => {
		const tree = nested();
		tree.children.push(goal("n-M3", "Docs", [], "M3"));
		const panel = run(tree, { order: [...ORDER, "M3"], done: ["M3"], ended: true });
		const html = renderToStaticMarkup(createElement(RunSummary, { panel, ui: ui(), summary: panel.summary! }));
		expect(html).not.toContain('data-id="n-M3"');
		expect(html).toMatch(/<li class="ovr ran sum-gs" data-id="M3"/);
		expect(html.match(/sum-gs/g)).toHaveLength(1);
		// the Log sets its row apart the same way
		const log = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log" }) }));
		expect(log.match(/<li class="lr lgs">/g)).toHaveLength(1);
		expect(log).toMatch(
			/<li class="lr lgs"><div class="lrh"><div class="lrb lrs"[^>]*><span class="tm">[^<]*<\/span><span class="tag">M3<\/span>/,
		);
	});

	it("gives the Log a header row per goal (no control, nothing to expand or filter), then its modules", () => {
		const panel = finished();
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log" }) }));
		const mods = html.slice(html.indexOf('id="lsumMods"'), html.indexOf('id="lsumIv"'));
		const heads = [...mods.matchAll(/<li class="lr lgoal">(.*?)<\/li>/g)].map((m) => m[1] as string);
		expect(heads).toHaveLength(2);
		for (const head of heads) {
			expect(head).toContain('<div class="lrb lrs"');
			expect(head).not.toContain("aria-expanded");
			expect(head).not.toContain("data-k=");
			expect(head).not.toContain("Show ");
		}
		expect(heads[0]).toContain('<span class="tag">M1</span>');
		expect(heads[0]).toContain("Server · 3 of 3 modules finished");
		expect(heads[1]).toContain("UI · 1 of 2 modules finished");
		expect(heads[1]).toContain('<span class="sr-only">, Stopped</span>');
		// tree order: M1's header, its three modules, M2's header, its two
		const tags = [...mods.matchAll(/<span class="tag">([^<]+)<\/span>/g)].map((m) => m[1]);
		expect(tags).toEqual(["M1", "M1.1.1", "M1.1.2", "M1.2", "M2", "M2.1", "M2.2"]);
		// a module row still filters the Log to its events
		expect(mods).toContain('data-k="la-sum:m:M1.2"');
	});

	it("leaves a flat plan's card and Log rows without goal headers", () => {
		const panel = run(undefined, { done: ["M1"], ended: true });
		const card = renderToStaticMarkup(createElement(RunSummary, { panel, ui: ui(), summary: panel.summary! }));
		const log = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log" }) }));
		expect(card).not.toContain("sum-goal");
		expect(card).not.toContain("sum-gs");
		expect(log).not.toContain("lgoal");
		expect(log).not.toContain("lgs");
	});
});

describe("the module map follows the goal tree", () => {
	it("orders its nodes by goal and gives each the goal it is under (none for a top-level leaf)", () => {
		const tree = nested();
		tree.children.push(goal("n-M3", "Docs", [], "M3"));
		const s = run(tree, { order: ["M3", ...ORDER], done: ["M3", "M2.1"], ended: true }).summary!;
		expect(mapModel(s).nodes.map((n) => [n.id, n.group?.id])).toEqual([
			["M1.1.1", "M1"],
			["M1.1.2", "M1"],
			["M1.2", "M1"],
			["M2.1", "M2"],
			["M2.2", "M2"],
			["M3", undefined],
		]);
		expect(mapModel(s).nodes[0]?.group).toEqual({ id: "M1", title: "Server" });
		// a flat plan: plan order, no groups
		const flat = run(undefined, { done: ["M1"], ended: true }).summary!;
		expect(mapModel(flat).nodes.map((n) => [n.id, n.group])).toEqual([
			["M1", undefined],
			["M2", undefined],
			["M3", undefined],
		]);
	});

	it("labels each goal over its modules' columns, wide, from the columns' fixed geometry", () => {
		const s = finished().summary!;
		const html = renderToStaticMarkup(createElement(SummaryMap, { summary: s, onOpen: () => {} }));
		// 800px drawn before measuring, 5 columns, 22px gaps: a column is (800 - 4 * 22) / 5 = 142.4px
		expect(html).toContain('<div class="smap-goals">');
		const labels = [
			...html.matchAll(
				/<button type="button" class="smap-g" data-tip="([^"]+)" style="left:([\d.]+)(?:px)?;width:([\d.]+)px">/g,
			),
		];
		expect(labels.map((m) => [m[1], Number(m[2]), Number(m[3])])).toEqual([
			["M1 Server", 0, 3 * 142.4 + 2 * 22],
			["M2 UI", 3 * (142.4 + 22), 2 * 142.4 + 22],
		]);
		expect(html).toContain('<span class="smap-gi">M1</span> Server');
		// wide, no tags in the nodes (the label is over them)
		expect(html).not.toMatch(/<span class="smap-h">.*?<span class="tag">/);
		// a flat plan has no band
		const flat = run(undefined, { done: ["M1"], ended: true }).summary!;
		expect(renderToStaticMarkup(createElement(SummaryMap, { summary: flat, onOpen: () => {} }))).not.toContain(
			"smap-goals",
		);
	});

	it("tags each module with its goal's id before its own, stacked", async () => {
		const s = finished().summary!;
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const host = document.createElement("div");
		// narrow: under 120px a column, so the modules stack as rows
		Object.defineProperty(host, "clientWidth", { value: 360 });
		document.body.append(host);
		const root = createRoot(host);
		const box = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(360);
		await act(async () => root.render(createElement(SummaryMap, { summary: s, onOpen: () => {} })));
		expect(host.querySelector(".smap.rows")).not.toBeNull();
		expect(host.querySelector(".smap-goals")).toBeNull();
		const heads = [...host.querySelectorAll(".smap-h")].map((h) =>
			[...h.querySelectorAll(".tag, .cid")].map((x) => x.textContent),
		);
		expect(heads).toEqual([
			["M1", "M1.1.1"],
			["M1", "M1.1.2"],
			["M1", "M1.2"],
			["M2", "M2.1"],
			["M2", "M2.2"],
		]);
		box.mockRestore();
		await act(async () => root.unmount());
		host.remove();
	});
});

describe("the Log's latest plan row with many modules to change", () => {
	/** A live run of nine leaves under three goals, nothing started: every module can still change. */
	const many = () =>
		run(
			goal(
				"root",
				"Build app",
				["A", "B", "C"].map((g) =>
					goal(
						g,
						`Goal ${g}`,
						[1, 2, 3].map((n) => goal(`${g}${n}`, `Leaf ${g}${n}`, [], `M${g}${n}`)),
					),
				),
			),
		);

	it("renders one menu of the changeable ids and one Change… button instead of nine buttons", () => {
		const panel = many();
		expect(panel.modules.filter((m) => m.canChange)).toHaveLength(9);
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log" }) }));
		expect(html.match(/<select/g)).toHaveLength(1);
		expect(html).toContain('<select class="field" aria-label="Module to change" data-k="ls-plan:1"');
		expect(html.match(/<option /g)).toHaveLength(9);
		expect(html).not.toMatch(/>Change M[\w.]*…</);
		expect(html).toMatch(/data-k="la-plan:1-change" data-tip="Change MA1’s instructions \(used when it starts\)"/);
		expect(html).toContain("Change…</button>");
	});

	it("keeps a button each, with its tooltip, at five or fewer", () => {
		const panel = run(
			goal("root", "Build app", [
				goal(
					"A",
					"A",
					[1, 2, 3, 4, 5].map((n) => goal(`A${n}`, "x", [], `M${n}`)),
				),
			]),
		);
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: ui({ view: "log" }) }));
		expect(html).not.toContain("<select");
		expect(html.match(/>Change M\d…</g)).toHaveLength(5);
		expect(html).toContain('data-k="la-plan:1-M3" data-tip="Change M3’s instructions (used when it starts)"');
	});

	it("opens the chosen module's editor under the plan row", async () => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const panel = many();
		const opened: unknown[] = [];
		const props = {
			panel,
			ui: {
				...ui({ view: "log" }),
				openEditor: (...args: unknown[]) => opened.push(args),
			} as unknown as Ui,
		};
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () => root.render(createElement(LogView, props)));
		const select = host.querySelector<HTMLSelectElement>('select[aria-label="Module to change"]')!;
		expect(select.value).toBe("MA1");
		await act(async () => {
			select.value = "MB2";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const button = host.querySelector<HTMLButtonElement>('[data-k="la-plan:1-change"]')!;
		expect(button.dataset.tip).toBe("Change MB2’s instructions (used when it starts)");
		await act(async () => button.click());
		expect(opened).toEqual([["change", "MB2", { row: "plan:1", opener: "la-plan:1-change" }]]);
		await act(async () => root.unmount());
		host.remove();
	});

	it("shows the editor open under the row, and still lets you pick another module while it is open", async () => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const panel = many();
		const opened: unknown[] = [];
		// MC1's editor is open under the plan row (opened from its card: a Change editor's row is the latest plan row)
		const base = ui({ view: "log", editor: { kind: "change", id: "MC1", text: "x", note: "", row: "plan:1" } });
		const props = (u: Ui) => ({ panel, ui: u });
		const withEditor = { ...base, openEditor: (...args: unknown[]) => opened.push(args) } as unknown as Ui;
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () => root.render(createElement(LogView, props(withEditor))));
		const select = host.querySelector<HTMLSelectElement>('select[aria-label="Module to change"]')!;
		const button = () => host.querySelector<HTMLButtonElement>('[data-k="la-plan:1-change"]')!;
		expect(select.value).toBe("MC1");
		expect(button().getAttribute("aria-expanded")).toBe("true");
		// another pick while it is open: the menu takes it, and Change… opens that module's editor instead
		await act(async () => {
			select.value = "MA3";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(select.value).toBe("MA3");
		expect(button().getAttribute("aria-expanded")).toBe("false");
		await act(async () => button().click());
		expect(opened).toEqual([["change", "MA3", { row: "plan:1", opener: "la-plan:1-change" }]]);
		// once that editor is open, the menu shows it; closed, your last pick stays
		const nowOpen = { ...withEditor, s: { ...withEditor.s, editor: { ...withEditor.s.editor!, id: "MA3" } } } as Ui;
		await act(async () => root.render(createElement(LogView, props(nowOpen))));
		expect(select.value).toBe("MA3");
		expect(button().getAttribute("aria-expanded")).toBe("true");
		const closed = { ...withEditor, s: { ...withEditor.s, editor: null } } as Ui;
		await act(async () => root.render(createElement(LogView, props(closed))));
		expect(select.value).toBe("MA3");
		await act(async () => root.unmount());
		host.remove();
	});
});

describe("the decision card's Change says what it changes", () => {
	it("tells you it changes the next module's instructions, before it starts", () => {
		const panel = run(
			goal("root", "Build app", [goal("A", "A", [goal("A1", "x", [], "M1"), goal("A2", "y", [], "M2")])]),
			{
				held: true,
			},
		);
		const store = new UiStore();
		const html = renderToStaticMarkup(createElement(NowBar, { panel, ui: { ...bindActions(store), s: store.state } }));
		const button = html.match(/<button[^>]*data-k="dc-change"[^>]*>.*?<\/button>/)?.[0] ?? "";
		expect(button).toContain('data-tip="Change M1’s instructions before it starts"');
		expect(button.endsWith("Change M1 first</button>")).toBe(true);
	});
});
