import { type GoalEdit, type PlanGoalNode, realCriteria } from "@vcm/protocol";
import { buildLivePlan, type LivePlanProgress, type PlanAnswerRejection } from "./live-plan.ts";
import type { PlanNodeDecomposer } from "./plan-tree.ts";
import { topoOrder } from "./plan-validate.ts";
import { MissingCriteriaError, type PlannedModuleInput } from "./store.ts";

export interface GoalRepairOptions {
	/**
	 * The limits of each rebuilt subtree (knobs maxDepth / maxNodes). A subtree is rooted at the edited goal
	 * (depth 0 there), so the store's whole-tree depth limit is twice maxDepth.
	 */
	maxDepth?: number;
	maxNodes?: number;
	/** Retries of a rejected planner answer per node (knob planNodeRetries); absent: buildLivePlan's default. */
	retries?: number;
	/**
	 * Knob requireCriteria, for every rebuilt leaf (buildLivePlan) and for an edited goal that stays one module.
	 * Absent: false (buildLivePlan's old fallback); the extension passes its knob.
	 */
	requireCriteria?: boolean;
	/** Each node of every rebuilt subtree, as buildLivePlan reports it (paths are relative to that subtree). */
	onProgress?(progress: LivePlanProgress): void;
	/** Each rejected planner answer in a rebuilt subtree, as buildLivePlan reports it. */
	onInvalid?(rejection: PlanAnswerRejection): void;
}

export interface GoalPatch {
	nodeId: string;
	goal?: string;
	description?: string;
	input?: string[];
	output?: string[];
	dependsOn?: string[];
}

const leaves = (node: PlanGoalNode): string[] => (node.moduleId ? [node.moduleId] : node.children.flatMap(leaves));
function nodes(root: PlanGoalNode): PlanGoalNode[] {
	return [root, ...root.children.flatMap(nodes)];
}

export function goalEditIsUnchanged(tree: PlanGoalNode, edit: GoalEdit): boolean {
	const node = nodes(tree).find((item) => item.id === edit.nodeId);
	return (
		!!node &&
		JSON.stringify([node.goal, node.description, node.input, node.output]) ===
			JSON.stringify([edit.goal, edit.description, edit.input, edit.output])
	);
}

/** Pure, transactional repair: no store or workspace changes until the entire result is valid. */
export async function repairGoalPlan(
	oldTree: PlanGoalNode,
	oldModules: PlannedModuleInput[],
	edit: GoalEdit,
	model: { review(prompt: string): Promise<unknown>; decompose: PlanNodeDecomposer },
	signal?: AbortSignal,
	options: GoalRepairOptions = {},
): Promise<{ tree: PlanGoalNode; modules: PlannedModuleInput[]; affected: string[] }> {
	if (
		!edit.goal?.trim() ||
		typeof edit.description !== "string" ||
		![edit.input, edit.output].every((items) => Array.isArray(items) && items.every((item) => typeof item === "string"))
	) {
		throw new Error("A goal edit needs a goal, description, and input/output arrays.");
	}
	const tree = structuredClone(oldTree);
	const all = nodes(tree);
	const byId = new Map(all.map((node) => [node.id, node]));
	const target = byId.get(edit.nodeId);
	if (!target) throw new Error(`Unknown goal ${edit.nodeId}`);
	const connected = new Set(leaves(target));
	let grew = true;
	while (grew) {
		grew = false;
		for (const module of oldModules)
			for (const dep of module.dependsOn ?? []) {
				if (connected.has(module.id as string) || connected.has(dep)) {
					for (const id of [module.id as string, dep])
						if (!connected.has(id)) {
							connected.add(id);
							grew = true;
						}
				}
			}
	}
	const allowed = new Set(all.filter((node) => leaves(node).some((id) => connected.has(id))).map((node) => node.id));
	signal?.throwIfAborted();
	const response = await model.review(`Revise this goal tree with minimal changes.
Fields the user changed are authoritative. Review children, prerequisites, dependents and ancestors.
Adapt unchanged contract fields when the new goal requires it; do not override explicitly changed fields.
Return only JSON: {"updates":[{"nodeId":"existing id","goal":"optional new goal","description":"optional contract","input":[],"output":[],"dependsOn":["existing node/module ids"]}]}.
Include only necessary changes to related nodes. Omit unchanged fields and unrelated branches.
You may add an existing node as a new prerequisite and repair it if that makes it related.
Do not change ids. Use dependsOn only when prerequisites must change. Ancestor updates change
their contract only; list any other children that need changes explicitly. The runtime rebuilds
edited subtrees into atomic goals and rewires dependencies. Do not undo the user's edit.
${JSON.stringify({ edit, allowedNodeIds: [...allowed], tree: oldTree, modules: oldModules })}`);
	signal?.throwIfAborted();
	/**
	 * The criteria of an edited goal that stays one module: the old module's (`kept`, while the edit left the
	 * outputs as they were), else its outputs, else the rebuilt leaf's criteria, placeholders removed. With
	 * requireCriteria and nothing left, the repair fails (buildLivePlan has already rejected such a leaf; this
	 * guards the contract).
	 */
	function editedCriteria(goal: PlanGoalNode, module: PlannedModuleInput, kept: string[] | undefined): string[] {
		const criteria = kept ?? realCriteria(goal.output, goal.goal) ?? realCriteria(module.validation, goal.goal);
		if (criteria) return criteria;
		if (options.requireCriteria)
			throw new MissingCriteriaError(`Goal ${goal.id} needs an output or a done-when criterion.`);
		return goal.output.length ? goal.output : (module.validation ?? []);
	}
	const updates = (response as { updates?: unknown[] } | null)?.updates;
	if (!Array.isArray(updates) || updates.length > all.length)
		throw new Error("Expected a bounded updates array for goal repair.");
	const patches = new Map<string, GoalPatch>();
	for (const value of updates) {
		const patch = value as GoalPatch;
		if (!patch || typeof patch.nodeId !== "string" || !byId.has(patch.nodeId) || patches.has(patch.nodeId))
			throw new Error("Invalid or unrelated goal repair target.");
		for (const key of ["goal", "description"] as const)
			if (patch[key] !== undefined && (typeof patch[key] !== "string" || (key === "goal" && !patch[key]?.trim())))
				throw new Error(`Invalid goal repair ${key}.`);
		for (const key of ["input", "output", "dependsOn"] as const)
			if (
				patch[key] !== undefined &&
				(!Array.isArray(patch[key]) || !patch[key]?.every((item) => typeof item === "string"))
			)
				throw new Error(`Invalid goal repair ${key}.`);
		const before = byId.get(patch.nodeId) as PlanGoalNode;
		const actual: GoalPatch = { nodeId: patch.nodeId };
		for (const key of ["goal", "description", "input", "output"] as const) {
			if (patch[key] !== undefined && JSON.stringify(patch[key]) !== JSON.stringify(before[key]))
				Object.assign(actual, { [key]: patch[key] });
		}
		if (patch.dependsOn !== undefined) {
			const own = leaves(before);
			const existing = oldModules
				.filter((module) => own.includes(module.id as string))
				.flatMap((module) => module.dependsOn ?? [])
				.filter((id) => !own.includes(id));
			const normalized = (values: string[]) => JSON.stringify([...new Set(values)].sort());
			if (normalized(existing) !== normalized(patch.dependsOn)) actual.dependsOn = patch.dependsOn;
		}
		if (Object.keys(actual).length > 1) patches.set(patch.nodeId, actual);
	}
	const requested: GoalPatch = { nodeId: edit.nodeId };
	for (const key of ["goal", "description", "input", "output"] as const) {
		if (JSON.stringify(edit[key]) !== JSON.stringify(target[key])) Object.assign(requested, { [key]: edit[key] });
	}
	patches.set(edit.nodeId, { ...patches.get(edit.nodeId), ...requested });
	// New explicit prerequisite links can bring previously independent nodes into the repair scope.
	const proposedLinks: [string, string][] = [];
	for (const patch of patches.values())
		for (const ref of patch.dependsOn ?? []) {
			const dependency = byId.get(ref);
			const deps = dependency ? leaves(dependency) : oldModules.some((module) => module.id === ref) ? [ref] : [];
			if (!deps.length) throw new Error(`Unknown proposed prerequisite: ${ref}`);
			for (const from of leaves(byId.get(patch.nodeId) as PlanGoalNode))
				for (const to of deps) proposedLinks.push([from, to]);
		}
	grew = true;
	while (grew) {
		grew = false;
		for (const [from, to] of proposedLinks)
			if (connected.has(from) || connected.has(to)) {
				for (const id of [from, to])
					if (!connected.has(id)) {
						connected.add(id);
						grew = true;
					}
			}
		for (const module of oldModules)
			for (const dep of module.dependsOn ?? [])
				if (connected.has(module.id as string) || connected.has(dep)) {
					for (const id of [module.id as string, dep])
						if (!connected.has(id)) {
							connected.add(id);
							grew = true;
						}
				}
	}
	for (const id of patches.keys())
		if (!leaves(byId.get(id) as PlanGoalNode).some((leaf) => connected.has(leaf)))
			throw new Error("Cannot repair an unrelated goal without a dependency link.");
	for (const [id, patch] of patches) {
		const node = byId.get(id) as PlanGoalNode;
		for (const key of ["goal", "description", "input", "output"] as const) {
			if (patch[key] !== undefined) Object.assign(node, { [key]: patch[key] });
		}
	}
	// Ancestors only receive metadata repairs; rebuilding one would unnecessarily replace siblings.
	const rebuild = [...patches.keys()].filter(
		(id) => id === target.id || !nodes(byId.get(id) as PlanGoalNode).some((node) => node.id === target.id),
	);
	const roots = rebuild.filter(
		(id) =>
			!rebuild.some((other) => other !== id && nodes(byId.get(other) as PlanGoalNode).some((node) => node.id === id)),
	);
	const modules = new Map(oldModules.map((module) => [module.id as string, structuredClone(module)]));
	const order = new Map(oldModules.map((module, index) => [module.id as string, index]));
	const replacements = new Map<string, string[]>();
	const changed = new Set<string>();
	const reserved = new Set([...all.map((node) => node.id), ...modules.keys()]);
	const claimed = new Set<string>();
	for (const rootId of roots) {
		const root = byId.get(rootId) as PlanGoalNode;
		const oldRoot = nodes(oldTree).find((node) => node.id === rootId) as PlanGoalNode;
		const previousIds = leaves(oldRoot);
		const external = patches.get(rootId)?.dependsOn ?? [
			...new Set(
				oldModules
					.filter((module) => previousIds.includes(module.id as string))
					.flatMap((module) => module.dependsOn ?? [])
					.filter((id) => !previousIds.includes(id)),
			),
		];
		// a goal that was one module keeps its real criteria while the edit leaves its goal text and outputs as they
		// were: a new description does not turn its checks into file names (finish_module asks evidence for each); a
		// new goal text gets new checks
		const oldModule = oldRoot.moduleId ? oldModules.find((module) => module.id === oldRoot.moduleId) : undefined;
		const kept =
			oldModule && root.goal === oldRoot.goal && JSON.stringify(root.output) === JSON.stringify(oldRoot.output)
				? realCriteria(oldModule.validation, root.goal)
				: undefined;
		// an edited goal that stays one module takes those, else its real outputs, as criteria (editedCriteria), so
		// they also pass requireCriteria's leaf check for the rebuilt root: a draft whose title is the root's goal
		// (buildLivePlan gives it to the root only), instead of asking the planner for criteria that would be replaced
		const criteria = kept ?? realCriteria(root.output, root.goal);
		const rebuilt = await buildLivePlan(
			root.goal,
			async (context) =>
				model.decompose({
					...context,
					prompt: `Repair only the current subtree. Preserve existing useful work and honor these edited contracts.\n${JSON.stringify({ overallGoal: tree.goal, edit, updates: [...patches.values()], oldSubtree: oldRoot, revisedContract: root })}\n${context.prompt}`,
				}),
			{
				rootIsRequest: rootId === "root",
				modules: criteria && [
					{ title: root.goal, purpose: root.goal, instructions: root.description || root.goal, validation: criteria },
				],
				signal,
				maxDepth: options.maxDepth,
				maxNodes: options.maxNodes,
				retries: options.retries,
				requireCriteria: options.requireCriteria,
				onProgress: options.onProgress,
				onInvalid: options.onInvalid,
			},
		);
		const mapping = new Map<string, string>();
		const oldByGoal = new Map<string, PlanGoalNode[]>();
		for (const node of nodes(oldRoot)) oldByGoal.set(node.goal, [...(oldByGoal.get(node.goal) ?? []), node]);
		function remap(node: typeof rebuilt.tree, parent: string | null): PlanGoalNode {
			let id = rootId;
			if (parent !== null) {
				const candidates = oldByGoal.get(node.goal) ?? [];
				const previous = candidates.length === 1 ? candidates[0] : undefined;
				const prefix = parent === "root" ? "M" : `${parent}.`;
				const direct = previous?.id.startsWith(prefix) && /^\d+$/.test(previous.id.slice(prefix.length));
				if (previous && direct && !claimed.has(previous.id) && previous.id !== rootId) id = previous.id;
				else {
					let index = 1;
					while (reserved.has(`${prefix}${index}`) || claimed.has(`${prefix}${index}`)) index++;
					id = `${prefix}${index}`;
				}
			}
			claimed.add(id);
			mapping.set(node.id as string, id);
			const children = (node.children ?? []).map((child) => remap(child, id));
			const moduleId =
				children.length || (id === "root" && rebuilt.modules.length === 0)
					? undefined
					: id === "root"
						? (oldRoot.moduleId ?? "M1")
						: oldRoot.id === id && oldRoot.moduleId
							? oldRoot.moduleId
							: id;
			if (node.moduleId && moduleId) mapping.set(node.moduleId, moduleId);
			return {
				id,
				goal: node.goal,
				description: node.description ?? "",
				input: node.input ?? [],
				output: node.output ?? [],
				children,
				moduleId,
			};
		}
		const result = remap(rebuilt.tree, null);
		Object.assign(result, { goal: root.goal, description: root.description, input: root.input, output: root.output });
		const nextIds = leaves(result);
		const position = Math.min(...previousIds.map((id) => order.get(id) ?? oldModules.length));
		for (const [index, id] of nextIds.entries())
			if (!order.has(id)) order.set(id, position + (index + 1) / (nextIds.length + 1));
		for (const id of previousIds) {
			modules.delete(id);
			changed.add(id);
			replacements.set(id, nextIds.includes(id) ? [id] : nextIds);
		}
		for (const module of rebuilt.modules) {
			const id = mapping.get(module.id as string) as string;
			const contract =
				result.moduleId === id
					? {
							instructions: `${root.goal}\n\n${root.description}`,
							inputs: root.input,
							outputs: root.output,
							validation: editedCriteria(root, module, kept),
						}
					: {};
			modules.set(id, {
				...module,
				...contract,
				id,
				dependsOn: [...external, ...(module.dependsOn ?? []).map((dep) => mapping.get(dep) ?? dep)],
			});
			changed.add(id);
		}
		Object.assign(root, result);
	}
	const finalNodes = new Map(nodes(tree).map((node) => [node.id, node]));
	function resolve(ref: string): string[] {
		if (modules.has(ref)) return [ref];
		if (replacements.has(ref)) return replacements.get(ref) as string[];
		const node = finalNodes.get(ref);
		if (node) return leaves(node);
		throw new Error(`Unknown prerequisite after goal repair: ${ref}`);
	}
	for (const [id, patch] of patches)
		if (patch.dependsOn && !roots.includes(id)) {
			const node = finalNodes.get(id);
			if (!node) continue;
			const own = new Set(leaves(node));
			for (const leaf of own) {
				const module = modules.get(leaf);
				if (module) {
					const internal = (module.dependsOn ?? []).flatMap(resolve).filter((dep) => own.has(dep));
					module.dependsOn = [...internal, ...patch.dependsOn];
				}
			}
		}
	for (const module of modules.values()) {
		module.dependsOn = [...new Set((module.dependsOn ?? []).flatMap(resolve))];
		const previous = oldModules.find((old) => old.id === module.id);
		if (JSON.stringify(previous?.dependsOn ?? []) !== JSON.stringify(module.dependsOn))
			changed.add(module.id as string);
	}
	// Consumers of changed results must be re-executed even if their own contract remains unchanged.
	grew = true;
	while (grew) {
		grew = false;
		for (const module of [...oldModules, ...modules.values()])
			if ((module.dependsOn ?? []).some((id) => changed.has(id)) && !changed.has(module.id as string)) {
				changed.add(module.id as string);
				grew = true;
			}
	}
	// the old plan's order where it still applies; rebuilt modules take their predecessors' place
	const ordered = topoOrder(
		[...modules.values()],
		"Goal repair introduced a dependency cycle",
		(module) => order.get(module.id as string) ?? Number.POSITIVE_INFINITY,
	);
	signal?.throwIfAborted();
	return { tree, modules: ordered, affected: [...changed] };
}
