// @vitest-environment happy-dom
/**
 * The end of a run in both views (attempts-checkpoints §2.3.4, §2.5 14-17; server-hardening §2.5; web-live-gaps
 * T9 web): an attempt the server closed at the run's end (attempt_ended "abandoned" with a cause) reads as
 * stopped, or never finished when the agent left it open, in the Now bar, the Log, the summary and the card; the
 * host's words for a shutdown reach the Log row and the Now bar; a benchmark trial's verifier result leads the
 * summary. Synthetic traces in the shape the server writes (checkpoint run_end → attempt_ended → audit →
 * run_ended), and the older shape without cause/reason, which must read as before.
 */
import {
	type AttemptCloseCause,
	type BenchmarkInfo,
	type FileChange,
	type ModuleVersion,
	type PlanGoalNode,
	type RunEndReason,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBenchmark } from "../src/api.ts";
import { LogView } from "../src/components/LogView.tsx";
import { Metro } from "../src/components/Metro.tsx";
import { ModuleCard, RunSummary } from "../src/components/ModuleCard.tsx";
import { NowBar } from "../src/components/NowBar.tsx";
import { topLevelPlan } from "../src/model/goal-navigation.ts";
import { buildPanel, NEVER_FINISHED_LABEL, type Panel, verifierResult } from "../src/model/panel.ts";
import { bindActions, initialUi, type Ui, UiStore } from "../src/state/ui.ts";

const T0 = 1_000_000;

/** A synthetic trace builder: every event is one second after the previous one. */
function trace() {
	const events: TraceEvent[] = [];
	let actions = 0;
	let interventions = 0;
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
		start(prompt = "Add discount codes to the cart.\nMore details.") {
			push({ type: "run_started", run: { runId: "r1", taskId: "toy", model: "m", workspace: "/ws" }, prompt });
			return b;
		},
		plan(order: string[], tree?: PlanGoalNode) {
			push({
				type: "plan_version",
				plan: { version: 1, moduleOrder: order, author: "agent", createdAt: time(), ...(tree ? { tree } : {}) },
				modules: order.map(version),
			});
			return b;
		},
		begin(moduleId: string, n = 1) {
			attempt = `${moduleId}.${n}`;
			push({
				type: "attempt_started",
				attempt: {
					attemptId: attempt,
					moduleId,
					moduleVersion: 1,
					n,
					status: "running",
					startedAt: time(),
					startEntryId: `e-${moduleId}`,
					startCheckpoint: `c-${moduleId}`,
				},
			});
			return b;
		},
		edit(path: string) {
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: { actionId, attemptId: attempt, tool: "edit", args: { path }, startedAt: time() },
			});
			const change: FileChange = { path, kind: "edit", patch: "@@ -1 +1,2 @@\n-old\n+new\n+more" };
			push({ type: "action_ended", actionId, isError: false, fileChanges: [change] });
			return b;
		},
		test(passed: number) {
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: {
					actionId,
					attemptId: attempt,
					tool: "bash",
					args: { command: "pytest -q" },
					startedAt: time(),
					isTest: true,
				},
			});
			push({
				type: "action_ended",
				actionId,
				isError: false,
				resultPreview: `${passed} passed in 0.01s\n`,
				test: { command: "pytest", passed, failed: 0, ok: true },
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
		intervene(kind: "stop" | "revise", fields: Record<string, string> = {}) {
			push({
				type: "intervention",
				intervention: { interventionId: `i${++interventions}`, kind, at: time(), ...fields },
			});
			return b;
		},
		/** The server's run end for an open attempt: run_end checkpoint, then the close with its end state. */
		close(moduleId: string, cause?: AttemptCloseCause, extra: { summary?: string; n?: number } = {}) {
			const attemptId = `${moduleId}.${extra.n ?? 1}`;
			push({
				type: "checkpoint",
				checkpoint: {
					checkpointId: "run_end-1",
					commit: "c-end",
					kind: "run_end",
					attemptId,
					planVersion: 1,
					createdAt: time(),
				},
			});
			push({
				type: "attempt_ended",
				attemptId,
				status: "abandoned",
				endCheckpoint: "c-end",
				fileChanges: [{ path: "b.txt", kind: "diff", patch: "@@ -0,0 +1 @@\n+x" }],
				...(cause ? { cause } : {}),
				...(extra.summary ? { summary: extra.summary } : {}),
			});
			attempt = null;
			return b;
		},
		invalidate(ids: string[]) {
			push({ type: "attempts_invalidated", attemptIds: ids, reason: "The overseer revised", cause: "redo" });
			return b;
		},
		audit() {
			push({
				type: "audit",
				report: { missingActions: [], unattributedChanges: [], assignedActions: 2, unassignedActions: 0 },
			});
			return b;
		},
		end(
			status: "completed" | "aborted" | "error",
			fields: { reason?: RunEndReason; error?: string; nextModule?: string; detail?: string } = {},
		) {
			push({ type: "run_ended", status, ...fields });
			return b;
		},
	};
	return b;
}

function panelOf(events: TraceEvent[], benchmark?: BenchmarkInfo): Panel {
	return buildPanel(reduceTrace(events), {
		events,
		now: (events.at(-1)?.t ?? T0) + 500,
		replaying: false,
		...(benchmark ? { benchmark } : {}),
	});
}

/** A UiStore's state bound to its actions, with `sel` and the view set. */
function uiOf(sel: string | null, view: "modules" | "log" = "modules"): Ui {
	const store = new UiStore();
	return { ...bindActions(store), s: { ...store.state, sel, view } };
}

const nowBar = (panel: Panel) => renderToStaticMarkup(createElement(NowBar, { panel, ui: uiOf(null) }));
const row = (panel: Panel, id: string) => panel.events.find((e) => e.id === id);
/** Text content of rendered markup (tags dropped, entities for the middle dot left as they are). */
const text = (html: string) => html.replace(/<[^>]+>/g, "");

describe("an attempt the server closed at the run's end", () => {
	it("stopped mid-module: Stopped in M1, row 'Stopped M1 · not finished', summary '1 stopped'", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").edit("a.txt");
		b.intervene("stop").close("M1", "stop").audit().end("aborted", { reason: "stopped" });
		const panel = panelOf(b.events);
		expect(panel.byId.M1!.status).toBe("stopped");
		// the closed attempt is where the run ended, not "before M1" (it is no longer running)
		expect(panel.now).toMatchObject({ kind: "stopped", stoppedWhere: "in" });
		expect(panel.now.module?.id).toBe("M1");
		expect(panel.now.incomplete).toBeUndefined();
		expect(row(panel, "f:M1.1")).toMatchObject({ text: "Stopped M1 · not finished", glyph: "stopped", kind: "finish" });
		// it never reached finish_module: its criteria wait, its row's detail says why
		expect(row(panel, "f:M1.1")?.detail).toMatchObject({
			kind: "finish",
			criteria: [{ text: "M1 works", st: "pending" }],
			summary: "The run was stopped before the agent finished this module.",
		});
		expect(panel.events.map((e) => e.text).slice(-4)).toEqual([
			"Stopped by you",
			"Stopped M1 · not finished",
			"Audit",
			"Run stopped",
		]);
		expect(panel.summary?.outcome).toBe("0 of 2 modules finished · 1 stopped · 1 not started");
		expect(panel.flags.filter((f) => f.rule === "unverified")).toEqual([]);
		expect(text(nowBar(panel))).toContain("Stopped in M1 · Module M1");
	});

	it("error mid-module: M1 stopped (not failed), Now 'Error in M1', row 'Stopped M1 · run error'", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").edit("a.txt");
		b.close("M1", "error").audit().end("error", { reason: "model_error", error: "Model call failed: 500 upstream" });
		const panel = panelOf(b.events);
		expect(panel.byId.M1!.status).toBe("stopped");
		expect(panel.now).toMatchObject({ kind: "error", stoppedWhere: "in", error: "Model call failed: 500 upstream" });
		expect(panel.now.module?.id).toBe("M1");
		expect(panel.now.incomplete).toBeUndefined();
		expect(row(panel, "f:M1.1")).toMatchObject({ text: "Stopped M1 · run error", glyph: "stopped" });
		expect(row(panel, "run1")?.text).toBe("Run error · Model call failed: 500 upstream");
		expect(panel.summary?.modules.map((m) => [m.id, m.outcome])).toEqual([
			["M1", "stopped"],
			["M2", "pending"],
		]);
		const bar = text(nowBar(panel));
		expect(bar).toContain("Error in M1 · Module M1");
		expect(bar).toContain("Model call failed: 500 upstream");
	});

	it("agent left M1 open: summary 'never finished', the flag sits on M1's close row, Now names the next module", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").edit("a.txt");
		b.close("M1", "unfinished").audit().end("error", {
			reason: "incomplete_plan",
			nextModule: "M1",
			error:
				"The agent stopped before completing the plan. Next unfinished module: M1. Planned modules must be started and finished through the module tools.",
		});
		const panel = panelOf(b.events);
		const m1 = panel.byId.M1!;
		expect(m1.status).toBe("unverified");
		// the unverified shape, but its words do not say "Done"
		expect(m1.statusLabel).toBe(NEVER_FINISHED_LABEL);
		expect(m1.tip).toContain(`M1 · Module M1 — ${NEVER_FINISHED_LABEL}`);
		expect(panel.overview?.rows[0]?.label).toBe(`M1 Module M1, ${NEVER_FINISHED_LABEL}`);
		expect(panel.summary?.modules.map((m) => [m.id, m.outcome])).toEqual([
			["M1", "unfinished"],
			["M2", "pending"],
		]);
		expect(panel.summary?.outcome).toBe("0 of 2 modules finished · 1 never finished · 1 not started");
		const close = row(panel, "f:M1.1");
		expect(close).toMatchObject({ text: "M1 never finished · no finish_module", glyph: "unverified", flag: true });
		// its close's diff (b.txt, from a command) is attributed to it as well
		expect(close?.flags.map((f) => f.text)).toEqual([
			"M1 was never finished (no finish_module)",
			"b.txt changed by a command in M1",
		]);
		expect(panel.now).toMatchObject({ kind: "error", stoppedWhere: "in", incomplete: { next: "M1" } });
		expect(row(panel, "run1")?.text).toBe("Run ended before the plan was finished · next M1");
		const bar = text(nowBar(panel));
		expect(bar).toContain("Ended in M1 · Module M1");
		expect(bar).toContain("Plan not finished · next M1");
	});

	it("attempt chips say stopped (or never finished), not abandoned", () => {
		// a goal repair closed M1.1 (an older server: no cause, its fixed summary), then M1 ran again
		const b = trace().start().plan(["M1", "M2"]).begin("M1").edit("a.txt");
		b.close("M1", undefined, { summary: "Interrupted for goal revision" });
		b.begin("M1", 2).edit("a.txt").test(2).finish("M1", 2).begin("M2").edit("b.txt");
		b.close("M2", "unfinished").audit().end("error", { reason: "incomplete_plan", nextModule: "M2" });
		const panel = panelOf(b.events);
		const m1 = panel.byId.M1!;
		expect(m1.attempts).toEqual([
			{ attemptId: "M1.1", n: 1, status: "abandoned", closedBy: "goal_revision", replaced: false, current: false },
			{ attemptId: "M1.2", n: 2, status: "completed", replaced: false, current: true },
		]);
		const card = renderToStaticMarkup(createElement(ModuleCard, { panel, ui: uiOf("M1"), mod: m1 }));
		expect(card).toContain('aria-label="Attempts: #1 stopped, #2 shown"');
		expect(card).not.toContain("abandoned");
		// an older close keeps its own summary; its row is worded from the cause the reducer gives it
		expect(row(panel, "f:M1.1")).toMatchObject({ text: "Stopped M1 · for a goal change", glyph: "stopped" });
		expect(row(panel, "f:M1.1")?.detail).toMatchObject({ summary: "Interrupted for goal revision" });
		// the never-finished module's card says so to a screen reader, not "Done, unverified"
		const m2 = renderToStaticMarkup(createElement(ModuleCard, { panel, ui: uiOf("M2"), mod: panel.byId.M2! }));
		expect(m2).toContain(`, ${NEVER_FINISHED_LABEL}`);
		expect(m2).not.toContain("Done, unverified");
	});

	it("words each close cause as the attempts table says; an older close without a cause reads as before", () => {
		const rows: [AttemptCloseCause | undefined, string, string][] = [
			["stop", "Stopped M1 · not finished", "stopped"],
			["shutdown", "Stopped M1 · server shut down", "stopped"],
			["error", "Stopped M1 · run error", "stopped"],
			["unfinished", "M1 never finished · no finish_module", "unverified"],
			["goal_revision", "Stopped M1 · for a goal change", "stopped"],
			[undefined, "Finish M1 · stopped", "stopped"],
		];
		for (const [cause, words, glyph] of rows) {
			const b = trace().start().plan(["M1"]).begin("M1").edit("a.txt").close("M1", cause).audit();
			const panel = panelOf(b.end("aborted").events);
			expect(row(panel, "f:M1.1"), String(cause)).toMatchObject({ text: words, glyph });
		}
	});

	it("a close cause this build does not know (a newer server) reads as an older close instead of breaking the Log", () => {
		const b = trace()
			.start()
			.plan(["M1"])
			.begin("M1")
			.edit("a.txt")
			.close("M1", "budget" as AttemptCloseCause);
		const panel = panelOf(b.audit().end("aborted").events);
		expect(row(panel, "f:M1.1")).toMatchObject({ text: "Finish M1 · stopped", glyph: "stopped" });
		expect(row(panel, "f:M1.1")?.detail).toMatchObject({ summary: undefined });
		expect(panel.byId.M1!.status).toBe("stopped");
	});

	it("the Now bar's progress says a module the agent left open never finished, not done", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").edit("a.txt").close("M1", "unfinished").audit();
		const panel = panelOf(b.end("error", { reason: "incomplete_plan", nextModule: "M1" }).events);
		expect(nowBar(panel)).toContain(`aria-label="Progress: M1 ${NEVER_FINISHED_LABEL}; M2 Not started"`);
	});

	it("the Metro, its goal groups and the Log's goal tree do not call a module the agent left open done", () => {
		const leaf = (id: string, moduleId: string): PlanGoalNode => ({
			id,
			goal: `Module ${moduleId}`,
			description: "",
			input: [],
			output: [],
			moduleId,
			children: [],
		});
		const tree: PlanGoalNode = {
			id: "root",
			goal: "Add discount codes",
			description: "",
			input: [],
			output: [],
			children: [
				leaf("g1", "M1"),
				{ id: "G2", goal: "Checkout", description: "", input: [], output: [], children: [leaf("g2", "M2")] },
				leaf("g3", "M3"),
			],
		};
		// M1 done (no test: "Done, unverified"); M2 left open; M3 left open too (an older server kept it running)
		const b = trace().start().plan(["M1", "M2", "M3"], tree).begin("M1").edit("a.txt").finish("M1");
		b.begin("M2").edit("b.txt").close("M2", "unfinished").begin("M3").edit("c.txt").close("M3", "unfinished");
		const panel = panelOf(b.audit().end("error", { reason: "incomplete_plan", nextModule: "M2" }).events);
		expect(panel.byId.M3!.statusLabel).toBe(NEVER_FINISHED_LABEL);
		const metro = renderToStaticMarkup(createElement(Metro, { panel, ui: { s: initialUi() } as Ui }));
		const station = (id: string) => metro.match(new RegExp(`<button[^>]*data-id="${id}"[^>]*>`))?.[0] ?? "";
		// a top-level module: its screen-reader name and its tooltip
		expect(station("M3")).toContain(`aria-label="M3 Module M3, ${NEVER_FINISHED_LABEL}`);
		expect(station("M3")).toContain(`data-tip="M3 Module M3 — ${NEVER_FINISHED_LABEL}.`);
		expect(station("M1")).toContain('aria-label="M1 Module M1, Done, unverified');
		// a goal group whose only leaf was never finished: not done, and none of its subtasks completed
		expect(station("G2")).toContain(`aria-label="G2 Checkout, ${NEVER_FINISHED_LABEL}`);
		expect(topLevelPlan(panel).byId.G2!.tip).toBe(`G2 Checkout — ${NEVER_FINISHED_LABEL}. 0 of 1 subtasks completed`);
		expect(metro).not.toContain("Done, unverified (no passing test after last edit). 1 of 1");
		// the Log's goal tree: the leaf and its parent say the same as the Modules view
		const log = renderToStaticMarkup(
			createElement(LogView, { panel, ui: { s: initialUi({ view: "log", lexp: "plan:1" }) } as Ui }),
		);
		expect(log).toContain(`data-tip="${NEVER_FINISHED_LABEL}"`);
		expect(log).toContain(`data-tip="${NEVER_FINISHED_LABEL}, rolled up from M2"`);
	});

	it("keeps the close row's status after a redo replaced that attempt", () => {
		const b = trace().start().plan(["M1"]).begin("M1").edit("a.txt").close("M1", "unfinished").audit();
		b.end("error", { reason: "incomplete_plan", nextModule: "M1" });
		b.intervene("revise", { moduleId: "M1", attemptId: "M1.1" }).invalidate(["M1.1"]).begin("M1", 2).edit("a.txt");
		const panel = panelOf(b.events);
		expect(row(panel, "f:M1.1")).toMatchObject({ text: "M1 never finished · no finish_module", glyph: "unverified" });
	});

	it("older traces: a run that completed with M1 still open reads as before (never finished, Stopped in M1 → in)", () => {
		const b = trace().start().plan(["M1", "M2"]).begin("M1").edit("a.txt").audit().end("completed");
		const panel = panelOf(b.events);
		expect(panel.byId.M1!.status).toBe("unverified");
		expect(panel.byId.M1!.statusLabel).toBe(NEVER_FINISHED_LABEL);
		expect(panel.summary?.outcome).toBe("0 of 2 modules finished · 1 never finished · 1 not started");
		// no close row: the flag has no row to sit on, as before
		expect(panel.events.some((e) => e.id === "f:M1.1")).toBe(false);
		expect(panel.now.kind).toBe("finished");
	});
});

describe("a run the host ended (server shutdown)", () => {
	const shutdown = () => {
		const b = trace().start().plan(["M1", "M2", "M3"]);
		b.begin("M1").edit("a.txt").test(1).finish("M1").begin("M2").edit("b.txt").test(1).finish("M2");
		b.begin("M3").edit("c.txt").close("M3", "shutdown").audit();
		return b.end("aborted", { reason: "shutdown", detail: "The server shut down (SIGINT)" });
	};

	it("says so in the Log rows and the Now bar, and nobody 'stopped' it", () => {
		const panel = panelOf(shutdown().events);
		expect(panel.byId.M3!.status).toBe("stopped");
		expect(row(panel, "f:M3.1")).toMatchObject({ text: "Stopped M3 · server shut down", glyph: "stopped" });
		expect(row(panel, "run1")).toMatchObject({
			text: "Run stopped · The server shut down (SIGINT)",
			glyph: "stopped",
			detail: { kind: "text", text: "The server shut down (SIGINT)\nAdd discount codes to the cart." },
		});
		expect(panel.events.some((e) => e.text === "Stopped by you")).toBe(false);
		expect(panel.now).toMatchObject({ kind: "stopped", stoppedWhere: "in", detail: "The server shut down (SIGINT)" });
		expect(panel.now.module?.id).toBe("M3");
		const bar = text(nowBar(panel));
		expect(bar).toContain("Stopped in M3 · Module M3");
		expect(bar).toContain("The server shut down (SIGINT)");
		expect(panel.summary?.outcome).toBe("2 of 3 modules finished · 2 verified by tests · 1 stopped");
	});

	it("a stopped run without the host's words keeps its row and bar as they were", () => {
		const b = trace().start().plan(["M1"]).begin("M1").edit("a.txt").intervene("stop").audit();
		const panel = panelOf(b.end("aborted").events);
		expect(row(panel, "run1")?.text).toBe("Run stopped");
		expect(panel.now.detail).toBeUndefined();
		// an older trace: the attempt is still running at the end
		expect(panel.now).toMatchObject({ kind: "stopped", stoppedWhere: "in" });
	});

	it("keeps the host's words in the expanded run-end row whatever the status, and cuts a long one in the bar", () => {
		const long = `Benchmark time limit reached after ${"a very long wait on the verifier ".repeat(3)}`;
		const b = trace().start().plan(["M1"]).begin("M1").edit("a.txt").close("M1", "error").audit();
		const panel = panelOf(b.end("error", { reason: "exception", error: "Prompt threw", detail: long }).events);
		expect(row(panel, "run1")).toMatchObject({
			text: "Run error · Prompt threw",
			detail: { kind: "text", text: `${long}\nPrompt threw` },
		});
		const html = nowBar(panel);
		// the whole text is the pill's name and tooltip; its line is cut like the error pill's
		expect(html).toContain(`aria-label="${long}"`);
		expect(text(html)).toContain(`${long.slice(0, 59)}…`);
		expect(text(html)).not.toContain(long.trim());
	});

	it("shows no end detail while the run is live", () => {
		const b = trace().start().plan(["M1"]).begin("M1").edit("a.txt");
		const panel = buildPanel(reduceTrace(b.events), {
			events: b.events,
			now: T0 + 60_000,
			replaying: false,
			control: { runId: "r1", live: true, pauseAtBoundary: false, busy: false },
		});
		expect(panel.now.detail).toBeUndefined();
	});
});

describe("a benchmark trial's verifier result", () => {
	const swebench = (reward: number | null): BenchmarkInfo => ({
		dataset: "swebench",
		job: "job1",
		trial: "trial1",
		instance: "astropy__astropy-12907",
		reward,
	});
	const finished = (prompt?: string) =>
		trace().start(prompt).plan(["M1"]).begin("M1").edit("a.txt").test(1).finish("M1").audit().end("completed").events;

	it("leads the summary's outcome as its own part, in the card and in the summary's words", () => {
		const panel = panelOf(finished(), swebench(0));
		expect(panel.summary?.verifier).toBe("not resolved");
		expect(panel.summary?.outcomeParts).toEqual([
			"Verifier: not resolved",
			"1 of 1 module finished",
			"1 verified by tests",
		]);
		expect(panel.summary?.outcome).toBe("Verifier: not resolved · 1 of 1 module finished · 1 verified by tests");
		const card = renderToStaticMarkup(createElement(RunSummary, { panel, ui: uiOf(null), summary: panel.summary! }));
		expect(card).toMatch(/<p class="sum-out"><span class="sum-op">Verifier: not resolved ·<\/span>/);
		expect(panelOf(finished(), swebench(1)).summary?.outcomeParts[0]).toBe("Verifier: resolved");
		expect(panelOf(finished(), swebench(null)).summary?.outcomeParts[0]).toBe("Verifier: no result");
	});

	it("is absent for an app run", () => {
		const summary = panelOf(finished()).summary;
		expect(summary?.verifier).toBeUndefined();
		expect(summary?.outcomeParts[0]).toBe("1 of 1 module finished");
	});

	it("names the run by its instance when the prompt's first line is long", () => {
		const issue = `${"Modeling's separability_matrix does not compute separability correctly for nested CompoundModels".repeat(2)}\nMore.`;
		expect(panelOf(finished(issue), swebench(0)).task).toBe("astropy__astropy-12907");
		expect(panelOf(finished("Fix the matrix.\nMore."), swebench(0)).task).toBe("Fix the matrix.");
		expect(panelOf(finished(issue)).task).toBe(issue.split("\n")[0]);
	});

	it("reads resolved from a reward of at least 1", () => {
		expect([1, 2, 0.99, 0, null].map((r) => verifierResult(r))).toEqual([
			"resolved",
			"resolved",
			"not resolved",
			"not resolved",
			"no result",
		]);
		// a server that left the reward out (or sent something else) gave no verifier result
		expect([undefined, Number.NaN, "1" as unknown as number].map((r) => verifierResult(r))).toEqual([
			"no result",
			"no result",
			"no result",
		]);
	});
});

/** Records what useBenchmark gives for `runId` on every render. */
function Probe({ runId, seen }: { runId: string; seen: (BenchmarkInfo | undefined)[] }) {
	seen.push(useBenchmark(runId));
	return null;
}

describe("useBenchmark (the run page's GET /api/runs/:id)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	/** Mounts a component that shows what useBenchmark gives for `runId`, with fetch answering `status`/`body`. */
	async function benchmarkFor(runId: string, status: number, body: unknown) {
		const fetch = vi.fn(
			async (_url: string) =>
				new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
		);
		vi.stubGlobal("fetch", fetch);
		const seen: (BenchmarkInfo | undefined)[] = [];
		const root = createRoot(document.createElement("div"));
		await act(async () => {
			root.render(createElement(Probe, { runId, seen }));
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
		act(() => root.unmount());
		return { fetch, last: seen.at(-1) };
	}

	it("fetches the run's summary once and passes its benchmark on", async () => {
		const info: BenchmarkInfo = { dataset: "swebench", job: "j", trial: "t", instance: "x__y-1", reward: 1 };
		const { fetch, last } = await benchmarkFor("harbor.j.t", 200, { runId: "harbor.j.t", benchmark: info });
		expect(fetch.mock.calls.map((c) => c[0])).toEqual(["/api/runs/harbor.j.t"]);
		expect(last).toEqual(info);
	});

	it("treats a 404 (a server without the route, or an unlisted run) as no benchmark", async () => {
		const { last } = await benchmarkFor("r1", 404, { error: "Not found", code: "not_found" });
		expect(last).toBeUndefined();
	});

	it("checks the answer: no instance means no benchmark, a reward that is not a number means no result", async () => {
		const odd = await benchmarkFor("harbor.j.t", 200, { runId: "harbor.j.t", benchmark: { instance: 7, reward: 1 } });
		expect(odd.last).toBeUndefined();
		const noReward = await benchmarkFor("harbor.j.t", 200, { benchmark: { instance: "x__y-1", reward: "1" } });
		expect(noReward.last).toEqual({ dataset: "swebench", job: "", trial: "", instance: "x__y-1", reward: null });
		expect((await benchmarkFor("harbor.j.t", 200, null)).last).toBeUndefined();
	});

	it("gives nothing for an app run", async () => {
		const { last } = await benchmarkFor("r1", 200, {
			runId: "r1",
			taskId: "toy",
			model: "m",
			startedAt: 0,
			live: false,
		});
		expect(last).toBeUndefined();
	});
});
