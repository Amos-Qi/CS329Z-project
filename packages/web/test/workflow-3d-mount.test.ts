// @vitest-environment happy-dom

import type { PlanGoalNode } from "@vcm/protocol";
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";
import { WorkflowTree3D } from "../src/components/WorkflowTree3D.tsx";
import type { OverviewRow, Panel } from "../src/model/panel.ts";
import { initialUi, type Ui } from "../src/state/ui.ts";
import { announce } from "../src/ui/announce.tsx";

interface Fake {
	/** The callable Kapsule itself: it must never be invoked (React would call it as a state updater). */
	call: Mock;
	methods: Record<string, Mock>;
	host: HTMLElement;
	options: unknown;
	renderer: { domElement: HTMLCanvasElement; forceContextLoss: Mock; dispose: Mock };
	controls: {
		touches: { ONE: number; TWO: number };
		minDistance: number;
		maxDistance: number;
		addEventListener: Mock;
		removeEventListener: Mock;
	};
	scene: object;
}

const mocks = vi.hoisted(() => ({ instances: [] as Fake[], throwOnCreate: false, failImport: false }));

vi.mock("3d-force-graph", () => {
	/** Stands in for 3d-force-graph: a callable instance whose every config method chains. */
	class FakeGraph {
		constructor(host: HTMLElement, options: unknown) {
			if (mocks.throwOnCreate) throw new Error("Error creating WebGL context.");
			const call = vi.fn();
			const methods: Record<string, Mock> = {};
			const canvas = document.createElement("canvas");
			host.append(canvas);
			const renderer = { domElement: canvas, forceContextLoss: vi.fn(), dispose: vi.fn() };
			const controls = {
				touches: { ONE: 0, TWO: 2 },
				minDistance: 0,
				maxDistance: Number.POSITIVE_INFINITY,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			};
			const scene = {};
			// three-render-objects leaves its scene on window
			Object.assign(window, { scene });
			let data = { nodes: [] as unknown[], links: [] as unknown[] };
			const graph: unknown = new Proxy(call, {
				get(target, name) {
					if (typeof name !== "string" || name === "then") return undefined;
					if (!(name in methods) && name in target) return Reflect.get(target, name);
					methods[name] ??= vi.fn(() => graph);
					return methods[name];
				},
			});
			methods.renderer = vi.fn(() => renderer);
			methods.camera = vi.fn(() => ({ fov: 50 }));
			methods.controls = vi.fn(() => controls);
			methods.scene = vi.fn(() => scene);
			methods.graphData = vi.fn((next?: typeof data) => {
				if (!next) return data;
				data = next;
				return graph;
			});
			mocks.instances.push({ call, methods, host, options, renderer, controls, scene });
			// biome-ignore lint/correctness/noConstructorReturn: the library constructor returns a callable Kapsule instance.
			return graph as FakeGraph;
		}
	}
	return {
		get default() {
			if (mocks.failImport) throw new Error("Failed to fetch dynamically imported module");
			return FakeGraph;
		},
	};
});

vi.mock("three", () => {
	class Disposable {
		dispose = vi.fn();
	}
	class Material extends Disposable {
		color = { set: vi.fn() };
		map: { dispose(): void } | null = null;
		needsUpdate = false;
	}
	return {
		SRGBColorSpace: "srgb",
		TOUCH: { ROTATE: 0, PAN: 1, DOLLY_PAN: 2, DOLLY_ROTATE: 3 },
		AmbientLight: class {},
		CanvasTexture: class extends Disposable {
			colorSpace = "";
		},
		MeshBasicMaterial: Material,
		LineDashedMaterial: Material,
		SpriteMaterial: Material,
		BufferGeometry: class extends Disposable {
			setFromPoints = vi.fn(() => this);
		},
		Line: class {
			geometry: unknown;
			constructor(geometry: unknown) {
				this.geometry = geometry;
			}
			computeLineDistances() {
				return this;
			}
		},
		Sprite: class {
			center = { set: vi.fn() };
			scale = { set: vi.fn() };
			renderOrder = 0;
			material: Material;
			constructor(material: Material) {
				this.material = material;
			}
		},
	};
});

vi.mock("../src/ui/announce.tsx", async (original) => ({
	...(await original<typeof import("../src/ui/announce.tsx")>()),
	announce: vi.fn(),
}));

const goal = (id: string, children: PlanGoalNode[] = [], moduleId?: string): PlanGoalNode => ({
	id,
	goal: `Goal ${id}`,
	description: `Description ${id}`,
	input: [],
	output: [],
	children,
	moduleId,
});
const row = (id: string, status: OverviewRow["status"]): OverviewRow => ({
	id,
	title: id,
	goal: id,
	status,
	deps: [],
	checks: [],
	canChange: false,
	label: id,
	desc: id,
});
const tree = goal("root", [goal("g1", [], "M1"), goal("g2", [], "M2")]);
const panel = {
	overview: { tree, rows: [row("M1", "verified"), row("M2", "working")] },
	edges: [["M1", "M2"]],
} as unknown as Panel;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	mocks.instances.length = 0;
	mocks.throwOnCreate = false;
	mocks.failImport = false;
	vi.mocked(announce).mockClear();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const ui = (sel: string | null = null, openGoal = vi.fn()) => ({ s: initialUi({ sel }), openGoal }) as unknown as Ui;
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
/** Renders and waits for the lazy imports (or their failure) to settle. */
const render = async (next: Ui) => {
	await act(async () => root.render(createElement(StrictMode, {}, createElement(WorkflowTree3D, { panel, ui: next }))));
	for (let i = 0; i < 50 && !host.querySelector(".workflow-3d-canvas canvas, .w3d-msg:not(:empty)"); i++)
		await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
	await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
const message = () => host.querySelector(".w3d-msg")?.textContent ?? "";
const canvasLabel = () => host.querySelector(".workflow-3d-canvas")?.getAttribute("aria-label") ?? "";
const lastData = (fake: Fake) =>
	fake.methods.graphData!.mock.calls.filter((call) => call.length).at(-1)![0] as {
		nodes: { id: string }[];
		links: { kind: string; source: { id: string }; target: { id: string } }[];
	};

it("mounts one callable graph in the canvas without invoking it, and opens a goal on click", async () => {
	const openGoal = vi.fn();
	await render(ui(null, openGoal));
	expect(mocks.instances).toHaveLength(1);
	const fake = mocks.instances[0]!;
	expect(fake.host).toBe(host.querySelector(".workflow-3d-canvas"));
	expect(fake.call).not.toHaveBeenCalled();
	expect(button("Fit tree").disabled).toBe(false);
	expect(host.querySelector('[role="alert"]')).toBeNull();
	expect(message()).toBe("");
	expect(lastData(fake).nodes.map((n) => n.id)).toEqual(["root", "g1", "g2"]);
	// tree links reach the library as node objects (there is no link force to resolve the ids)
	expect(lastData(fake).links.map((l) => [l.source.id, l.target.id])).toEqual([
		["root", "g1"],
		["root", "g2"],
	]);
	fake.methods.onNodeClick!.mock.calls[0]![0]({ id: "g2" });
	// selecting keeps focus where it is (a focus move would scroll a phone's page away from the tree)
	expect(openGoal).toHaveBeenCalledWith("g2", { focus: false });
	await render(ui("M2", openGoal));
	expect(mocks.instances).toHaveLength(1);
	expect(fake.call).not.toHaveBeenCalled();
});

it("frees the graph and its GPU context on unmount", async () => {
	await render(ui());
	const fake = mocks.instances[0]!;
	expect((window as { scene?: unknown }).scene).toBe(fake.scene);
	await act(async () => root.unmount());
	expect(fake.methods._destructor).toHaveBeenCalledTimes(1);
	expect(fake.renderer.forceContextLoss).toHaveBeenCalledTimes(1);
	expect(fake.host.childElementCount).toBe(0);
	expect((window as { scene?: unknown }).scene).toBeUndefined();
	const added = fake.controls.addEventListener.mock.calls.map((call) => call[0]);
	const removed = fake.controls.removeEventListener.mock.calls.map((call) => call[0]);
	expect(removed.sort()).toEqual(added.sort());
	root = createRoot(host);
});

it("fits the camera from the laid-out tree, without animation under reduced motion", async () => {
	vi.stubGlobal(
		"matchMedia",
		vi.fn((query: string) => ({
			matches: query.includes("prefers-reduced-motion"),
			media: query,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		})),
	);
	await render(ui());
	const fake = mocks.instances[0]!;
	const { cameraPosition, graphData, cooldownTime } = fake.methods;
	expect(cameraPosition).toHaveBeenCalled();
	const [position, lookAt, duration] = cameraPosition!.mock.calls[0]!;
	expect(duration).toBe(0);
	expect(Number.isFinite(position.z)).toBe(true);
	expect(position.z).not.toBe(1000);
	expect(position.z).toBeGreaterThan(lookAt.z);
	// the camera moves only once the positions are in the library
	const set = graphData!.mock.calls.findIndex((call) => call.length);
	expect(graphData!.mock.invocationCallOrder[set]!).toBeLessThan(cameraPosition!.mock.invocationCallOrder[0]!);
	expect(cooldownTime!.mock.calls.at(-1)![0]).toBe(0);
	await act(async () => button("Fit tree").click());
	expect(cameraPosition!.mock.calls.at(-1)![2]).toBe(0);
});

it("animates Fit tree when motion is on", async () => {
	await render(ui());
	const { cameraPosition } = mocks.instances[0]!.methods;
	await act(async () => button("Fit tree").click());
	expect(cameraPosition!.mock.calls.at(-1)![2]).toBe(450);
});

it("shows the WebGL message and no controls when the renderer cannot start", async () => {
	mocks.throwOnCreate = true;
	await render(ui());
	expect(message()).toMatch(
		/^This browser cannot draw the 3D view \(WebGL is off or not supported\)\. The plan overview/,
	);
	expect(host.querySelector(".workflow-3d-tools")).toBeNull();
	expect(host.querySelector(".workflow-3d-canvas")).toBeNull();
	expect(host.querySelector(".w3d-legend")).toBeNull();
	expect([...host.querySelector(".workflow-3d")!.children].map((el) => el.className)).toEqual([
		"workflow-3d-h",
		"w3d-msg",
	]);
	expect(announce).toHaveBeenCalledWith(message());
});

it("shows the load message when the 3D code cannot be fetched", async () => {
	mocks.failImport = true;
	await render(ui());
	expect(message()).toMatch(/^The 3D view could not load\. Close it and open it again to retry; the plan overview/);
	expect(mocks.instances).toHaveLength(0);
	expect(host.querySelector(".workflow-3d-tools")).toBeNull();
	expect(announce).toHaveBeenCalledWith(message());
});

it("stops cleanly and says so when the browser drops the WebGL context", async () => {
	const focus = vi.fn();
	await render({ ...ui(), focus } as unknown as Ui);
	const fake = mocks.instances[0]!;
	button("Fit tree").focus();
	await act(async () => fake.renderer.domElement.dispatchEvent(new Event("webglcontextlost")));
	expect(message()).toMatch(/^The 3D view stopped because the browser reset its graphics\./);
	// the tools stay, disabled; the canvas, key and caption go
	expect(
		[...host.querySelectorAll(".workflow-3d-tools :is(button, input)")].map((el) => (el as HTMLButtonElement).disabled),
	).toEqual([true, true, true]);
	expect(host.querySelector(".workflow-3d-canvas")).toBeNull();
	expect(host.querySelector(".w3d-legend")).toBeNull();
	expect(host.querySelector(".workflow-3d")!.getAttribute("data-state")).toBe("failed");
	// focus was on a control that is now disabled: it goes to the pane's toggle
	expect(focus).toHaveBeenCalledWith("w3d-toggle");
	expect(fake.methods._destructor).toHaveBeenCalledTimes(1);
	// the context is already gone: nothing to force
	expect(fake.renderer.forceContextLoss).not.toHaveBeenCalled();
	expect(announce).toHaveBeenCalledWith(message());
});

it("keeps Freeze layout's label and reports its state with aria-pressed", async () => {
	await render(ui());
	const freeze = button("Freeze layout");
	expect(freeze.getAttribute("aria-pressed")).toBe("false");
	await act(async () => freeze.click());
	expect(button("Freeze layout")).toBe(freeze);
	expect(freeze.textContent).toBe("Freeze layout");
	expect(freeze.getAttribute("aria-pressed")).toBe("true");
});

it("adds dependency links on request, and keys and describes them", async () => {
	await render(ui());
	const fake = mocks.instances[0]!;
	expect(host.querySelector(".w3d-legend")?.textContent).not.toContain("Needed first");
	const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
	expect(box.closest("label")?.textContent).toBe("Show dependencies");
	await act(async () => box.click());
	expect(
		lastData(fake)
			.links.filter((l) => l.kind === "dependency")
			.map((l) => [l.source.id, l.target.id]),
	).toEqual([["g1", "g2"]]);
	expect(host.querySelector(".w3d-legend")?.textContent).toContain("Needed first");
	expect(canvasLabel()).toContain("1 dependency link shown");
	expect(mocks.instances).toHaveLength(1);
});

it("leaves one-finger touch to page scrolling and hides the hover tooltip after a touch", async () => {
	await render(ui());
	const fake = mocks.instances[0]!;
	expect(fake.controls.touches.ONE).not.toBe(0);
	expect(fake.controls.touches.TWO).toBe(3);
	expect(fake.renderer.domElement.style.touchAction).toBe("pan-y");
	const canvas = host.querySelector<HTMLElement>(".workflow-3d-canvas")!;
	canvas.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
	expect(canvas.dataset.pointer).toBe("touch");
	canvas.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", bubbles: true }));
	expect(canvas.dataset.pointer).toBe("mouse");
});

it("describes the canvas for screen readers and follows the selection in the label and the caption", async () => {
	await render(ui());
	expect(host.querySelector(".workflow-3d-canvas")?.getAttribute("role")).toBe("img");
	expect(canvasLabel()).toBe(
		"3D workflow tree of 3 goals on 2 levels. 2 working; 1 done, tests pass. No goal selected.",
	);
	expect(host.querySelector(".w3d-caption")?.textContent).toBe("Select a goal to see it here.");
	await render(ui("M2"));
	expect(canvasLabel()).toContain("Selected: M2, Goal g2, working.");
	expect(host.querySelector(".w3d-caption")?.textContent).toBe("M2 Goal g2 · Working · Description g2");
	// the caption names a status in the key's words
	expect(host.querySelector(".w3d-legend")?.textContent).toContain("Working");
	expect(host.querySelector(".w3d-legend")?.textContent).toContain("Selected");
	// hovering another node shows it in the caption until the pointer leaves
	const fake = mocks.instances[0]!;
	await act(async () => fake.methods.onNodeHover!.mock.calls[0]![0]({ id: "g1" }));
	expect(host.querySelector(".w3d-caption")?.textContent).toContain("M1 Goal g1 · Done, tests pass");
	await act(async () => fake.methods.onNodeHover!.mock.calls[0]![0](null));
	expect(host.querySelector(".w3d-caption")?.textContent).toContain("M2 Goal g2");
});

/** What the library binds to a datum, and what the renderer's loop reads from it. */
interface Bound {
	id: string;
	x: number;
	y: number;
	z: number;
	__threeObj?: { position: { x: number; y: number; z: number } };
}
/** Plays the library's next tick: the engine stops, then every node and link is placed. */
const tick = (fake: Fake) => {
	fake.methods.onEngineStop!.mock.calls.at(-1)![0]();
	const data = lastData(fake);
	for (const node of data.nodes as unknown as Bound[])
		node.__threeObj = { position: { x: node.x, y: node.y, z: node.z } };
	const place = fake.methods.linkPositionUpdate!.mock.calls.at(-1)![0];
	const line = { geometry: { setFromPoints: vi.fn() }, computeLineDistances: vi.fn() };
	for (const link of data.links) place(line, { start: { x: 0, y: 0, z: 0 }, end: { x: 0, y: 0, z: 0 } }, link);
};
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

it("keeps drawing until the library has placed a change, then sleeps until something moves", async () => {
	await render(ui());
	const fake = mocks.instances[0]!;
	const paused = () => fake.methods.pauseAnimation?.mock.calls.length ?? 0;
	const resumed = () => fake.methods.resumeAnimation?.mock.calls.length ?? 0;
	// the library has not ticked yet (a busy page): the loop stays awake past its usual wait
	await wait(1300);
	expect(paused()).toBe(0);
	tick(fake);
	await wait(400);
	expect(paused()).toBe(1);
	// dependencies: new link objects, not yet placed, keep it awake again
	await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
	expect(resumed()).toBe(1);
	await wait(700);
	expect(paused()).toBe(1);
	tick(fake);
	await wait(300);
	expect(paused()).toBe(2);
	// the pointer wakes it
	host.querySelector(".workflow-3d-canvas")!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
	expect(resumed()).toBe(2);
});

it("sleeps off screen and draws what changed when it is back", async () => {
	let seen: (entries: { isIntersecting: boolean }[]) => void = () => {};
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: typeof seen) {
				seen = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	await render(ui());
	const fake = mocks.instances[0]!;
	const paused = () => fake.methods.pauseAnimation?.mock.calls.length ?? 0;
	const resumed = () => fake.methods.resumeAnimation?.mock.calls.length ?? 0;
	act(() => seen([{ isIntersecting: false }]));
	expect(paused()).toBe(1);
	// a change off screen does not start the loop
	host.querySelector(".workflow-3d-canvas")!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
	expect(resumed()).toBe(0);
	act(() => seen([{ isIntersecting: true }]));
	expect(resumed()).toBe(1);
});

it("hides the hover tooltip on the first Escape over the canvas, and lets the next one through", async () => {
	await render(ui());
	const fake = mocks.instances[0]!;
	const canvas = host.querySelector<HTMLElement>(".workflow-3d-canvas")!;
	const tip = document.createElement("div");
	tip.className = "float-tooltip-kap";
	tip.textContent = "M1 Goal g1";
	tip.style.display = "inline";
	canvas.append(tip);
	const panel = vi.fn();
	document.addEventListener("keydown", panel);
	canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
	const pressEscape = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	pressEscape();
	expect(canvas.dataset.tip).toBe("off");
	expect(panel).not.toHaveBeenCalled();
	pressEscape();
	expect(panel).toHaveBeenCalledTimes(1);
	// pointing at another node brings the tooltip back
	act(() => fake.methods.onNodeHover!.mock.calls[0]![0]({ id: "g2" }));
	expect(canvas.dataset.tip).toBeUndefined();
	document.removeEventListener("keydown", panel);
});
