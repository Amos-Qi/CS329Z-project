import type { ModuleId, PlanGoalNode } from "@vcm/protocol";
import { joinAnd } from "./format.ts";
import { changeCount, changeCountText } from "./goal-change.ts";
import {
	type ModView,
	NEVER_FINISHED_LABEL,
	type OverviewRow,
	type Panel,
	rollUpLabel,
	rollUpStatus,
} from "./panel.ts";

export function goalTrail(root: PlanGoalNode, id: string): PlanGoalNode[] | undefined {
	if (root.id === id || root.moduleId === id) return [root];
	for (const child of root.children) {
		const trail = goalTrail(child, id);
		if (trail) return [root, ...trail];
	}
	return undefined;
}

export function goalLeaves(node: PlanGoalNode): string[] {
	return node.moduleId ? [node.moduleId] : node.children.flatMap(goalLeaves);
}

/**
 * The modules a change to goal `nodeId` re-runs at the least, in plan order: the leaves under it plus
 * every module of the current plan that depends on one of them, directly or through others. A floor:
 * the repair's review may pull in related goals too. For the root, every leaf.
 */
export function likelyAffected(panel: Panel, nodeId: string): ModuleId[] {
	const root = panel.overview?.tree;
	const node = root ? goalTrail(root, nodeId)?.at(-1) : undefined;
	if (!node) return [];
	const hit = new Set(goalLeaves(node));
	for (let grew = true; grew; ) {
		grew = false;
		for (const [from, to] of panel.edges)
			if (hit.has(from) && !hit.has(to)) {
				hit.add(to);
				grew = true;
			}
	}
	const rank = (id: ModuleId) => {
		const i = panel.ids.indexOf(id);
		return i < 0 ? panel.ids.length : i;
	};
	return [...hit].sort((a, b) => rank(a) - rank(b));
}

/** Ids for a sentence, at most `max`: `M1, M2 and M3`, or `M1, …, M6 and 9 more`. */
function someIds(ids: readonly string[], max = 8): string {
	return joinAnd(ids.length > max ? [...ids.slice(0, max - 2), `${ids.length - (max - 2)} more`] : ids);
}

/**
 * What changing goal `nodeId` costs, for the goal editor: the root re-plans every goal (all its modules
 * run again); any other goal re-plans what is under it, and at least `likelyAffected` runs again.
 */
export function goalChangeCost(panel: Panel, nodeId: string): string {
	const root = panel.overview?.tree;
	const node = root ? goalTrail(root, nodeId)?.at(-1) : undefined;
	const affected = likelyAffected(panel, nodeId);
	const pause = "The run pauses before the next module.";
	if (nodeId === root?.id) {
		const n = affected.length;
		const all = n === 0 ? "" : n === 1 ? ": its one module runs again" : `: all ${n} modules run again`;
		return `Changing the request re-plans every goal${all} (files are kept). ${pause}`;
	}
	const planned = node?.children.length ? `Goals under ${nodeId} are re-planned.` : "This goal is re-planned.";
	const rerun = affected.length
		? ` At least ${someIds(affected)} ${affected.length === 1 ? "runs" : "run"} again; the review may add related goals.`
		: " The review may add related goals.";
	return `${planned}${rerun} Unaffected work is kept. ${pause}`;
}

/**
 * Parent and leaf rows use the same presentation; only leaf rows expose execution/edit controls.
 * `ended`: the run is over (the panel has its summary), for a parent's roll-up. A parent counts its leaves'
 * change marks after a goal repair (`changeCount`), and says them in its name.
 */
export function goalRow(node: PlanGoalNode, rows: Map<string, OverviewRow>, ended = false): OverviewRow {
	const leaf = node.moduleId ? rows.get(node.moduleId) : undefined;
	if (leaf) return leaf;
	const children = goalLeaves(node).flatMap((id) => rows.get(id) ?? []);
	const status = rollUpStatus(
		children.map((row) => row.status),
		ended,
	);
	const statusLabel = rollUpLabel(status, children);
	const count = changeCount(children);
	const marks = count ? `${changeCountText(count)} after your goal change` : "";
	return {
		id: node.id,
		title: node.goal,
		goal: node.description,
		status,
		deps: [],
		checks: children.flatMap((row) => row.checks),
		canChange: false,
		label: `${node.id} ${node.goal}, ${statusLabel}, ${node.children.length} subgoals${marks ? `, ${marks}` : ""}`,
		statusLabel,
		desc: [`${node.children.length} subgoals`, marks].filter(Boolean).join(" · "),
		...(count ? { changeCount: count } : {}),
	};
}

export function topGoalId(panel: Panel, id: string | null | undefined): string | null {
	if (!id) return null;
	const root = panel.overview?.tree;
	const child = root?.children.find((node) => goalTrail(node, id));
	return child ? (child.moduleId ?? child.id) : id;
}

/** Metro-only projection: leaf execution state stays intact everywhere else. */
export function topLevelPlan(panel: Panel): Panel {
	const root = panel.overview?.tree;
	if (!root?.children.length) return panel;
	const ids = root.children.map((node) => node.moduleId ?? node.id);
	const byId = { ...panel.byId };
	for (const node of root.children) {
		if (node.moduleId) continue;
		const leaves = goalLeaves(node).flatMap((id) => panel.byId[id] ?? []);
		const sample = leaves[0] ?? panel.pre;
		const status = rollUpStatus(
			leaves.map((leaf) => leaf.status),
			!!panel.summary,
		);
		const statusLabel = rollUpLabel(status, leaves);
		// a leaf the agent left open draws the unverified shape but was never completed
		const complete = leaves.filter(
			(leaf) =>
				leaf.status === "verified" || (leaf.status === "unverified" && leaf.statusLabel !== NEVER_FINISHED_LABEL),
		).length;
		const desc = `${complete} of ${leaves.length} subtasks completed`;
		byId[node.id] = {
			...sample,
			id: node.id,
			isPre: false,
			title: node.goal,
			short: node.goal,
			goal: node.description,
			status,
			// its own words, not the sampled leaf's (a leaf's statusLabel may say "Never finished"; every leaf a goal
			// change set aside: it runs again)
			statusLabel,
			replacedBy: undefined,
			flag: leaves.some((leaf) => leaf.flag),
			flags: leaves.flatMap((leaf) => leaf.flags),
			tests: null,
			evidenceText: desc,
			desc,
			tip: `${node.id} ${node.goal} — ${statusLabel}. ${desc}`,
			canChange: false,
			canCorrect: false,
			canRedo: false,
			primary: null,
			attemptId: undefined,
			startSeq: undefined,
			deps: [],
			dependents: [],
		} satisfies ModView;
	}
	const edges: [string, string][] = [];
	const seen = new Set<string>();
	for (const [from, to] of panel.edges) {
		const a = topGoalId(panel, from);
		const b = topGoalId(panel, to);
		const key = `${a}:${b}`;
		if (a && b && a !== b && ids.includes(a) && ids.includes(b) && !seen.has(key)) {
			edges.push([a, b]);
			seen.add(key);
		}
	}
	for (const id of ids) {
		const view = byId[id];
		if (view) {
			const deps = edges.filter(([, to]) => to === id).map(([from]) => from);
			const dependents = edges.filter(([from]) => from === id).map(([, to]) => to);
			const depsText = [
				deps.length ? `needs ${deps.join(", ")}` : "",
				dependents.length ? `needed by ${dependents.join(", ")}` : "",
			]
				.filter(Boolean)
				.join(" · ");
			const desc = [view.evidenceText, depsText].filter(Boolean).join(" · ");
			byId[id] = {
				...view,
				deps,
				dependents,
				depsText,
				desc,
				// a leaf's own status words (a module left open says "Never finished"); a branch's roll-up
				tip: `${id} ${view.title} — ${view.statusLabel}. ${desc}`,
			};
		}
	}
	return { ...panel, ids, byId, edges, modules: ids.flatMap((id) => byId[id] ?? []) };
}
