/**
 * A goal change by the overseer and the repair it started, as both views show it (web-live-gaps T2): the Log's
 * rows at the change and at its outcome, the summary's intervention, the goal card's "Changed by you" line.
 * Read from RunState.goalRepairs (the reducer pairs the edit_goal intervention with goal_repair_ended, and
 * classifies an older server's post-success edit_instructions as a legacy change). An older record carries no
 * contract: its before and after come from the goal trees of the plans before and after the repair.
 */

import type { GoalContract, GoalRepair, ModuleId, PlanGoalNode, RunState, TraceEvent } from "@vcm/protocol";
import { joinAnd, oneLine } from "./format.ts";

/** The fields of a goal's contract, in the editor's order. */
export type GoalField = "goal" | "description" | "input" | "output";

const FIELDS: readonly GoalField[] = ["goal", "description", "input", "output"];

/** Each field in words (`inputs`, `expected outputs`), as the goal card labels them. */
export const FIELD_WORDS: Record<GoalField, string> = {
	goal: "goal",
	description: "description",
	input: "inputs",
	output: "expected outputs",
};

export interface GoalChangeView {
	interventionId: string;
	/** The goal node the overseer changed (a goal id, not a module id). */
	nodeId: string;
	/** The node is the plan's root: the overseer changed the request itself. */
	root: boolean;
	/** Trace position and `m:ss` time of the change (an older server: of its post-success intervention). */
	seq: number;
	t: string;
	/** The contract before and after (an older record: the node in the plan before and after the repair). */
	before?: GoalContract;
	after?: GoalContract;
	/** The fields that differ, in the editor's order (none when either side is unknown). */
	changed: GoalField[];
	/** pending: the repair has not ended (yet). */
	outcome: "pending" | "applied" | "failed" | "stopped";
	error?: string;
	/** The plan version the change was made against, and the one the repair produced (applied). */
	fromPlan?: number;
	planVersion?: number;
	/**
	 * Modules whose work runs again: the repair's affected modules, or its goal-edit invalidation's, that the
	 * repaired plan still has.
	 */
	affected: ModuleId[];
	/**
	 * Affected modules the repaired plan no longer has (the repair re-planned their goal under other modules):
	 * their files stay, but they do not run again.
	 */
	dropped: ModuleId[];
	/** Leaves under the node in the resulting plan (else in the plan it was made against): what the change is about. */
	leaves: ModuleId[];
	/**
	 * The run held for your review right after the repair (the next boundary_paused has cause `goal_repair`,
	 * or `goal_repair_failed` after a failed one). Older servers armed a pause instead and recorded no cause.
	 */
	held: boolean;
	/** Recorded by an older server: known only once it applied, so it has no outcome of its own in the trace. */
	legacy: boolean;
}

/** Every goal change of the run, in trace order. `rel`: a wall-clock time as `m:ss` since the run started. */
export function goalChanges(
	state: RunState,
	events: readonly TraceEvent[],
	rel: (t: number) => string,
): GoalChangeView[] {
	return state.goalRepairs.map((r) => goalChange(state, events, rel, r));
}

function goalChange(
	state: RunState,
	events: readonly TraceEvent[],
	rel: (t: number) => string,
	r: GoalRepair,
): GoalChangeView {
	const fromTree = treeOf(state, r.fromPlan);
	const toTree = r.outcome === "applied" ? treeOf(state, r.planVersion) : undefined;
	const before = r.before ?? contractOf(findNode(fromTree, r.nodeId));
	const after = r.after ?? contractOf(findNode(toTree, r.nodeId));
	const changed = before && after ? FIELDS.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f])) : [];
	const node = findNode(toTree, r.nodeId) ?? findNode(fromTree, r.nodeId);
	const tree = fromTree ?? toTree ?? state.plans.at(-1)?.tree;
	const outcome = r.outcome ?? "pending";
	const end = r.endSeq ?? r.seq;
	// what runs again is what the repaired plan still has (unknown plan: all of it)
	const plan = outcome === "applied" ? state.plans.find((p) => p.version === r.planVersion) : undefined;
	const planned = (id: ModuleId) => !plan || plan.moduleOrder.includes(id);
	// the hold that follows the repair, if it is the review hold the host started for it
	const hold = outcome === "pending" ? undefined : events.find((e) => e.seq > end && e.type === "boundary_paused");
	const wanted = outcome === "failed" ? "goal_repair_failed" : "goal_repair";
	return {
		interventionId: r.interventionId,
		nodeId: r.nodeId,
		root: tree ? tree.id === r.nodeId : r.nodeId === "root",
		seq: r.seq,
		t: rel(r.at),
		...(before ? { before } : {}),
		...(after ? { after } : {}),
		changed,
		outcome,
		...(r.error !== undefined ? { error: r.error } : {}),
		...(r.fromPlan !== undefined ? { fromPlan: r.fromPlan } : {}),
		...(r.planVersion !== undefined && outcome === "applied" ? { planVersion: r.planVersion } : {}),
		affected: r.affected.filter(planned),
		dropped: r.affected.filter((id) => !planned(id)),
		leaves: node ? leavesOf(node) : [],
		held: hold?.type === "boundary_paused" && hold.cause === wanted && outcome !== "stopped",
		legacy: !!r.legacy,
	};
}

function treeOf(state: RunState, version: number | undefined): PlanGoalNode | undefined {
	return version === undefined ? undefined : state.plans.find((p) => p.version === version)?.tree;
}

function findNode(node: PlanGoalNode | undefined, id: string): PlanGoalNode | undefined {
	if (!node) return undefined;
	if (node.id === id) return node;
	for (const child of node.children) {
		const found = findNode(child, id);
		if (found) return found;
	}
	return undefined;
}

function contractOf(node: PlanGoalNode | undefined): GoalContract | undefined {
	return node
		? { goal: node.goal, description: node.description, input: [...node.input], output: [...node.output] }
		: undefined;
}

function leavesOf(node: PlanGoalNode): ModuleId[] {
	return node.moduleId ? [node.moduleId] : node.children.flatMap(leavesOf);
}

/** `goal M2`, or `the request` for the root (the editor's word for it). */
export function goalTarget(change: Pick<GoalChangeView, "nodeId" | "root">): string {
	return change.root ? "the request" : change.nodeId ? `goal ${change.nodeId}` : "a goal";
}

/** A field's value as a detail's text: a list one item per line; `(none)` / `(empty)` when there is nothing. */
export function fieldText(contract: GoalContract | undefined, field: GoalField): string {
	if (!contract) return "(not recorded)";
	const value = contract[field];
	if (Array.isArray(value)) return value.length ? value.join("\n") : "(none)";
	return value.trim() ? value : "(empty)";
}

/** A field's value on one line, for the summary's note (`Cart integration`, `a.py, b.py`, `none`). */
function fieldLine(contract: GoalContract, field: GoalField): string {
	const value = contract[field];
	if (Array.isArray(value)) return value.length ? oneLine(value.join(", "), 80) : "none";
	return value.trim() ? oneLine(value, 80) : "empty";
}

/**
 * What changed, in words, one part per field (`goal: Cart integration → Cart integration with stacking`);
 * undefined when the trace does not say (an older record whose node is gone from the new plan).
 */
export function changeWords(change: GoalChangeView): string | undefined {
	const { before, after } = change;
	if (!before || !after || !change.changed.length) return undefined;
	return change.changed
		.map((field) => `${FIELD_WORDS[field]}: ${fieldLine(before, field)} → ${fieldLine(after, field)}`)
		.join("; ");
}

/**
 * `Runs again: M2.1, M2.2 and M3`, or that nothing does; then, on its own line, the affected modules the repaired
 * plan dropped (`No longer in the plan: M2.4`).
 */
export function rerunWords(affected: readonly ModuleId[], dropped: readonly ModuleId[] = []): string {
	const again = affected.length ? `Runs again: ${joinAnd([...affected])}` : "No module runs again";
	return dropped.length ? `${again}\nNo longer in the plan: ${joinAnd([...dropped])}` : again;
}
