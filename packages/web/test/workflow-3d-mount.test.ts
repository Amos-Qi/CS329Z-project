// @vitest-environment happy-dom

import type { PlanGoalNode } from "@vcm/protocol";
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowTree3D } from "../src/components/WorkflowTree3D.tsx";
import type { Panel } from "../src/model/panel.ts";
import { initialUi, type Ui } from "../src/state/ui.ts";

const mocks = vi.hoisted(() => ({
	instances: [] as {
		graph: ReturnType<typeof vi.fn>;
		methods: Record<string, ReturnType<typeof vi.fn>>;
		host: HTMLElement;
	}[],
}));

vi.mock("3d-force-graph", () => ({
	default: class {
		constructor(host: HTMLElement) {
			if (!host) throw new TypeError("Missing graph host");
			// Real Kapsule instances are functions as well as objects with chainable methods.
			const graph = vi.fn((element: HTMLElement | null) => {
				if (!element) throw new TypeError("Cannot set properties of null (setting 'innerHTML')");
			});
			const methods: Record<string, ReturnType<typeof vi.fn>> = {};
			for (const name of [
				"showNavInfo",
				"nodeId",
				"nodeRelSize",
				"nodeLabel",
				"linkLabel",
				"linkOpacity",
				"linkDirectionalArrowLength",
				"linkDirectionalArrowRelPos",
				"linkCurvature",
				"onNodeClick",
				"onEngineStop",
				"width",
				"height",
				"pauseAnimation",
				"resumeAnimation",
				"warmupTicks",
				"backgroundColor",
				"nodeColor",
				"nodeVal",
				"linkColor",
				"linkWidth",
				"cooldownTicks",
				"d3ReheatSimulation",
				"zoomToFit",
				"_destructor",
			])
				methods[name] = vi.fn(() => graph);
			let data = { nodes: [] as { id: string }[], links: [] as unknown[] };
			methods.graphData = vi.fn((next?: typeof data) => {
				if (next) {
					data = next;
					return graph;
				}
				return data;
			});
			Object.assign(graph, methods);
			mocks.instances.push({ graph, methods, host });
			// biome-ignore lint/correctness/noConstructorReturn: the library constructor returns a callable Kapsule instance.
			return graph;
		}
	},
}));

const tree: PlanGoalNode = { id: "root", goal: "Build app", description: "", input: [], output: [], children: [] };
const panel = { overview: { tree, rows: [] }, edges: [] } as unknown as Panel;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	mocks.instances.length = 0;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});
const button = (text: string) =>
	[...host.querySelectorAll("button")].find((button) => button.textContent?.includes(text))!;
const render = (ui: Ui) =>
	act(async () => root.render(createElement(StrictMode, {}, createElement(WorkflowTree3D, { panel, ui }))));
const click = (text: string) =>
	act(async () => {
		button(text).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

it("stores a callable graph without invoking it as a React state updater", async () => {
	const openGoal = vi.fn();
	await render({ s: initialUi(), openGoal } as unknown as Ui);
	await click("Show 3D");
	expect(mocks.instances).toHaveLength(1);
	const instance = mocks.instances[0]!;
	expect(instance.host).toBe(host.querySelector(".workflow-3d-canvas"));
	expect(instance.graph).not.toHaveBeenCalled();
	expect(button("Fit tree").disabled).toBe(false);
	expect(host.querySelector('[role="alert"]')).toBeNull();
	instance.methods.onNodeClick!.mock.calls[0]![0]({ id: "root" });
	expect(openGoal).toHaveBeenCalledWith("root");
	await render({ s: initialUi({ sel: "root" }), openGoal } as unknown as Ui);
	expect(mocks.instances).toHaveLength(1);
	expect(instance.graph).not.toHaveBeenCalled();
});

it("disposes the graph on close and mounts a fresh instance on reopen", async () => {
	await render({ s: initialUi(), openGoal: vi.fn() } as unknown as Ui);
	await click("Show 3D");
	const first = mocks.instances[0]!;
	await click("Hide 3D");
	expect(first.methods._destructor).toHaveBeenCalledTimes(1);
	expect(host.querySelector(".workflow-3d-canvas")).toBeNull();
	await click("Show 3D");
	expect(mocks.instances).toHaveLength(2);
	expect(mocks.instances[1]!.graph).not.toHaveBeenCalled();
	expect(button("Fit tree").disabled).toBe(false);
});

it("supports opening and closing through the split pane's controlled props", async () => {
	const onExpandedChange = vi.fn();
	await act(async () => {
		root.render(
			createElement(WorkflowTree3D, {
				panel,
				ui: { s: initialUi(), openGoal: vi.fn() } as unknown as Ui,
				expanded: true,
				onExpandedChange,
			}),
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(mocks.instances).toHaveLength(1);
	expect(button("Fit tree").disabled).toBe(false);
	await click("Hide 3D");
	expect(onExpandedChange).toHaveBeenCalledWith(false);
});
