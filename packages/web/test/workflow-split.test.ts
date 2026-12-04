// @vitest-environment happy-dom
import { act, createElement, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowSplitView } from "../src/components/WorkflowSplitView.tsx";
import type { Panel } from "../src/model/panel.ts";
import { initialUi, type Ui } from "../src/state/ui.ts";

const lifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
vi.mock("../src/components/WorkflowTree3D.tsx", () => ({
	WorkflowTree3D: function FakeWorkflowTree3D({
		expanded,
		onExpandedChange,
	}: {
		expanded?: boolean;
		onExpandedChange?: (value: boolean) => void;
	}) {
		useEffect(() => {
			lifecycle.mounts++;
			return () => {
				lifecycle.unmounts++;
			};
		}, []);
		return expanded
			? createElement(
					"section",
					{},
					createElement(
						"button",
						{ type: "button", onClick: () => onExpandedChange?.(false) },
						"Hide 3D workflow tree",
					),
					createElement("div", { className: "workflow-3d-canvas" }),
				)
			: null;
	},
}));
const panel = {
	overview: { tree: { id: "root", goal: "Build app", children: [] }, rows: [] },
	edges: [],
} as unknown as Panel;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	lifecycle.mounts = 0;
	lifecycle.unmounts = 0;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.restoreAllMocks();
});
const button = (text: string) =>
	[...host.querySelectorAll("button")].find((button) => button.textContent?.includes(text))!;
const click = (text: string) =>
	act(async () => {
		button(text).click();
	});

const renderSplit = () =>
	act(async () =>
		root.render(
			createElement(
				StrictMode,
				{},
				createElement(
					WorkflowSplitView,
					{
						panel,
						ui: { s: initialUi(), openGoal: vi.fn() } as unknown as Ui,
						header: createElement("div", { id: "test-metro" }, "Workflow diagram"),
					},
					createElement("div", { id: "test-details" }, "Selected node details"),
				),
			),
		),
	);

it("opens the graph in a right-hand pane and remembers its width when closed and reopened", async () => {
	await renderSplit();
	expect(host.querySelector(".workflow-secondary")).toBeNull();
	await click("Show 3D");
	expect(host.querySelector(".workflow-primary #test-details")).not.toBeNull();
	expect(host.querySelector(".workflow-secondary .workflow-3d-canvas")).not.toBeNull();
	const divider = host.querySelector('[role="separator"]')!;
	expect(divider.getAttribute("aria-valuenow")).toBe("55");
	await act(async () => {
		divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
	});
	expect(divider.getAttribute("aria-valuenow")).toBe("57");
	const unmounts = lifecycle.unmounts;
	await click("Hide 3D");
	expect(lifecycle.unmounts).toBe(unmounts + 1);
	expect(host.querySelector('[role="separator"]')).toBeNull();
	expect(host.querySelector("#test-details")).not.toBeNull();
	await click("Show 3D");
	expect(host.querySelector('[role="separator"]')!.getAttribute("aria-valuenow")).toBe("57");
});

it("resizes by dragging, constrains both panes, and stops resizing on pointer release", async () => {
	await renderSplit();
	const split = host.querySelector(".workflow-split")!;
	vi.spyOn(split, "getBoundingClientRect").mockReturnValue({ left: 100, width: 1000 } as DOMRect);
	await act(async () => {
		window.dispatchEvent(new Event("resize"));
	});
	await click("Show 3D");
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
	await click("Show 3D");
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
