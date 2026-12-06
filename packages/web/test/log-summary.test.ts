// @vitest-environment happy-dom
/**
 * The Log view's end summary in a live DOM (useUi + LogView, as App mounts them): a row with nothing to
 * expand is no button (no focus stop, no data-k, nothing to toggle) but keeps the row's cells and its
 * actions; a row with a detail is a button with aria-expanded that opens and closes it.
 */
import { type ModuleVersion, reduceTrace, type TraceEvent, type TraceEventBody } from "@vcm/protocol";
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogView } from "../src/components/LogView.tsx";
import { NO_CONTROLS } from "../src/controls.ts";
import { buildPanel, type Panel } from "../src/model/panel.ts";
import { useUi } from "../src/state/ui.ts";
import { installTooltips } from "../src/ui/tooltip.ts";

const T0 = 1_000_000;

/**
 * A finished two-module run: M1 verified by a test (its row expands into its done-when result), M2
 * with no done-when criteria and no test (claimed by the agent and flagged; its row has nothing to
 * expand), a note to the agent (its row expands into your note), and a file each.
 */
function finishedRun(): TraceEvent[] {
	const events: TraceEvent[] = [];
	const push = (body: TraceEventBody) => {
		events.push({ ...body, seq: events.length, t: T0 + 1000 * events.length } as TraceEvent);
	};
	const version = (moduleId: string, validation: string[]): ModuleVersion => ({
		moduleId,
		version: 1,
		author: "agent",
		createdAt: T0,
		title: `Module ${moduleId}`,
		label: `L${moduleId}`,
		purpose: `Purpose of ${moduleId}`,
		instructions: `Do ${moduleId}`,
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation,
	});
	let actions = 0;
	const action = (attemptId: string, tool: string, args: Record<string, unknown>, end: Record<string, unknown>) => {
		const actionId = `a${++actions}`;
		push({ type: "action_started", action: { actionId, attemptId, tool, args, startedAt: T0, isTest: !!end.test } });
		push({ type: "action_ended", actionId, isError: false, ...end });
	};
	const attempt = (
		moduleId: string,
		file: string,
		validation: { criterion: string; met: boolean }[],
		test: boolean,
	) => {
		const attemptId = `${moduleId}.1`;
		push({
			type: "attempt_started",
			attempt: {
				attemptId,
				moduleId,
				moduleVersion: 1,
				n: 1,
				status: "running",
				startedAt: T0,
				startEntryId: `e-${moduleId}`,
				startCheckpoint: `c-${moduleId}`,
			},
		});
		action(
			attemptId,
			"edit",
			{ path: file },
			{ fileChanges: [{ path: file, kind: "edit", patch: "@@ -1 +1,2 @@\n-old\n+new\n+more" }] },
		);
		if (test)
			action(
				attemptId,
				"bash",
				{ command: "python -m pytest -q" },
				{ resultPreview: "1 passed in 0.01s\n", test: { command: "pytest", passed: 1, failed: 0, ok: true } },
			);
		push({ type: "attempt_ended", attemptId, status: "completed", summary: `${moduleId} done`, validation });
	};
	push({
		type: "run_started",
		run: { runId: "r1", taskId: "toy", model: "m", workspace: "/ws" },
		prompt: "Add discount codes to the cart.",
	});
	push({
		type: "plan_version",
		plan: { version: 1, moduleOrder: ["M1", "M2"], author: "agent", createdAt: T0 },
		modules: [version("M1", ["M1 works"]), version("M2", [])],
	});
	attempt("M1", "a.py", [{ criterion: "M1 works", met: true }], true);
	push({ type: "intervention", intervention: { interventionId: "i1", kind: "note", at: T0, note: "Check the guide" } });
	attempt("M2", "b.py", [], false);
	push({
		type: "audit",
		report: { missingActions: [], unattributedChanges: [], assignedActions: 3, unassignedActions: 0 },
	});
	push({ type: "run_ended", status: "completed" });
	return events;
}

function panelOf(events: TraceEvent[]): Panel {
	return buildPanel(reduceTrace(events), {
		events,
		now: (events.at(-1)?.t ?? T0) + 500,
		replaying: false,
	});
}

/** The Log view as App mounts it: one UI store for the run, its document keydown handler, the view. */
function LogHarness({ panel }: { panel: Panel }) {
	const ui = useUi(panel, NO_CONTROLS, { view: "log" });
	const { keydown } = ui;
	useEffect(() => {
		document.addEventListener("keydown", keydown);
		return () => document.removeEventListener("keydown", keydown);
	}, [keydown]);
	return createElement("main", { id: "main" }, createElement(LogView, { panel, ui }));
}

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(createElement(LogHarness, { panel: panelOf(finishedRun()) })));
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
/** The end summary's row elements (`.lrh > .lrb`), in order. */
const summaryRows = () => [...host.querySelectorAll<HTMLElement>(".lsum .lrh > .lrb")];
const rowOf = (text: string) => {
	const row = summaryRows().find((r) => r.textContent?.includes(text));
	if (!row) throw new Error(`no summary row with "${text}"`);
	return row;
};
const click = (el: Element | null) =>
	act(async () => {
		(el as HTMLElement).click();
	});

describe("the Log view's end summary rows", () => {
	it("a row with nothing to expand is no button: the same cells, no data-k, no focus stop", () => {
		const rows = summaryRows();
		// the outcome, M1, M2, the note, the flag, then the two files
		expect(rows.map((r) => (r.tagName === "BUTTON" ? r.dataset.k : "static"))).toEqual([
			"static",
			"lr-sum:m:M1",
			"static",
			"lr-sum:i:i1",
			"static",
			"static",
			"static",
		]);
		for (const row of rows.filter((r) => r.tagName !== "BUTTON")) {
			expect(row.tagName).toBe("DIV");
			expect(row.className).toBe("lrb lrs");
			for (const attr of ["data-k", "tabindex", "role", "aria-expanded", "aria-label"])
				expect(row.hasAttribute(attr)).toBe(false);
			// the log row's cells, in the grid's order
			expect([...row.children].map((c) => c.getAttribute("class"))).toEqual([
				"tm",
				"tag",
				expect.stringMatching(/^(g|i ic( fl)?)$/),
				"sm2",
				"bdg",
			]);
		}
		// no end-summary row can be asked to take focus or toggle except the buttons
		const keyed = [...host.querySelectorAll<HTMLElement>('.lsum [data-k^="lr-"]')];
		expect(keyed.every((el) => el.tagName === "BUTTON" && el.hasAttribute("aria-expanded"))).toBe(true);
		expect(host.querySelectorAll(".lsum button.lrb").length).toBe(2);
	});

	it("a static row reads its own cells, then what its badges draw; a flagged one says so with its flag mark", () => {
		const m2 = rowOf("Module M2");
		const flags = "M2 claimed done without a passing test";
		// a screen reader finds the text where it is drawn: no cell is hidden but the decorative icon
		for (const row of summaryRows().filter((r) => r.tagName === "DIV")) {
			expect(row.querySelectorAll('[aria-hidden="true"]:not(svg)').length).toBe(
				row.querySelectorAll('.bdg [aria-hidden="true"]:not(svg)').length,
			);
			for (const cell of [".tm", ".tag", ".sm2"])
				expect(row.querySelector(cell)?.hasAttribute("aria-hidden")).toBe(false);
		}
		expect([".tm", ".tag", ".sm2"].map((c) => m2.querySelector(c)?.textContent)).toEqual([
			"0:12",
			"M2",
			"Module M2 · claimed by the agent",
		]);
		// the flag mark says it is flagged, so the line has no hidden ", flagged" to repeat it
		expect(m2.querySelector(".sm2 .sr-only")).toBeNull();
		// a file row: its line, then in hidden text what its diff bar draws (the bar is hidden, no image)
		const file = rowOf("b.py");
		expect(file.querySelector(".sm2")?.textContent).toBe("b.py, +2 −1 lines, changed by M2");
		expect(file.querySelector(".sm2 .sr-only")?.textContent).toBe(", +2 −1 lines, changed by M2");
		expect(file.querySelector(".db")?.getAttribute("aria-hidden")).toBe("true");
		expect(file.querySelector(".db")?.hasAttribute("role")).toBe(false);
		// hover: the row's tooltip; keyboard: the flag mark is a focusable image with the same tooltip
		expect(m2.dataset.tip).toBe(flags);
		const mark = m2.querySelector<HTMLElement>(".lflag");
		expect(mark?.getAttribute("role")).toBe("img");
		expect(mark?.tabIndex).toBe(0);
		expect(mark?.getAttribute("aria-label")).toBe(`Flagged: ${flags}`);
		expect(mark?.dataset.tip).toBe(flags);
		expect(mark?.hasAttribute("aria-hidden")).toBe(false);
		// the outcome row reads its cells: nothing hidden but the decorative glyph
		const out = summaryRows()[0];
		expect(out?.querySelector(".sr-only")).toBeNull();
		expect(out?.querySelectorAll(':scope > [aria-hidden="true"]').length).toBe(1);
		// in a row button the flag mark stays decoration
		expect(host.querySelector(".lsum button.lrb .lflag[tabindex]")).toBeNull();
	});

	it("a flagged static row's tooltip stays put when the pointer crosses its flag mark", () => {
		const uninstall = installTooltips();
		try {
			const m2 = rowOf("Module M2");
			const mark = m2.querySelector<HTMLElement>(".lflag");
			const rowBox = vi.spyOn(m2, "getBoundingClientRect");
			const markBox = vi.spyOn(mark as HTMLElement, "getBoundingClientRect");
			const move = (el: Element | null | undefined) =>
				el?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true }));
			move(m2.querySelector(".sm2"));
			const tip = document.getElementById("tip");
			expect(tip?.hidden).toBe(false);
			expect(tip?.textContent).toBe("M2 claimed done without a passing test");
			expect(rowBox).toHaveBeenCalledTimes(1);
			// onto the mark (the same tip) and back: the tip is never placed again
			move(mark?.querySelector("svg") ?? mark);
			move(m2.querySelector(".tag"));
			expect(markBox).not.toHaveBeenCalled();
			expect(rowBox).toHaveBeenCalledTimes(1);
			expect(tip?.hidden).toBe(false);
		} finally {
			uninstall();
		}
	});

	it("a row with a detail is a button with aria-expanded that toggles it; Esc closes it, focus stays on the row", async () => {
		const m1 = () => $<HTMLButtonElement>('[data-k="lr-sum:m:M1"]');
		expect(m1()?.getAttribute("aria-expanded")).toBe("false");
		expect(m1()?.closest("li")?.querySelector(".lrd")).toBeNull();

		await click(m1());
		expect(m1()?.getAttribute("aria-expanded")).toBe("true");
		const li = m1()?.closest("li");
		expect(li?.classList.contains("open")).toBe(true);
		expect(li?.classList.contains("cur")).toBe(true);
		expect(li?.querySelector(".lrd")?.textContent).toContain("M1 works");
		expect(document.activeElement).toBe(m1());

		await click(m1());
		expect(m1()?.getAttribute("aria-expanded")).toBe("false");
		expect(m1()?.closest("li")?.querySelector(".lrd")).toBeNull();

		// the note's row, opened, then Esc from inside the summary
		const note = () => $<HTMLButtonElement>('[data-k="lr-sum:i:i1"]');
		await click(note());
		expect(note()?.getAttribute("aria-expanded")).toBe("true");
		expect(note()?.closest("li")?.querySelector(".lrd")?.textContent).toContain("Check the guide");
		await act(async () => {
			note()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(note()?.getAttribute("aria-expanded")).toBe("false");
		expect(document.activeElement).toBe(note());
		// the static rows never became current or open
		expect(host.querySelectorAll(".lsum li.lr.cur, .lsum li.lr.open").length).toBe(1);
		expect(host.querySelector(".lsum li.lr.cur .lrb")).toBe(note());
	});

	it("the actions of rows that are no buttons still work: Show <module> events, Show flagged events", async () => {
		const file = rowOf("b.py").closest("li");
		const show = file?.querySelector<HTMLButtonElement>(".lra button");
		expect(show?.textContent).toBe("Show M2 events");
		expect(show?.dataset.k).toBe("la-sum:f:b.py");
		await click(show ?? null);
		const chip = $('[data-k="lfm-M2"]');
		expect(chip?.getAttribute("aria-checked")).toBe("true");
		expect(document.activeElement).toBe(chip);
		// the log is down to M2's rows (and the plan), the summary stays
		const tags = [...host.querySelectorAll("#logList > li .tag")].map((t) => t.textContent);
		expect(tags.length).toBeGreaterThan(0);
		expect(tags.every((t) => t === "M2" || t === "plan")).toBe(true);
		expect($(".lsum")).not.toBeNull();

		const flag = rowOf("M2 claimed done without a passing test").closest("li");
		expect(flag?.querySelector(".lrb")?.tagName).toBe("DIV");
		const go = flag?.querySelector<HTMLButtonElement>(".lra button");
		expect(go?.textContent).toBe("Show flagged events");
		await click(go ?? null);
		const flagged = $('[data-k="lff"]');
		expect(flagged?.getAttribute("aria-pressed")).toBe("true");
		expect(document.activeElement).toBe(flagged);
	});
});
