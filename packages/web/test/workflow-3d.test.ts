import type { PlanGoalNode } from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	buildWorkflowGraph3D,
	clampText,
	contrast,
	describeTree,
	escapeHtml,
	failureText,
	fitCamera,
	idsFitBeside,
	nodeTitle,
	STATUS_ORDER,
	STATUS_TOKEN,
	spriteBox,
	tooltipHtml,
	type WorkflowNode3D,
	WorkflowTree3D,
} from "../src/components/WorkflowTree3D.tsx";
import type { OverviewRow, Panel, StationStatus } from "../src/model/panel.ts";
import { initialUi, type Ui } from "../src/state/ui.ts";
import { Glyph } from "../src/ui/primitives.tsx";

const node = (id: string, children: PlanGoalNode[] = [], moduleId?: string): PlanGoalNode => ({
	id,
	goal: `Goal ${id}`,
	description: `Description ${id}`,
	input: [],
	output: [],
	children,
	moduleId,
});
const tree = node("root", [node("M1", [node("M1.1", [node("leaf-a", [], "M1.1.1")])]), node("leaf-b", [], "M2")]);
const row = (id: string, status: StationStatus): OverviewRow => ({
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
const rows: OverviewRow[] = [row("M1.1.1", "working"), row("M2", "pending")];

/** A wider plan: two branches of three and two leaves. */
const wide = node("root", [
	node("A", [node("a1", [], "M1"), node("a2", [], "M2"), node("a3", [], "M3")]),
	node("B", [node("b1", [], "M4"), node("b2", [], "M5")]),
]);

describe("3D workflow projection", () => {
	it("includes the root and all nested goals, with rolled-up status, module labels and depth layers", () => {
		const graph = buildWorkflowGraph3D(tree, rows, []);
		expect(graph.nodes.map(({ id }) => id)).toEqual(["root", "M1", "M1.1", "leaf-a", "leaf-b"]);
		expect(graph.nodes.map(({ label }) => label)).toEqual(["root", "M1", "M1.1", "M1.1.1", "M2"]);
		expect(graph.nodes[0]).toMatchObject({ status: "working", depth: 0, ty: 0, tz: 0 });
		expect(graph.nodes[3]).toMatchObject({ selectionId: "M1.1.1", depth: 3, ty: -240, tz: 72, fy: -240, fz: 72 });
		expect(graph.links).toHaveLength(4);
		expect(graph.links[2]).toMatchObject({ source: "M1.1", target: "leaf-a", kind: "tree" });
	});

	it("lays the tree out tidily: one column per leaf, parents centred over their children, centred on x = 0", () => {
		const graph = buildWorkflowGraph3D(wide, [], []);
		const at = new Map(graph.nodes.map((n) => [n.id, n]));
		const tx = (id: string) => at.get(id)!.tx;
		// leaves in depth-first order, 64 apart, no two goals of a level share a place
		expect(["a1", "a2", "a3", "b1", "b2"].map(tx)).toEqual([-128, -64, 0, 64, 128]);
		for (const depth of [0, 1, 2]) {
			const xs = graph.nodes.filter((n) => n.depth === depth).map((n) => n.tx);
			expect(new Set(xs).size).toBe(xs.length);
			const sorted = [...xs].sort((p, q) => p - q);
			for (let i = 1; i < sorted.length; i++) expect(sorted[i]! - sorted[i - 1]!).toBeGreaterThanOrEqual(64);
		}
		expect(tx("A")).toBe((tx("a1") + tx("a3")) / 2);
		expect(tx("B")).toBe((tx("b1") + tx("b2")) / 2);
		expect(tx("root")).toBe((tx("A") + tx("B")) / 2);
		const xs = graph.nodes.map((n) => n.tx);
		expect(Math.min(...xs) + Math.max(...xs)).toBe(0);
		// every level is 80 lower and 24 nearer the camera, and starts settled at its place
		for (const n of graph.nodes) {
			expect(n).toMatchObject({ ty: 0 - n.depth * 80, tz: n.depth * 24, x: n.tx, y: n.ty, z: n.tz, fx: n.tx });
		}
	});

	it("uses ended-run roll-ups consistently with the overview and goal card", () => {
		const finishedRows = rows.map((r) => ({
			...r,
			status: r.id === "M1.1.1" ? ("verified" as const) : ("pending" as const),
		}));
		expect(buildWorkflowGraph3D(tree, finishedRows, []).nodes[0]?.status).toBe("working");
		expect(buildWorkflowGraph3D(tree, finishedRows, [], false, true).nodes[0]?.status).toBe("stopped");
	});

	it("maps execution dependencies to goal IDs and ignores duplicate, unknown and self links", () => {
		const edges: [string, string][] = [
			["M1.1.1", "M2"],
			["M1.1.1", "M2"],
			["M2", "M2"],
			["gone", "M2"],
		];
		expect(buildWorkflowGraph3D(tree, rows, edges).links).toHaveLength(4);
		const graph = buildWorkflowGraph3D(tree, rows, edges, true);
		expect(graph.links.filter((link) => link.kind === "dependency")).toEqual([
			{ id: "dependency:leaf-a:leaf-b", source: "leaf-a", target: "leaf-b", kind: "dependency" },
		]);
	});

	it("keeps renderer mutations isolated from the stored plan and subsequent projections", () => {
		const before = JSON.stringify(tree);
		const graph = buildWorkflowGraph3D(tree, rows, []);
		graph.nodes[0]!.goal = "renderer mutation";
		graph.nodes[0]!.x = 10000;
		graph.links[0]!.source = graph.nodes[0]!;
		expect(JSON.stringify(tree)).toBe(before);
		expect(buildWorkflowGraph3D(tree, rows, []).nodes[0]!.goal).toBe("Goal root");
	});
});

describe("3D node text", () => {
	const at = (patch: Partial<WorkflowNode3D>): WorkflowNode3D => ({
		...buildWorkflowGraph3D(tree, rows, []).nodes[3]!,
		...patch,
	});

	it("escapes model-written text in the tooltip", () => {
		expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
		const html = tooltipHtml(
			at({ label: "<img src=x onerror=alert(1)>", goal: 'Say "hi" & <b>bye</b>', description: "<script>x</script>" }),
		);
		expect(html).not.toMatch(/<img|<script|<b>bye/);
		expect(html).toContain("<b>&lt;img src=x onerror=alert(1)&gt;</b>");
		expect(html).toContain("Say &quot;hi&quot; &amp; &lt;b&gt;bye&lt;/b&gt;");
		expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
	});

	it("shows the id, title, status and a clamped description", () => {
		const long = `${"word ".repeat(80)}end`;
		const html = tooltipHtml(at({ status: "unverified", description: long }));
		expect(html).toContain("<b>M1.1.1</b> Goal leaf-a");
		// in the key's words, so the tooltip, the caption and the key name a status alike
		expect(html).toContain('<div class="w3d-tip-s">Done, no passing test</div>');
		const description = html.match(/<div class="w3d-tip-d">(.*?)<\/div>/)?.[1] ?? "";
		expect(description.length).toBeLessThanOrEqual(160);
		expect(description.endsWith("…")).toBe(true);
		expect(tooltipHtml(at({ description: "  " }))).not.toContain("w3d-tip-d");
	});

	it("collapses whitespace and cuts long text with an ellipsis", () => {
		expect(clampText("  a \n\n b\tc  ", 20)).toBe("a b c");
		expect(clampText("abcdefghij", 6)).toBe("abcde…");
		expect(clampText("abcdef", 6)).toBe("abcdef");
	});

	it("titles the root by the first line of a flat run's request", () => {
		const request = "\n  Build a snake game  \nwith a score board\nand levels";
		expect(nodeTitle({ depth: 0, goal: request })).toBe("Build a snake game");
		expect(nodeTitle({ depth: 2, goal: "two\nlines" })).toBe("two lines");
		expect(nodeTitle({ depth: 1, goal: "x".repeat(300) })).toHaveLength(120);
	});
});

describe("3D status styling", () => {
	it("draws every status in the token its <Glyph> uses, and lists each status once", () => {
		for (const [status, token] of Object.entries(STATUS_TOKEN)) {
			const svg = renderToStaticMarkup(createElement(Glyph, { status: status as StationStatus }));
			expect(svg, status).toContain(`var(${token})`);
		}
		expect([...STATUS_ORDER].sort()).toEqual(Object.keys(STATUS_TOKEN).sort());
	});

	it("measures WCAG contrast", () => {
		expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
		expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 5);
		expect(contrast("#777777", "#777777")).toBe(1);
		expect(contrast("#767676", "#ffffff")).toBeGreaterThan(4.5);
	});
});

describe("3D canvas description", () => {
	it("counts goals, levels and statuses and names the selection", () => {
		const graph = buildWorkflowGraph3D(tree, rows, []);
		expect(describeTree(graph)).toBe(
			"3D workflow tree of 5 goals on 4 levels. 4 working; 1 not started. No goal selected.",
		);
		const withDeps = buildWorkflowGraph3D(tree, rows, [["M1.1.1", "M2"]], true);
		expect(describeTree(withDeps, withDeps.nodes[4])).toBe(
			"3D workflow tree of 5 goals on 4 levels. 4 working; 1 not started. 1 dependency link shown. Selected: M2, Goal leaf-b, not started.",
		);
		expect(describeTree({ nodes: [], links: [] })).toBe("3D workflow tree, empty.");
	});
});

describe("3D camera fit", () => {
	const project = (
		p: { x: number; y: number; z: number },
		view: ReturnType<typeof fitCamera>,
		h: number,
		fov: number,
	) => {
		const focal = h / 2 / Math.tan((fov * Math.PI) / 360);
		const depth = view.position.z - p.z;
		return { x: ((p.x - view.position.x) * focal) / depth, y: ((p.y - view.position.y) * focal) / depth };
	};

	it("frames every point inside the padded canvas, looking down -z, with one side tight", () => {
		const graph = buildWorkflowGraph3D(wide, [], []);
		const points = graph.nodes.map((n) => ({ x: n.tx, y: n.ty, z: n.tz }));
		const pad = { top: 25, right: 60, bottom: 25, left: 25 };
		for (const [w, h] of [
			[800, 400],
			[320, 600],
		] as const) {
			const view = fitCamera(points, w, h, 50, pad);
			expect(view.lookAt.x).toBe(view.position.x);
			expect(view.lookAt.y).toBe(view.position.y);
			expect(view.distance).toBeCloseTo(view.position.z - view.lookAt.z, 9);
			const across = w / 2 - Math.max(pad.left, pad.right);
			const down = h / 2 - Math.max(pad.top, pad.bottom);
			let tight = 0;
			for (const p of points) {
				const s = project(p, view, h, 50);
				expect(Math.abs(s.x)).toBeLessThanOrEqual(across + 1e-6);
				expect(Math.abs(s.y)).toBeLessThanOrEqual(down + 1e-6);
				tight = Math.max(tight, Math.abs(s.x) / across, Math.abs(s.y) / down);
			}
			expect(tight).toBeCloseTo(1, 6);
		}
	});

	it("stands back a fixed distance from a single goal", () => {
		const view = fitCamera([{ x: 5, y: -3, z: 10 }], 600, 400, 50);
		expect(view.position).toEqual({ x: 5, y: -3, z: 310 });
		expect(view.distance).toBe(300);
	});
});

describe("3D node labels", () => {
	it("puts the id to the right of the glyph, or centred under it", () => {
		const beside = spriteBox(20, false, false);
		expect(beside).toMatchObject({ height: 38, cx: 19, cy: 19, plateWidth: 30 });
		expect(beside.plateX).toBeGreaterThan(beside.cx + 10);
		expect(beside.width).toBeGreaterThanOrEqual(beside.plateX + beside.plateWidth);
		// a selected node's bigger glyph and ring push its id further out
		expect(spriteBox(20, true, false).plateX).toBeGreaterThan(beside.plateX);
		const under = spriteBox(20, false, true);
		expect(under.cx).toBe(under.width / 2);
		expect(under.plateX + under.plateWidth / 2).toBe(under.cx);
		expect(under.plateY).toBeGreaterThan(under.cy + 10);
		expect(under.height).toBeGreaterThanOrEqual(under.plateY + 18);
	});

	it("keeps ids beside the nodes only while they fit before the next node in the row", () => {
		const leaves = [
			{ depth: 1, tx: 0, tz: 24, label: "M1" },
			{ depth: 1, tx: 64, tz: 24, label: "M2" },
			// another row: never compared with the leaves
			{ depth: 0, tx: 30, tz: 0, label: "root" },
		];
		const width = () => 20;
		// 64 world units apart seen from 25 units with a focal length of 1 = 64 px
		expect(idsFitBeside(leaves, 25, 1, width)).toBe(false);
		expect(idsFitBeside(leaves, 25, 2, width)).toBe(true);
		expect(idsFitBeside([leaves[0]!], 25, 1, width)).toBe(true);
	});
});

describe("3D fallback", () => {
	it("explains each failure and points to the plan overview", () => {
		expect(failureText("import", " on the left")).toBe(
			"The 3D view could not load. Close it and open it again to retry; the plan overview on the left lists every goal.",
		);
		expect(failureText("webgl", " below")).toBe(
			"This browser cannot draw the 3D view (WebGL is off or not supported). The plan overview below lists every goal.",
		);
		expect(failureText("lost")).toBe(
			"The 3D view stopped because the browser reset its graphics. Close it and open it again to restart it; the plan overview lists every goal.",
		);
	});

	it("renders its heading and a loading message before the WebGL code arrives, and nothing without a plan", () => {
		const panel = { overview: { tree, rows }, edges: [] } as unknown as Panel;
		const ui = { s: initialUi() } as Ui;
		const html = renderToStaticMarkup(createElement(WorkflowTree3D, { panel, ui }));
		expect(html).toContain('<section class="workflow-3d" aria-labelledby="w3dH">');
		expect(html).toContain('<h2 id="w3dH" class="workflow-3d-h">3D workflow tree</h2>');
		expect(html).toContain("Loading the 3D view…");
		expect(html).not.toContain("workflow-3d-canvas");
		expect(html).not.toContain("workflow-3d-tools");
		expect(renderToStaticMarkup(createElement(WorkflowTree3D, { panel: { ...panel, overview: undefined }, ui }))).toBe(
			"",
		);
	});
});
