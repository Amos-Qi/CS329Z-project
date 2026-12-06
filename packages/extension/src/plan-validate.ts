/**
 * Dependency checks shared by the planner (live-plan.ts), the store (store.plan) and goal repair: named
 * cycles, a dependency order that says which cycle blocked it, and the per-node check of a planner answer
 * whose failures may be retried (protocol vcm-modules/2.1).
 */

import { normalizeGoal, type PlanNodeDecision, type PlanNodeSpec, validateDecision } from "./plan-tree.ts";

/** A planner answer that may be asked again: it was well-formed JSON with a fixable mistake, not a limit. */
export class PlanAnswerError extends Error {
	override name = "PlanAnswerError";
}

/**
 * A goal as a message names it: on one line and at most `max` characters. The root goal is the user's whole
 * request (often over a thousand characters), and the trace clips a step's error to 300 characters and a
 * planning's to 500, so a goal quoted in full would push the reason itself out of the message.
 */
export function shortGoal(goal: string, max = 80): string {
	const line = goal.trim().replace(/\s+/g, " ");
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** shortGoal in double quotes. */
export function quoteGoal(goal: string): string {
	return `"${shortGoal(goal)}"`;
}

/**
 * A dependency cycle as module ids, first id repeated at the end ("M1 → M2 → M1"), or undefined.
 * Deterministic: DFS in input order, dependencies in their listed order. Dependencies on ids outside the set
 * are ignored; a module that depends on itself is the cycle `[id, id]`. Only the cycle is returned, never the
 * path that led to it.
 */
export function findCycle(modules: readonly { id: string; dependsOn?: readonly string[] }[]): string[] | undefined {
	const deps = new Map<string, readonly string[]>();
	for (const module of modules) if (!deps.has(module.id)) deps.set(module.id, module.dependsOn ?? []);
	// absent: unvisited; "open": on the current DFS path; "done": fully explored, no cycle through it
	const state = new Map<string, "open" | "done">();
	const path: string[] = [];
	function visit(id: string): string[] | undefined {
		state.set(id, "open");
		path.push(id);
		for (const dep of deps.get(id) ?? []) {
			if (!deps.has(dep)) continue;
			const seen = state.get(dep);
			if (seen === "open") return [...path.slice(path.indexOf(dep)), dep];
			if (seen === undefined) {
				const cycle = visit(dep);
				if (cycle) return cycle;
			}
		}
		path.pop();
		state.set(id, "done");
		return undefined;
	}
	for (const id of deps.keys()) {
		if (state.has(id)) continue;
		const cycle = visit(id);
		if (cycle) return cycle;
	}
	return undefined;
}

/**
 * Dependency order: at each step the first ready module (every dependency already placed) in input order, or
 * in `rank` order when given (ties keep input order). Throws `${label}: ${cycle.join(" → ")}` when the
 * remaining modules all wait on one another, and an error naming the dependency when one names no module in
 * the set (callers resolve dependencies first, so that is a bug).
 */
export function topoOrder<T extends { id?: string; dependsOn?: string[] }>(
	modules: T[],
	label: string,
	rank?: (module: T) => number,
): T[] {
	const candidates = rank
		? modules
				.map((module, index) => ({ module, index, rank: rank(module) }))
				.sort((a, b) => a.rank - b.rank || a.index - b.index)
				.map((entry) => entry.module)
		: [...modules];
	const ids = new Set(candidates.flatMap((module) => (module.id === undefined ? [] : [module.id])));
	for (const module of candidates)
		for (const dep of module.dependsOn ?? [])
			if (!ids.has(dep)) throw new Error(`Module ${module.id ?? "(no id)"} depends on unknown module "${dep}".`);
	const ordered: T[] = [];
	const placed = new Set<string>();
	const remaining = new Set(candidates);
	while (remaining.size) {
		let ready: T | undefined;
		for (const module of remaining)
			if ((module.dependsOn ?? []).every((dep) => placed.has(dep))) {
				ready = module;
				break;
			}
		if (!ready) {
			const stuck = [...remaining].map((module) => ({ id: module.id ?? "(no id)", dependsOn: module.dependsOn }));
			const cycle = findCycle(stuck) ?? stuck.map((module) => module.id);
			throw new Error(`${label}: ${cycle.join(" → ")}`);
		}
		ordered.push(ready);
		remaining.delete(ready);
		if (ready.id !== undefined) placed.add(ready.id);
	}
	return ordered;
}

/**
 * Where a planner answer was given: the node's BFS path, its goal and its depth (the root has depth 0), and the
 * prerequisites the planner was shown for it (its own dependsOn).
 */
export interface PlanAnswerNode {
	path: string;
	goal: string;
	depth: number;
	dependsOn?: readonly string[];
}

/**
 * Checks one planner decision for one node against its context; throws PlanAnswerError for a mistake the
 * planner can fix when asked again, and a plain Error for the depth limit (a limit, not a bad answer).
 *
 * After the structural check (plan-tree's validateDecision), a split must stay within `maxDepth`, must not
 * repeat a goal (among its children, or the node's or an ancestor's goal), and each child's `dependsOn` may
 * name only its siblings' goals (compared like goals: trimmed, spacing collapsed, case ignored), never the
 * child itself, the node or an ancestor, and the siblings must not wait on one another in a cycle. A child may
 * also repeat a prerequisite of the node or of an ancestor: the prompt shows those, and the child inherits them
 * anyway, so an accepted answer has them removed from the child's dependsOn (only sibling goals remain).
 */
export function checkPlanAnswer(
	decision: unknown,
	node: PlanAnswerNode,
	ancestors: readonly { goal: string; dependsOn?: readonly string[] }[],
	opts: { maxDepth: number },
): asserts decision is PlanNodeDecision {
	try {
		validateDecision(decision);
	} catch (error) {
		throw new PlanAnswerError(error instanceof Error ? error.message : String(error));
	}
	if (!decision.splittable) return;
	if (node.depth >= opts.maxDepth) throw new Error(`Plan tree exceeds maxDepth at ${node.path}.`);
	const containing = new Set([...ancestors.map((ancestor) => normalizeGoal(ancestor.goal)), normalizeGoal(node.goal)]);
	const seen = new Set(containing);
	for (const child of decision.children) {
		const goal = normalizeGoal(child.goal);
		if (seen.has(goal))
			throw new PlanAnswerError(`Repeated ancestor or sibling goal under ${node.path}: ${shortGoal(child.goal)}`);
		seen.add(goal);
	}
	const siblings = new Map(decision.children.map((child) => [normalizeGoal(child.goal), child.goal]));
	// what the node or an ancestor already waits for: a child that repeats one is redundant, not wrong
	const inherited = new Set([...ancestors, node].flatMap((spec) => (spec.dependsOn ?? []).map(normalizeGoal)));
	const siblingDeps = new Map<PlanNodeSpec, string[]>();
	for (const child of decision.children) {
		const own = normalizeGoal(child.goal);
		const kept: string[] = [];
		for (const dep of child.dependsOn ?? []) {
			const target = normalizeGoal(dep);
			if (target === own) throw new PlanAnswerError(`Goal ${quoteGoal(child.goal)} lists itself as a prerequisite.`);
			if (containing.has(target))
				throw new PlanAnswerError(
					`Goal ${quoteGoal(child.goal)} depends on ${quoteGoal(dep)}, which contains it; a subgoal cannot wait for its own parent.`,
				);
			if (siblings.has(target)) kept.push(dep);
			else if (!inherited.has(target)) {
				const others = decision.children.filter((other) => other !== child).map((other) => quoteGoal(other.goal));
				throw new PlanAnswerError(
					`Goal ${quoteGoal(child.goal)} depends on ${quoteGoal(dep)}, which is not one of its siblings (${others.join(", ")}).`,
				);
			}
		}
		siblingDeps.set(child, kept);
	}
	const cycle = findCycle(
		decision.children.map((child) => ({
			id: child.goal,
			dependsOn: (siblingDeps.get(child) ?? []).map((dep) => siblings.get(normalizeGoal(dep)) as string),
		})),
	);
	if (cycle)
		throw new PlanAnswerError(
			`Subgoals of ${quoteGoal(node.goal)} form a dependency cycle: ${cycle.map((goal) => shortGoal(goal)).join(" → ")}.`,
		);
	for (const child of decision.children) if (child.dependsOn) child.dependsOn = siblingDeps.get(child);
}
