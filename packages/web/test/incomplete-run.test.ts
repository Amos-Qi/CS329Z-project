/**
 * An incomplete run is not a failed module (web-live-gaps T4, PR17-4 UI half, missed-5): when the agent ends
 * its turn with planned modules unfinished, the server ends the run as an error. The open module reads
 * unverified and flagged never finished; the Now bar says where the run ended and `Plan not finished · next
 * Mk` (never cut, the full error in the tooltip); the Log's run-end row and the screen-reader message say the
 * same. Both trace shapes: the #17-era error text alone, and run_ended.reason/nextModule with the attempt
 * closed as abandoned (cause "unfinished").
 */
import {
	INCOMPLETE_PLAN_ERROR,
	incompletePlanError,
	type ModuleVersion,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NowBar } from "../src/components/NowBar.tsx";
import { buildPanel, INCOMPLETE_RUN, type Panel } from "../src/model/panel.ts";
import { bindActions, UiStore } from "../src/state/ui.ts";

const T0 = 1_000_000;

/** The audit's sim-incomplete shape: plan M1, M2 (or more), some modules started, then the run end. */
function trace(order: string[]) {
	const events: TraceEvent[] = [];
	let actions = 0;
	const push = (body: TraceEventBody) => {
		events.push({ ...body, seq: events.length, t: T0 + 1000 * events.length } as TraceEvent);
	};
	const version = (moduleId: string): ModuleVersion => ({
		moduleId,
		version: 1,
		author: "agent",
		createdAt: T0,
		// a long title: the bar must keep the module id however long the rest is
		title: `Module ${moduleId} with a title long enough to fill most of the bar on a laptop screen`,
		purpose: `Purpose of ${moduleId}`,
		instructions: `Do ${moduleId}`,
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation: [`${moduleId} works`],
	});
	push({ type: "run_started", run: { runId: "r1", taskId: "toy", model: "m", workspace: "/ws" }, prompt: "Do it." });
	push({
		type: "plan_version",
		plan: { version: 1, moduleOrder: order, author: "agent", createdAt: T0 },
		modules: order.map(version),
	});
	const b = {
		events,
		begin(moduleId: string) {
			push({
				type: "attempt_started",
				attempt: {
					attemptId: `${moduleId}.1`,
					moduleId,
					moduleVersion: 1,
					n: 1,
					status: "running",
					startedAt: T0,
					startEntryId: `e-${moduleId}`,
					startCheckpoint: `c-${moduleId}`,
				},
			});
			const actionId = `a${++actions}`;
			push({
				type: "action_started",
				action: { actionId, attemptId: `${moduleId}.1`, tool: "edit", args: { path: "a.py" }, startedAt: T0 },
			});
			push({ type: "action_ended", actionId, isError: false, fileChanges: [{ path: "a.py", kind: "edit" }] });
			return b;
		},
		finish(moduleId: string, status: "completed" | "failed" = "completed") {
			push({
				type: "attempt_ended",
				attemptId: `${moduleId}.1`,
				status,
				validation: [{ criterion: `${moduleId} works`, met: status === "completed" }],
			});
			return b;
		},
		/** A new server closes the attempt the agent left open. */
		closeUnfinished(moduleId: string) {
			push({ type: "attempt_ended", attemptId: `${moduleId}.1`, status: "abandoned", cause: "unfinished" });
			return b;
		},
		end(error: string, fields: { reason?: "incomplete_plan" | "model_error"; nextModule?: string } = {}) {
			push({
				type: "audit",
				report: { missingActions: [], unattributedChanges: [], assignedActions: 1, unassignedActions: 0 },
			});
			push({ type: "run_ended", status: "error", error, ...fields });
			return b;
		},
	};
	return b;
}

function panelOf(events: TraceEvent[]): Panel {
	return buildPanel(reduceTrace(events), { events, now: (events.at(-1)?.t ?? T0) + 500, replaying: false });
}

/** The Now bar as markup, and its text with the tags dropped. */
function bar(panel: Panel) {
	const store = new UiStore();
	const html = renderToStaticMarkup(
		createElement(NowBar, { panel, ui: { ...bindActions(store), s: { ...store.state, sel: null } } }),
	);
	return { html, text: html.replace(/<[^>]+>/g, "") };
}

const runEnd = (panel: Panel) => panel.events.find((e) => e.id === "run1");

describe("an incomplete run (the agent ended its turn with the plan unfinished)", () => {
	it("#17-era trace (error text only): M1 unverified and flagged, summary, Now and Log name the next module", () => {
		const b = trace(["M1", "M2"]).begin("M1").end(incompletePlanError("M1"));
		const panel = panelOf(b.events);
		expect(panel.byId.M1!.status).toBe("unverified");
		expect(panel.flags.map((f) => f.text)).toEqual(["M1 was never finished (no finish_module)"]);
		expect(panel.summary?.outcome).toBe("0 of 2 modules finished · 1 never finished · 1 not started");
		expect(panel.now).toMatchObject({ kind: "error", stoppedWhere: "in", incomplete: { next: "M1" } });
		expect(panel.now.module?.id).toBe("M1");
		// the run-end row says the same as the bar; the full error stays in its detail
		expect(runEnd(panel)).toMatchObject({
			text: `${INCOMPLETE_RUN} · next M1`,
			glyph: "failed",
			detail: { kind: "text", glyph: "failed", text: incompletePlanError("M1") },
		});
		// the summary card keeps its failed header glyph (the run did end as an error)
		expect(panel.summary?.status).toBe("error");
	});

	it("new trace (reason, nextModule, the attempt closed as unfinished): the same panel", () => {
		const legacy = panelOf(trace(["M1", "M2"]).begin("M1").end(incompletePlanError("M1")).events);
		const b = trace(["M1", "M2"]).begin("M1").closeUnfinished("M1");
		const panel = panelOf(b.end(incompletePlanError("M1"), { reason: "incomplete_plan", nextModule: "M1" }).events);
		expect(panel.byId.M1!.status).toBe("unverified");
		expect(panel.flags.filter((f) => f.rule === "unverified").map((f) => f.text)).toEqual([
			"M1 was never finished (no finish_module)",
		]);
		expect(panel.summary?.outcome).toBe(legacy.summary?.outcome);
		expect(panel.now).toMatchObject({ kind: "error", stoppedWhere: "in", incomplete: { next: "M1" } });
		expect(panel.now.module?.id).toBe("M1");
		expect(runEnd(panel)?.text).toBe(`${INCOMPLETE_RUN} · next M1`);
	});

	it("the reason alone is enough: a server that wrote other words still reads as incomplete", () => {
		const b = trace(["M1", "M2"]).begin("M1").closeUnfinished("M1");
		const panel = panelOf(
			b.end("Planned modules are unfinished.", { reason: "incomplete_plan", nextModule: "M1" }).events,
		);
		expect(panel.now.incomplete).toEqual({ next: "M1" });
		expect(runEnd(panel)?.text).toBe(`${INCOMPLETE_RUN} · next M1`);
	});

	it("no module open: Ended before the next one, which the pill names", () => {
		const b = trace(["M1", "M2.3"]).begin("M1").finish("M1");
		const panel = panelOf(b.end(incompletePlanError("M2.3"), { reason: "incomplete_plan", nextModule: "M2.3" }).events);
		expect(panel.byId["M2.3"]!.status).toBe("pending");
		expect(panel.now).toMatchObject({ kind: "error", stoppedWhere: "before", incomplete: { next: "M2.3" } });
		expect(panel.now.module?.id).toBe("M2.3");
		const { html, text } = bar(panel);
		expect(text).toContain("Ended before M2.3 · Module M2.3");
		expect(text).toContain("Plan not finished · next M2.3");
		// the module id in mono, and the whole error in the tooltip (never cut)
		expect(html).toMatch(/Plan not finished(<!-- -->)? · next (<!-- -->)?<span class="mono">M2\.3<\/span>/);
		expect(html).toContain(`data-tip="Error: ${incompletePlanError("M2.3")}"`);
		expect(html).toContain('aria-label="Plan not finished, next unfinished module M2.3"');
		expect(text).not.toContain("…");
		expect(text).not.toContain("Error before");
		expect(runEnd(panel)?.text).toBe(`${INCOMPLETE_RUN} · next M2.3`);
	});

	it("a module the agent skipped: the bar ends before the module the pill names, not after the last one done", () => {
		const b = trace(["M1", "M2", "M3", "M4"]).begin("M1").finish("M1").begin("M3").finish("M3");
		const panel = panelOf(b.end(incompletePlanError("M2"), { reason: "incomplete_plan", nextModule: "M2" }).events);
		expect(panel.now).toMatchObject({ kind: "error", stoppedWhere: "before", incomplete: { next: "M2" } });
		expect(panel.now.module?.id).toBe("M2");
		const { text } = bar(panel);
		expect(text).toContain("Ended before M2 · Module M2");
		expect(text).toContain("Plan not finished · next M2");
	});

	it("a module the agent finished as failed, then went on: the bar ends in the module the pill names", () => {
		const b = trace(["M1", "M2", "M3"]).begin("M1").finish("M1").begin("M2").finish("M2", "failed");
		const panel = panelOf(b.end(incompletePlanError("M2"), { reason: "incomplete_plan", nextModule: "M2" }).events);
		expect(panel.byId.M2!.status).toBe("failed");
		expect(panel.now).toMatchObject({ kind: "error", stoppedWhere: "in", incomplete: { next: "M2" } });
		expect(panel.now.module?.id).toBe("M2");
		const { text } = bar(panel);
		expect(text).toContain("Ended in M2 · Module M2");
		expect(text).toContain("Plan not finished · next M2");
		expect(text).not.toContain("M3");
		expect(runEnd(panel)?.text).toBe(`${INCOMPLETE_RUN} · next M2`);
	});

	it("the bar says where it ended in the module, not a cut-off error", () => {
		const panel = panelOf(trace(["M1", "M2"]).begin("M1").end(incompletePlanError("M1")).events);
		const { text } = bar(panel);
		expect(text).toContain("Ended in M1 · Module M1");
		expect(text).toContain("Plan not finished · next M1");
		expect(text).not.toContain("The agent stopped before");
		expect(text).not.toContain("Error in");
	});

	it("an older error that names no module: no next module, the same words", () => {
		const b = trace(["M1", "M2"]).begin("M1").end(INCOMPLETE_PLAN_ERROR);
		const panel = panelOf(b.events);
		expect(panel.now.incomplete).toEqual({ next: undefined });
		expect(runEnd(panel)?.text).toBe(INCOMPLETE_RUN);
		const { text } = bar(panel);
		expect(text).toContain("Plan not finished");
		expect(text).not.toContain("· next");
	});

	it("a model error is not incomplete: M1 stopped (not failed, X2), the error pill as before", () => {
		const error = `Model call failed: ${"upstream provider returned an error ".repeat(3)}`;
		const panel = panelOf(trace(["M1", "M2"]).begin("M1").end(error, { reason: "model_error" }).events);
		expect(panel.byId.M1!.status).toBe("stopped");
		expect(panel.flags.filter((f) => f.rule === "unverified")).toEqual([]);
		expect(panel.now.kind).toBe("error");
		expect(panel.now.incomplete).toBeUndefined();
		expect(runEnd(panel)?.text).toMatch(/^Run error · Model call failed: upstream/);
		const { text } = bar(panel);
		expect(text).toContain("Error in M1 · Module M1");
		// the error pill keeps its first words (the tooltip has all of it)
		expect(text).toContain("Model call failed: upstream provider returned an error upst…");
		expect(text).not.toContain("Plan not finished");
	});
});
