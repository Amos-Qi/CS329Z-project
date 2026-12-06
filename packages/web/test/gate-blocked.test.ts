// @vitest-environment happy-dom
/**
 * A call the module gate refused (PR17-5 UI, web-live-gaps T5): it never ran, so it is no failure, no work outside
 * modules and never the Now bar's action. Its step says "not run" and why, its Log row reads
 * `Blocked · Read x (not run)`, the audit counts it apart (`N blocked`), and the summary lists it. Synthetic traces
 * in the shape the extension writes (action_started with `blocked`, then an action_ended with the gate's text) and
 * the older shape without `blocked` (the reducer classifies the gate's text), which must read the same; an older
 * audit without `blockedActions` counted the refused calls among its actions.
 */
import {
	type AuditReport,
	type BlockKind,
	GATE_TEXT,
	type ModuleVersion,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogView } from "../src/components/LogView.tsx";
import { Metro } from "../src/components/Metro.tsx";
import { ModuleCard, RunSummary } from "../src/components/ModuleCard.tsx";
import { NowBar } from "../src/components/NowBar.tsx";
import { BLOCK_WORDS, BLOCKED_TIP, buildPanel, type Panel, PRE } from "../src/model/panel.ts";
import { bindActions, type Ui, type UiState, UiStore } from "../src/state/ui.ts";

const T0 = 1_000_000;

type Shape = "new" | "legacy";

/** What the gate answers for each kind (the text an older reducer classifies). */
const GATE_REPLY: Record<BlockKind, string> = {
	no_module: `${GATE_TEXT.no_module} Call start_module first.`,
	plan_required: `${GATE_TEXT.plan_required} a plan: call plan_modules first.`,
	plan_first: `${GATE_TEXT.plan_first}.`,
	halted: `${GATE_TEXT.halted} at a module boundary.`,
};

/** A synthetic trace builder: every event is one second after the previous one. */
function trace() {
	const events: TraceEvent[] = [];
	let actions = 0;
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
				prompt: "Add discount codes to the cart.",
			});
			return b;
		},
		plan(order: string[]) {
			push({
				type: "plan_version",
				plan: { version: 1, moduleOrder: order, author: "agent", createdAt: time() },
				modules: order.map(version),
			});
			return b;
		},
		begin(moduleId: string) {
			attempt = `${moduleId}.1`;
			push({
				type: "attempt_started",
				attempt: {
					attemptId: attempt,
					moduleId,
					moduleVersion: 1,
					n: 1,
					status: "running",
					startedAt: time(),
				},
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
		read(path: string) {
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: { actionId, attemptId: attempt, tool: "read", args: { path }, startedAt: time() },
			});
			push({ type: "action_ended", actionId, isError: false, resultPreview: "line 1\nline 2\n" });
			return b;
		},
		edit(path: string) {
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: { actionId, attemptId: attempt, tool: "edit", args: { path }, startedAt: time() },
			});
			push({
				type: "action_ended",
				actionId,
				isError: false,
				fileChanges: [{ path, kind: "edit", patch: "@@ -1 +1,2 @@\n-old\n+new\n+more" }],
			});
			return b;
		},
		/**
		 * A call the gate refused: new = `blocked` set at action_started (the extension today), legacy = only the
		 * gate's text in the result. `open`: the action_ended is not written yet (a live prefix).
		 */
		blocked(
			shape: Shape,
			kind: BlockKind,
			tool: string,
			args: Record<string, unknown>,
			extra: { isTest?: boolean; open?: boolean } = {},
		) {
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: {
					actionId,
					attemptId: attempt,
					tool,
					args,
					startedAt: time(),
					...(extra.isTest ? { isTest: true } : {}),
					...(shape === "new" ? { blocked: kind } : { source: "host" as const }),
				},
			});
			if (!extra.open) push({ type: "action_ended", actionId, isError: true, resultPreview: GATE_REPLY[kind] });
			return b;
		},
		audit(report: Partial<AuditReport>) {
			push({
				type: "audit",
				report: { missingActions: [], unattributedChanges: [], assignedActions: 0, unassignedActions: 0, ...report },
			});
			return b;
		},
		end() {
			push({ type: "run_ended", status: "completed", reason: "done" });
			return b;
		},
	};
	return b;
}

function panelOf(events: TraceEvent[]): Panel {
	return buildPanel(reduceTrace(events), { events, now: (events.at(-1)?.t ?? T0) + 500, replaying: false });
}

/** The run's live control state (controls on). */
function livePanel(events: TraceEvent[]): Panel {
	return buildPanel(reduceTrace(events), {
		events,
		now: (events.at(-1)?.t ?? T0) + 500,
		replaying: false,
		control: { runId: "r1", live: true, busy: false, pauseAtBoundary: false },
	});
}

function uiOf(init: Partial<UiState> = {}): Ui {
	const store = new UiStore(init);
	return { ...bindActions(store), s: store.state };
}

const row = (panel: Panel, id: string) => panel.events.find((e) => e.id === id);
const audit = (panel: Panel) => row(panel, "audit");
/** Text content of rendered markup (tags dropped). */
const text = (html: string) => html.replace(/<[^>]+>/g, "");
/** The before-plan station's card with its Steps tab open. */
const preCard = (panel: Panel) =>
	renderToStaticMarkup(
		createElement(ModuleCard, { panel, ui: uiOf({ sel: PRE, pinned: true, evOpen: true }), mod: panel.pre }),
	);

const SHAPES: Shape[] = ["new", "legacy"];

describe("a blocked host call after the plan", () => {
	/** Read before the plan, M1 runs, then a read with no module active (refused): the audit as each server counts it. */
	const run = (shape: Shape) =>
		trace()
			.start()
			.read("README.md")
			.plan(["M1"])
			.begin("M1")
			.edit("shop/cart.py")
			.finish("M1")
			.blocked(shape, "no_module", "read", { path: "shop/money.py" })
			.audit(
				shape === "new"
					? { assignedActions: 1, unassignedActions: 1, blockedActions: 1 }
					: { assignedActions: 1, unassignedActions: 2 },
			)
			.end();

	it.each(SHAPES)("%s: not run, not failed, and no work outside modules", (shape) => {
		const panel = panelOf(run(shape).events);
		const act = panel.pre.actions.find((a) => a.target === "shop/money.py");
		expect(act).toMatchObject({ blocked: "no_module", exit: false });
		expect(act?.lines).toBeUndefined();
		// its output says why it did not run, then the gate's words
		expect(act?.out[0]).toEqual(["h", `  not run: ${BLOCK_WORDS.no_module}`]);
		// the station is still "Before plan": the refused call did nothing after the plan
		expect(panel.pre.title).toBe("Before plan");
		expect(panel.pre.desc).toBe("Read 1 file, 1 blocked");
		expect(panel.pre.tip).toContain("1 call blocked (not run)");
		expect(panel.pre.looked).toEqual(["README.md"]);
		// where it happened is still said on its step
		expect(act?.where).toBe("after M1");
		expect(row(panel, `a:${act?.id}`)).toMatchObject({
			icon: "x",
			text: "Blocked · Read shop/money.py (not run)",
		});
		// nothing outside a module is flagged (M1's own unverified flag aside)
		expect(panel.flags.filter((f) => !f.moduleId)).toEqual([]);
	});

	it.each(SHAPES)("%s: the audit counts it apart, with the same before-plan count", (shape) => {
		const panel = panelOf(run(shape).events);
		const r = audit(panel);
		expect(r?.text).toBe("Audit · 1 blocked");
		expect(r?.detail).toMatchObject({
			kind: "text",
			text: "1 actions in modules, 0 outside modules, 1 before plan\n1 call blocked by the module gate (not run)",
		});
	});

	it.each(SHAPES)("%s: the summary lists it, with no outside-modules finding", (shape) => {
		const panel = panelOf(run(shape).events);
		const s = panel.summary!;
		expect(s.blocked).toEqual([
			{
				id: "a3",
				t: "0:08",
				moduleId: null,
				tool: "read",
				target: "shop/money.py",
				kind: "no_module",
				why: BLOCK_WORDS.no_module,
			},
		]);
		const html = renderToStaticMarkup(createElement(RunSummary, { panel, ui: uiOf(), summary: s }));
		expect(text(html)).toContain("1blocked call");
		expect(html).toContain(`${BLOCKED_TIP}: read shop/money.py`);
		expect(html).not.toContain("outside modules");
		// the Log's summary has its audit row, listing why
		const log = renderToStaticMarkup(
			createElement(LogView, { panel, ui: uiOf({ view: "log", lexp: "sum:a:blocked" }) }),
		);
		expect(text(log)).toContain("1 blocked call");
		expect(text(log)).toContain(`read shop/money.py · ${BLOCK_WORDS.no_module}`);
	});

	it("its step reads 'not run' with the gate's reason, and the card's activity strip leaves it out", () => {
		const panel = panelOf(run("new").events);
		const html = preCard(panel);
		expect(html).toContain('aria-label="Blocked, read shop/money.py (not run): no module was active, after M1"');
		expect(html).toContain(`data-tip="Blocked by the module gate · ${BLOCK_WORDS.no_module}"`);
		expect(text(html)).toContain("not run");
		// the strip shows the one call that ran (README.md)
		expect(html).toContain('aria-label="Activity: 1 read, 0 edit, 0 command, 0 test runs"');
	});

	it("in the Log, its row has the blocked icon and no diff bar or failed mark", () => {
		const panel = panelOf(run("new").events);
		const html = renderToStaticMarkup(createElement(LogView, { panel, ui: uiOf({ view: "log" }) }));
		expect(text(html)).toContain("Blocked · Read shop/money.py (not run)");
		expect(html).not.toContain(", failed");
	});
});

describe("a blocked call while the run is live", () => {
	it("is never the Now bar's action, also before its result is recorded", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").finish("M1");
		const open = b.blocked("new", "no_module", "read", { path: "shop/money.py" }, { open: true });
		const panel = livePanel(open.events);
		expect(panel.now.action).toBeUndefined();
		const act = panel.pre.actions.find((a) => a.target === "shop/money.py");
		expect(act?.blocked).toBe("no_module");
		expect(act?.exit).toBe(false);
		expect(row(panel, `a:${act?.id}`)?.text).toBe("Blocked · Read shop/money.py (not run)");
		expect(panel.pre.title).toBe("Before plan");
		const bar = renderToStaticMarkup(createElement(NowBar, { panel, ui: uiOf() }));
		expect(bar).not.toContain("shop/money.py");
	});

	it("a refused command before its result is recorded never reads as running, nor as cut short once the run ended", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").finish("M1");
		const open = b.blocked("new", "no_module", "bash", { command: "pytest -q" }, { isTest: true, open: true });
		const act = livePanel(open.events).pre.actions.at(-1);
		expect(act).toMatchObject({ blocked: "no_module", live: false, stopped: false, exit: false });
		expect(act?.out).toEqual([["h", `  not run: ${BLOCK_WORDS.no_module}`]]);
		// the run ended before the gate's text was recorded: still not run, not stopped by you
		const ended = panelOf([
			...open.events,
			{
				type: "run_ended",
				status: "aborted",
				reason: "stopped",
				seq: open.events.length,
				t: T0 + 1000 * open.events.length,
			} as TraceEvent,
		]);
		const cut = ended.pre.actions.at(-1);
		expect(cut).toMatchObject({ blocked: "no_module", live: false, stopped: false });
		expect(cut?.out).toEqual([["h", `  not run: ${BLOCK_WORDS.no_module}`]]);
		expect(row(ended, `a:${cut?.id}`)?.text).toBe("Blocked · Run pytest (not run)");
	});

	it("legacy: once its result arrives it reads as blocked, and the bar shows no action", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").finish("M1");
		const panel = livePanel(b.blocked("legacy", "no_module", "read", { path: "shop/money.py" }).events);
		expect(panel.now.action).toBeUndefined();
		expect(panel.pre.actions.at(-1)).toMatchObject({ blocked: "no_module", exit: false });
	});
});

describe("a blocked call before the plan", () => {
	it.each(SHAPES)("%s: plan_required on an edit says to plan first, and flags nothing", (shape) => {
		const b = trace()
			.start()
			.read("README.md")
			.blocked(shape, "plan_required", "edit", { path: "shop/cart.py" })
			.plan(["M1"])
			.begin("M1")
			.edit("shop/cart.py")
			.finish("M1")
			.audit(
				shape === "new"
					? { assignedActions: 1, unassignedActions: 1, blockedActions: 1 }
					: { assignedActions: 1, unassignedActions: 2 },
			)
			.end();
		const panel = panelOf(b.events);
		const act = panel.pre.actions.find((a) => a.target === "shop/cart.py");
		expect(act).toMatchObject({ blocked: "plan_required", exit: false });
		// nothing came after the plan: no where-tags
		expect(act?.where).toBeUndefined();
		expect(panel.pre.title).toBe("Before plan");
		expect(panel.pre.desc).toBe("Read 1 file, 1 blocked");
		expect(row(panel, `a:${act?.id}`)?.text).toBe("Blocked · Edit shop/cart.py (not run)");
		// nothing outside a module is flagged (M1's own unverified flag aside)
		expect(panel.flags.filter((f) => !f.moduleId)).toEqual([]);
		expect(audit(panel)?.detail).toMatchObject({
			text: "1 actions in modules, 0 outside modules, 1 before plan\n1 call blocked by the module gate (not run)",
		});
		const html = preCard(panel);
		expect(html).toContain(`data-tip="Blocked by the module gate · ${BLOCK_WORDS.plan_required}"`);
		// the before-plan station's activity strip has a tick for the read only
		const metro = renderToStaticMarkup(createElement(Metro, { panel, ui: uiOf() }));
		expect(metro.match(/aria-label="Activity: [^"]*"/g)).toEqual([
			'aria-label="Activity: 1 read, 0 edit, 0 command, 0 test runs"',
		]);
	});
});

describe("a blocked read next to a real read of the same file", () => {
	it.each(SHAPES)("%s: opening the file's read goes to the read that ran", (shape) => {
		const b = trace()
			.start()
			.plan(["M1"])
			.begin("M1")
			.blocked(shape, "halted", "read", { path: "shop/cart.py" })
			.read("shop/cart.py")
			.finish("M1")
			.end();
		const panel = panelOf(b.events);
		const reads = (panel.byId.M1?.steps ?? []).flatMap((st) =>
			st.kind === "act" && st.act.type === "read" ? [st] : [],
		);
		expect(reads.map((st) => !!st.act.blocked)).toEqual([true, false]);
		const store = new UiStore({ sel: "M1", pinned: true });
		store.panel = panel;
		store.goRead("shop/cart.py");
		expect(store.state.exp).toBe(reads[1]?.key);
	});
});

describe("real work outside modules next to a blocked call", () => {
	it.each(SHAPES)("%s: an unassigned edit after the plan is still outside modules and flagged", (shape) => {
		const b = trace()
			.start()
			.plan(["M1"])
			.begin("M1")
			.edit("shop/cart.py")
			.finish("M1")
			.edit("shop/extra.py")
			.blocked(shape, "no_module", "read", { path: "shop/money.py" })
			.audit(
				shape === "new"
					? { assignedActions: 1, unassignedActions: 1, blockedActions: 1 }
					: { assignedActions: 1, unassignedActions: 2 },
			)
			.end();
		const panel = panelOf(b.events);
		expect(panel.pre.title).toBe("Outside modules");
		expect(panel.flags.filter((f) => !f.moduleId).map((f) => f.rule)).toEqual(["unassigned_edit"]);
		expect(audit(panel)?.text).toBe("Audit · 1 outside modules · 1 blocked");
		// no "before plan": the one unassigned call that ran came after it
		expect(audit(panel)?.detail).toMatchObject({
			text: "1 actions in modules, 1 outside modules\n1 call blocked by the module gate (not run)",
		});
		const html = renderToStaticMarkup(createElement(RunSummary, { panel, ui: uiOf(), summary: panel.summary! }));
		expect(text(html)).toContain("1blocked call");
	});
});

describe("a call halted inside a module", () => {
	it.each(SHAPES)("%s: not counted as the module's action or test, and listed with its module", (shape) => {
		const b = trace()
			.start()
			.plan(["M1", "M2"])
			.begin("M1")
			.edit("shop/cart.py")
			.blocked(shape, "halted", "bash", { command: "pytest -q" }, { isTest: true })
			.finish("M1")
			.audit(
				shape === "new"
					? { assignedActions: 1, unassignedActions: 0, blockedActions: 1 }
					: { assignedActions: 2, unassignedActions: 0 },
			)
			.end();
		const panel = panelOf(b.events);
		const m1 = panel.byId.M1!;
		expect(m1.actions.at(-1)).toMatchObject({ blocked: "halted", exit: false });
		expect(m1.tests).toBeNull();
		// an older server counted it among the module's actions: taken out
		expect(audit(panel)?.detail).toMatchObject({
			text: "1 actions in modules, 0 outside modules\n1 call blocked by the module gate (not run)",
		});
		expect(panel.summary?.blocked?.map((c) => [c.moduleId, c.kind, c.why])).toEqual([
			["M1", "halted", BLOCK_WORDS.halted],
		]);
	});
});

describe("audit counts", () => {
	it("an older audit that counted fewer calls than were blocked never goes below zero", () => {
		const b = trace()
			.start()
			.plan(["M1"])
			.begin("M1")
			.edit("shop/cart.py")
			.finish("M1")
			.blocked("legacy", "no_module", "read", { path: "a.py" })
			.blocked("legacy", "no_module", "read", { path: "b.py" })
			.audit({ assignedActions: 0, unassignedActions: 1 })
			.end();
		const panel = panelOf(b.events);
		expect(audit(panel)?.text).toBe("Audit · 2 blocked");
		expect(audit(panel)?.detail).toMatchObject({
			text: "0 actions in modules, 0 outside modules\n2 calls blocked by the module gate (not run)",
		});
	});

	it("the summary's pill names the first five refused calls; the Log's audit row lists every one", () => {
		let b = trace().start().plan(["M1"]).begin("M1").edit("shop/cart.py").finish("M1");
		for (let i = 1; i <= 7; i++) b = b.blocked("new", "no_module", "read", { path: `f${i}.py` });
		const panel = panelOf(b.audit({ assignedActions: 1, unassignedActions: 0, blockedActions: 7 }).end().events);
		expect(panel.summary?.blocked).toHaveLength(7);
		const html = renderToStaticMarkup(createElement(RunSummary, { panel, ui: uiOf(), summary: panel.summary! }));
		expect(html).toContain(`${BLOCKED_TIP}: read f1.py, read f2.py, read f3.py, read f4.py, read f5.py and 2 more`);
		expect(html).not.toContain("read f6.py");
		const log = renderToStaticMarkup(
			createElement(LogView, { panel, ui: uiOf({ view: "log", lexp: "sum:a:blocked" }) }),
		);
		expect(text(log)).toContain("7 blocked calls");
		expect(text(log)).toContain(`read f7.py · ${BLOCK_WORDS.no_module}`);
	});

	it("a run with no blocked call reads as before", () => {
		const b = trace()
			.start()
			.read("README.md")
			.plan(["M1"])
			.begin("M1")
			.edit("shop/cart.py")
			.finish("M1")
			.audit({ assignedActions: 1, unassignedActions: 1 })
			.end();
		const panel = panelOf(b.events);
		expect(audit(panel)?.text).toBe("Audit");
		expect(audit(panel)?.detail).toMatchObject({ text: "1 actions in modules, 0 outside modules, 1 before plan" });
		expect(panel.summary?.blocked).toBeUndefined();
		expect(panel.pre.desc).toBe("Read 1 file");
		expect(panel.pre.actions.every((a) => a.blocked === undefined)).toBe(true);
	});
});
