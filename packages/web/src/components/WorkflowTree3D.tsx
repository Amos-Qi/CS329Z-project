/** Optional WebGL view of the full plan tree. The renderer is loaded only when the view is opened. */
import type { PlanGoalNode } from "@vcm/protocol";
import type { ConfigOptions, ForceGraph3DInstance, LinkObject, NodeObject } from "3d-force-graph";
import { useEffect, useRef, useState } from "react";
import { goalRow } from "../model/goal-navigation.ts";
import { type OverviewRow, STATUS_LABEL, type StationStatus } from "../model/panel.ts";
import { useSkinEpoch } from "../skins/index.ts";
import type { PanelProps } from "../state/ui.ts";
import { reducedMotion, useMotionOff } from "../ui/motion.ts";

export interface WorkflowNode3D extends NodeObject {
	id: string;
	goal: string;
	description: string;
	selectionId: string;
	depth: number;
	status: StationStatus;
}
export interface WorkflowLink3D extends LinkObject<WorkflowNode3D> {
	id: string;
	kind: "tree" | "dependency";
}
export interface WorkflowGraph3D {
	nodes: WorkflowNode3D[];
	links: WorkflowLink3D[];
}
type Graph = ForceGraph3DInstance<WorkflowNode3D, WorkflowLink3D>;

/** Fresh renderer-owned objects: three-forcegraph mutates nodes and link endpoints during simulation. */
export function buildWorkflowGraph3D(
	root: PlanGoalNode,
	rows: OverviewRow[],
	edges: readonly (readonly [string, string])[],
	dependencies = false,
	ended = false,
): WorkflowGraph3D {
	const nodes: WorkflowNode3D[] = [];
	const links: WorkflowLink3D[] = [];
	const modules = new Map<string, string>();
	const byId = new Map(rows.map((row) => [row.id, row]));
	function visit(goal: PlanGoalNode, depth: number, parent?: string) {
		const index = nodes.length;
		const radius = depth ? 40 * Math.sqrt(index) : 0;
		nodes.push({
			id: goal.id,
			goal: goal.goal,
			description: goal.description,
			selectionId: goal.moduleId ?? goal.id,
			depth,
			status: goalRow(goal, byId, ended).status,
			x: Math.cos(index * 2.39996) * radius,
			y: -depth * 80,
			z: Math.sin(index * 2.39996) * radius,
			fy: -depth * 80,
			...(depth === 0 ? { fx: 0, fz: 0 } : {}),
		});
		if (goal.moduleId) modules.set(goal.moduleId, goal.id);
		if (parent) links.push({ id: `tree:${parent}:${goal.id}`, source: parent, target: goal.id, kind: "tree" });
		for (const child of goal.children) visit(child, depth + 1, goal.id);
	}
	visit(root, 0);
	const seen = new Set<string>();
	if (dependencies)
		for (const [from, to] of edges) {
			const source = modules.get(from);
			const target = modules.get(to);
			const id = `dependency:${source}:${target}`;
			if (!source || !target || source === target || seen.has(id)) continue;
			seen.add(id);
			links.push({ id, source, target, kind: "dependency" });
		}
	return { nodes, links };
}

export function WorkflowTree3D({
	panel,
	ui,
	expanded,
	onExpandedChange,
}: PanelProps & {
	expanded?: boolean;
	onExpandedChange?: (open: boolean) => void;
}) {
	const [localOpen, setLocalOpen] = useState(false);
	const open = expanded ?? localOpen;
	const setOpen = onExpandedChange ?? setLocalOpen;
	const [dependencies, setDependencies] = useState(false);
	const [frozen, setFrozen] = useState(false);
	const [graph, setGraph] = useState<Graph | null>(null);
	const [error, setError] = useState<string | null>(null);
	const motionOff = useMotionOff();
	const skinEpoch = useSkinEpoch();
	const host = useRef<HTMLDivElement>(null);
	const select = useRef(ui.openGoal);
	select.current = ui.openGoal;
	const root = panel.overview?.tree;
	const available = !!root;
	const data = root
		? buildWorkflowGraph3D(root, panel.overview?.rows ?? [], panel.edges, dependencies, !!panel.summary)
		: { nodes: [], links: [] };
	// Panel timestamps change frequently. Only update the simulation when semantic graph data changes.
	const serialized = JSON.stringify(data);
	const needsFit = useRef(true);
	const topology = useRef("");

	useEffect(() => {
		const element = host.current;
		if (!open || !available || !element) return;
		let disposed = false;
		let owned: Graph | undefined;
		let resizeObserver: ResizeObserver | undefined;
		const resize = () => owned?.width(Math.max(1, element.clientWidth)).height(element.clientHeight || 420);
		const visibility = () => (document.hidden ? owned?.pauseAnimation() : owned?.resumeAnimation());
		setError(null);
		void import("3d-force-graph")
			.then(({ default: ForceGraph3D }) => {
				if (disposed) return;
				// Upstream's default constructor fixes its generic types to NodeObject/LinkObject.
				const Constructor = ForceGraph3D as unknown as new (element: HTMLElement, options?: ConfigOptions) => Graph;
				owned = new Constructor(element, { controlType: "orbit", rendererConfig: { antialias: true } });
				const instance = owned;
				instance
					.showNavInfo(false)
					.nodeId("id")
					.nodeRelSize(5)
					.nodeLabel((node) => {
						// Library string labels are HTML. Use textContent for untrusted model-generated goals.
						const label = document.createElement("div");
						label.style.whiteSpace = "pre-line";
						label.textContent = `${node.id}: ${node.goal}\n${STATUS_LABEL[node.status]}${node.description ? `\n${node.description}` : ""}`;
						return label;
					})
					.linkLabel((link) => (link.kind === "tree" ? "Parent → subgoal" : "Prerequisite → consumer"))
					.linkOpacity(0.7)
					.linkDirectionalArrowLength(4)
					.linkDirectionalArrowRelPos(1)
					.linkCurvature((link) => (link.kind === "dependency" ? 0.15 : 0))
					.onNodeClick((node) => select.current(node.id))
					.onEngineStop(() => {
						if (needsFit.current) {
							needsFit.current = false;
							instance.zoomToFit(reducedMotion() ? 0 : 350, 40);
						}
					});
				needsFit.current = true;
				topology.current = "";
				resize();
				if (typeof ResizeObserver !== "undefined") {
					resizeObserver = new ResizeObserver(resize);
					resizeObserver.observe(element);
				}
				window.addEventListener("resize", resize);
				document.addEventListener("visibilitychange", visibility);
				visibility();
				// Kapsule graph instances are callable. Wrap the value so React does not invoke it as an updater.
				setGraph(() => instance);
			})
			.catch(() => {
				if (!disposed)
					setError(
						"The 3D view could not start. Check WebGL support; the plan and node details remain available below.",
					);
			});
		return () => {
			disposed = true;
			resizeObserver?.disconnect();
			window.removeEventListener("resize", resize);
			document.removeEventListener("visibilitychange", visibility);
			owned?._destructor();
			element.replaceChildren();
			setGraph(null);
		};
	}, [open, available]);

	useEffect(() => {
		if (!graph || !open) return;
		const next = JSON.parse(serialized) as WorkflowGraph3D;
		const previous = new Map(graph.graphData().nodes.map((node) => [node.id, node]));
		for (const node of next.nodes) {
			const old = previous.get(node.id);
			if (old) Object.assign(node, { x: old.x, y: old.y, z: old.z, vx: old.vx, vy: old.vy, vz: old.vz });
		}
		const key = JSON.stringify([next.nodes.map((node) => node.id), next.links.map((link) => link.id)]);
		if (topology.current !== key) {
			needsFit.current = true;
			topology.current = key;
		}
		graph.warmupTicks(frozen ? 0 : reducedMotion() ? 100 : 20).graphData(next);
	}, [graph, open, serialized, frozen]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: skinEpoch signals externally applied CSS token changes.
	useEffect(() => {
		if (!graph || !open) return;
		const styles = getComputedStyle(document.documentElement);
		const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
		const colors: Record<StationStatus, string> = {
			pre: token("--muted-fg", "#9ca3af"),
			pending: token("--muted-fg", "#9ca3af"),
			working: token("--act", "#38bdf8"),
			verified: token("--ok", "#34d399"),
			unverified: token("--warn", "#fbbf24"),
			failed: token("--bad", "#f87171"),
			stopped: token("--warn", "#fbbf24"),
			replaced: token("--muted-fg", "#9ca3af"),
		};
		graph
			.backgroundColor(token("--card", ui.s.theme === "dark" ? "#171324" : "#ffffff"))
			.nodeColor((node) => (node.selectionId === ui.s.sel ? token("--fg", "#ffffff") : colors[node.status]))
			.nodeVal((node) => (node.selectionId === ui.s.sel ? 12 : node.depth === 0 ? 10 : 4))
			.linkColor((link) => (link.kind === "dependency" ? token("--act", "#38bdf8") : token("--muted-fg", "#9ca3af")))
			.linkWidth((link) => (link.kind === "dependency" ? 0.8 : 1.3));
	}, [graph, open, ui.s.sel, ui.s.theme, skinEpoch]);

	useEffect(() => {
		if (graph && open) graph.cooldownTicks(frozen || motionOff || reducedMotion() ? 0 : 100).d3ReheatSimulation();
	}, [graph, open, frozen, motionOff]);

	if (!root) return null;
	return (
		<section className="workflow-3d" aria-label="3D workflow tree">
			<button
				type="button"
				className="btn"
				aria-expanded={open}
				aria-controls={open ? "workflow3d" : undefined}
				onClick={() => setOpen(!open)}
			>
				{open ? "Hide" : "Show"} 3D workflow tree
			</button>
			{open ? (
				<div id="workflow3d">
					<div className="workflow-3d-tools">
						<p>{data.nodes.length} goals · drag to orbit · scroll to zoom · click a node for details</p>
						<button
							type="button"
							className="btn"
							disabled={!graph}
							onClick={() => graph?.zoomToFit(reducedMotion() ? 0 : 350, 40)}
						>
							Fit tree
						</button>
						<button type="button" className="btn" aria-pressed={frozen} onClick={() => setFrozen(!frozen)}>
							{frozen ? "Resume layout" : "Freeze layout"}
						</button>
						<label>
							<input
								type="checkbox"
								checked={dependencies}
								onChange={(event) => setDependencies(event.target.checked)}
							/>{" "}
							Show dependencies
						</label>
					</div>
					<p className="workflow-3d-help">
						Levels show parent → subgoal. Optional curved links show prerequisite → consumer. Hover for status; the
						selected node is larger and highlighted. Use the plan and folder controls for keyboard navigation.
					</p>
					{error ? <p role="alert">{error}</p> : !graph ? <p role="status">Loading 3D renderer…</p> : null}
					<div
						className="workflow-3d-canvas"
						ref={host}
						role="img"
						aria-label="Interactive 3D plan tree. Equivalent keyboard-accessible nodes are in the plan and detail card."
					/>
				</div>
			) : null}
		</section>
	);
}
