// @vitest-environment happy-dom
import { act, createElement, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowSplitView } from "../src/components/WorkflowSplitView.tsx";
import type { Panel } from "../src/model/panel.ts";
import { initialUi, type Ui } from "../src/state/ui.ts";

const lifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
const actions = { openGoal: vi.fn(), selectMod: vi.fn() };
vi.mock("../src/components/SummaryMap.tsx", () => ({
	SummaryMap: ({ onOpen, onOpenGoal }: { onOpen(id: string): void; onOpenGoal(id: string): void }) =>
		createElement(
			"section",
			{ className: "test-module-map" },
			createElement("button", { type: "button", onClick: () => onOpen("M1") }, "Open module"),
			createElement("button", { type: "button", onClick: () => onOpenGoal("root") }, "Open goal"),
		),
}));
// the renderer's contract: ({ panel, ui }), mounted only while the pane is open, with its tools inside
vi.mock("../src/components/WorkflowTree3D.tsx", () => ({
	WorkflowTree3D: function FakeWorkflowTree3D() {
		useEffect(() => {
			lifecycle.mounts++;
			return () => {
				lifecycle.unmounts++;
			};
		}, []);
		return createElement(
			"section",
			{ className: "workflow-3d", "aria-labelledby": "w3dH" },
			createElement("h2", { id: "w3dH", className: "workflow-3d-h" }, "3D workflow tree"),
			createElement(
				"div",
				{ className: "workflow-3d-tools" },
				createElement("button", { type: "button", className: "btn" }, "Fit tree"),
			),
			createElement("div", { className: "workflow-3d-canvas" }),
		);
	},
}));
const withPlan = {
	overview: { tree: { id: "root", goal: "Build app", children: [] }, rows: [] },
	edges: [],
} as unknown as Panel;
const beforePlan = { overview: undefined, edges: [] } as unknown as Panel;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	lifecycle.mounts = 0;
	lifecycle.unmounts = 0;
	vi.clearAllMocks();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.restoreAllMocks();
});
const toggle = () => host.querySelector<HTMLButtonElement>('[data-k="w3d-toggle"]');
const pane = () => host.querySelector<HTMLElement>("#workflow-secondary");
const clickToggle = () =>
	act(async () => {
		toggle()!.click();
	});

const renderSplit = (panel: Panel = withPlan, study = false) =>
	act(async () =>
		root.render(
			createElement(
				StrictMode,
				{},
				createElement(
					WorkflowSplitView,
					{
						panel,
						ui: { s: initialUi(), ...actions } as unknown as Ui,
						header: createElement("div", { id: "test-metro" }, "Workflow diagram"),
						study,
					},
					createElement("div", { id: "test-details" }, "Selected node details"),
				),
			),
		),
	);

it("has one persistent disclosure toggle that stays in place and keeps focus", async () => {
	await renderSplit();
	const button = toggle()!;
	expect(button.textContent).toBe("Workflow visuals");
	expect(button.getAttribute("aria-expanded")).toBe("false");
	expect(button.getAttribute("aria-controls")).toBe("workflow-secondary");
	expect(pane()!.hidden).toBe(true);
	expect(lifecycle.mounts).toBe(0);
	button.focus();
	await clickToggle();
	expect(toggle()).toBe(button);
	expect(button.getAttribute("aria-expanded")).toBe("true");
	expect(document.activeElement).toBe(button);
	expect(pane()!.hidden).toBe(false);
	// one landmark: the tree's own section, named by its heading (the box around it is no landmark)
	expect(pane()!.tagName).toBe("DIV");
	expect(pane()!.hasAttribute("aria-label")).toBe(false);
	expect(host.querySelector(".workflow-secondary .workflow-3d-canvas")).not.toBeNull();
	expect(host.querySelector(".workflow-split")!.classList.contains("is-split")).toBe(true);
	// no second control for the same disclosure
	expect([...host.querySelectorAll("button")].filter((b) => /Workflow visuals/.test(b.textContent ?? ""))).toEqual([
		button,
	]);
	await clickToggle();
	expect(toggle()).toBe(button);
	expect(button.getAttribute("aria-expanded")).toBe("false");
	expect(document.activeElement).toBe(button);
	expect(pane()!.hidden).toBe(true);
	expect(lifecycle.mounts - lifecycle.unmounts).toBe(0);
	expect(host.querySelector('[role="separator"]')).toBeNull();
	expect(host.querySelector("#test-details")).not.toBeNull();
});

it("switches between the 3D tree and module map without closing or resizing the split", async () => {
	await renderSplit({ ...withPlan, summary: { modules: [{ id: "M1" }, { id: "M2" }] } } as unknown as Panel);
	await clickToggle();
	const width = host.querySelector('[role="separator"]')!.getAttribute("aria-valuenow");
	await act(async () => host.querySelector<HTMLButtonElement>("#workflow-tab-map")!.click());
	expect(host.querySelector(".workflow-3d")).toBeNull();
	expect(lifecycle.mounts - lifecycle.unmounts).toBe(0);
	expect(host.querySelector(".test-module-map")).not.toBeNull();
	expect(host.querySelector('[role="separator"]')!.getAttribute("aria-valuenow")).toBe(width);
	const buttons = host.querySelectorAll<HTMLButtonElement>(".test-module-map button");
	await act(async () => {
		buttons[0]!.click();
		buttons[1]!.click();
	});
	expect(actions.selectMod).toHaveBeenCalledWith("M1");
	expect(actions.openGoal).toHaveBeenCalledWith("root");
	await act(async () =>
		host
			.querySelector<HTMLButtonElement>("#workflow-tab-map")!
			.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
	);
	expect(host.querySelector(".workflow-3d")).not.toBeNull();
	expect(document.activeElement?.id).toBe("workflow-tab-tree");
});

it("explains when the module map is not available yet", async () => {
	await renderSplit();
	await clickToggle();
	await act(async () => host.querySelector<HTMLButtonElement>("#workflow-tab-map")!.click());
	expect(pane()!.textContent).toContain("The module map will appear when the run finishes.");
});

it("puts the pane right after the toggle and before the column's content", async () => {
	await renderSplit();
	await clickToggle();
	const follows = (a: Node, b: Node) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
	const metro = host.querySelector("#test-metro")!;
	const divider = host.querySelector('[role="separator"]')!;
	const details = host.querySelector("#test-details")!;
	expect(follows(metro, toggle()!)).toBe(true);
	expect(follows(toggle()!, pane()!)).toBe(true);
	expect(follows(pane()!, divider)).toBe(true);
	expect(follows(divider, details)).toBe(true);
	expect(host.querySelector(".workflow-primary #test-details")).not.toBeNull();
	// nothing focusable between the toggle and the pane: Tab goes straight in
	const focusable = [...host.querySelectorAll<HTMLElement>("button, [tabindex]")];
	expect(focusable.indexOf(host.querySelector("#workflow-tab-tree")!)).toBe(focusable.indexOf(toggle()!) + 1);
});

it("closes on Escape inside the pane and returns focus to the toggle", async () => {
	await renderSplit();
	await clickToggle();
	const fit = host.querySelector<HTMLButtonElement>(".workflow-3d-tools .btn")!;
	fit.focus();
	const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
	const reachedDocument = vi.fn();
	document.addEventListener("keydown", reachedDocument);
	await act(async () => {
		fit.dispatchEvent(esc);
	});
	document.removeEventListener("keydown", reachedDocument);
	expect(esc.defaultPrevented).toBe(true);
	// the panel's own Escape levels do not also run
	expect(reachedDocument).not.toHaveBeenCalled();
	expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
	expect(pane()!.hidden).toBe(true);
	expect(document.activeElement).toBe(toggle());
	expect(lifecycle.mounts - lifecycle.unmounts).toBe(0);
});

it("moves focus left inside the pane to the toggle when the toggle closes it", async () => {
	await renderSplit();
	await clickToggle();
	host.querySelector<HTMLButtonElement>(".workflow-3d-tools .btn")!.focus();
	// a click that does not move focus (Safari does not focus a clicked button)
	await clickToggle();
	expect(pane()!.hidden).toBe(true);
	expect(document.activeElement).toBe(toggle());
});

it("is not offered in study mode", async () => {
	await renderSplit(withPlan, true);
	expect(toggle()).toBeNull();
	expect(pane()).toBeNull();
	expect(host.querySelector('[role="separator"]')).toBeNull();
	expect(host.querySelector("#test-metro")).not.toBeNull();
	expect(host.querySelector(".workflow-primary #test-details")).not.toBeNull();
	expect(lifecycle.mounts).toBe(0);
});

it("closes when the plan disappears (scrubbed back) and does not reopen by itself", async () => {
	await renderSplit(beforePlan);
	expect(toggle()).toBeNull();
	await renderSplit();
	await clickToggle();
	expect(lifecycle.mounts - lifecycle.unmounts).toBe(1);
	await renderSplit(beforePlan);
	expect(toggle()).toBeNull();
	expect(pane()).toBeNull();
	expect(lifecycle.mounts - lifecycle.unmounts).toBe(0);
	const mounts = lifecycle.mounts;
	await renderSplit();
	expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
	expect(pane()!.hidden).toBe(true);
	expect(lifecycle.mounts).toBe(mounts);
});

it("remembers the pane's width when closed and reopened", async () => {
	await renderSplit();
	await clickToggle();
	const divider = host.querySelector('[role="separator"]')!;
	expect(divider.getAttribute("aria-valuenow")).toBe("55");
	await act(async () => {
		divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
	});
	expect(divider.getAttribute("aria-valuenow")).toBe("57");
	await act(async () => {
		divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", shiftKey: true, bubbles: true }));
	});
	expect(divider.getAttribute("aria-valuenow")).toBe("47");
	await clickToggle();
	expect(host.querySelector('[role="separator"]')).toBeNull();
	await clickToggle();
	expect(host.querySelector('[role="separator"]')!.getAttribute("aria-valuenow")).toBe("47");
});

it("resizes by dragging, constrains both panes, and stops resizing on pointer release", async () => {
	await renderSplit();
	const split = host.querySelector(".workflow-split")!;
	vi.spyOn(split, "getBoundingClientRect").mockReturnValue({ left: 100, width: 1000 } as DOMRect);
	await act(async () => {
		window.dispatchEvent(new Event("resize"));
	});
	await clickToggle();
	const divider = host.querySelector('[role="separator"]')!;
	const pointer = (name: string, x: number) =>
		act(async () => {
			divider.dispatchEvent(new PointerEvent(name, { bubbles: true, button: 0, pointerId: 1, clientX: x }));
		});
	await pointer("pointerdown", 650);
	expect(split.classList.contains("is-resizing")).toBe(true);
	await pointer("pointermove", 700);
	expect(divider.getAttribute("aria-valuenow")).toBe("60");
	await pointer("pointermove", -1000);
	expect(divider.getAttribute("aria-valuenow")).toBe(divider.getAttribute("aria-valuemin"));
	await pointer("pointermove", 5000);
	expect(divider.getAttribute("aria-valuenow")).toBe(divider.getAttribute("aria-valuemax"));
	await pointer("pointerup", 5000);
	expect(split.classList.contains("is-resizing")).toBe(false);
	const end = divider.getAttribute("aria-valuenow");
	await pointer("pointermove", 700);
	expect(divider.getAttribute("aria-valuenow")).toBe(end);
	expect(lifecycle.mounts - lifecycle.unmounts).toBe(1);
});

it("supports keyboard limits and double-click reset on the divider", async () => {
	await renderSplit();
	await clickToggle();
	const divider = host.querySelector('[role="separator"]')!;
	for (const [key, bound] of [
		["Home", "aria-valuemin"],
		["End", "aria-valuemax"],
	]) {
		await act(async () => {
			divider.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
		});
		expect(divider.getAttribute("aria-valuenow")).toBe(divider.getAttribute(bound!));
	}
	await act(async () => {
		divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
	});
	expect(divider.getAttribute("aria-valuenow")).toBe("55");
});
