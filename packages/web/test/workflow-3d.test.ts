import type { PlanGoalNode } from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildWorkflowGraph3D, WorkflowTree3D } from "../src/components/WorkflowTree3D.tsx";
import type { OverviewRow, Panel } from "../src/model/panel.ts";
import { initialUi, type Ui } from "../src/state/ui.ts";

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
const rows: OverviewRow[] = ["M1.1.1", "M2"].map((id) => ({
	id,
	title: id,
	goal: id,
	status: id === "M1.1.1" ? "working" : "pending",
	deps: [],
	checks: [],
	canChange: false,
	label: id,
	desc: id,
}));

describe("3D workflow projection", () => {
	it("includes the root and all nested goals, with rolled-up status and stable depth layers", () => {
		const graph = buildWorkflowGraph3D(tree, rows, []);
		expect(graph.nodes.map(({ id }) => id)).toEqual(["root", "M1", "M1.1", "leaf-a", "leaf-b"]);
		expect(graph.nodes[0]).toMatchObject({ status: "working", depth: 0 });
		expect(graph.nodes[3]).toMatchObject({ selectionId: "M1.1.1", depth: 3, fy: -240 });
		expect(graph.links).toHaveLength(4);
		expect(graph.links[2]).toMatchObject({ source: "M1.1", target: "leaf-a", kind: "tree" });
	});
	it("uses ended-run roll-ups consistently with the overview and goal card", () => {
		const finishedRows = rows.map((row) => ({
			...row,
			status: row.id === "M1.1.1" ? ("verified" as const) : ("pending" as const),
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
	it("renders an optional closed view without importing browser-only WebGL code", () => {
		const panel = { overview: { tree, rows }, edges: [] } as unknown as Panel;
		const ui = { s: initialUi() } as Ui;
		const html = renderToStaticMarkup(createElement(WorkflowTree3D, { panel, ui }));
		expect(html).toContain("Show 3D workflow tree");
		expect(html).toContain('aria-expanded="false"');
		expect(html).not.toContain("workflow-3d-canvas");
		expect(renderToStaticMarkup(createElement(WorkflowTree3D, { panel: { ...panel, overview: undefined }, ui }))).toBe(
			"",
		);
	});
});
