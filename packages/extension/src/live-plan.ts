import {
	type AgentPlanTreeNode,
	buildAgentPlanTree,
	type PlanNodeDecomposer,
	type PlanNodeSpec,
	type PlanTreeProgress,
} from "./plan-tree.ts";
import type { PlannedGoalInput, PlannedModuleInput } from "./store.ts";

/** A node assessed while refining a plan. seeded: it took its children from the draft (no model call). */
export type LivePlanProgress = PlanTreeProgress & { seeded: boolean };

export interface LivePlanOptions {
	modules?: PlannedModuleInput[];
	tree?: PlannedGoalInput;
	signal?: AbortSignal;
	/** The goal tree's limits (knobs maxDepth / maxNodes); absent: buildAgentPlanTree's defaults. */
	maxDepth?: number;
	maxNodes?: number;
	onProgress?(progress: LivePlanProgress): void;
}

/** Refine draft goals, then adapt the tree's leaves to the existing module execution store. */
export async function buildLivePlan(
	request: string,
	decompose: PlanNodeDecomposer,
	options: LivePlanOptions = {},
): Promise<{ modules: PlannedModuleInput[]; tree: PlannedGoalInput }> {
	const drafts = options.modules ?? [];
	const byGoal = new Map(drafts.map((module) => [module.title, module]));
	const seeds = new Map<string, PlannedGoalInput>();
	const asSpec = (node: PlannedGoalInput): PlanNodeSpec => ({
		goal: node.goal,
		description: node.description || node.goal,
		input: node.input ?? [],
		output: node.output ?? [],
		dependsOn: byGoal.get(node.goal)?.dependsOn,
	});
	function seed(node: PlannedGoalInput): void {
		seeds.set(node.goal, node);
		node.children?.forEach(seed);
	}
	const initial =
		options.tree ??
		(drafts.length >= 2
			? {
					goal: request,
					children: drafts.map((module) => ({
						goal: module.title,
						description: module.instructions,
						input: module.inputs,
						output: module.outputs,
					})),
				}
			: undefined);
	if (initial) seed({ ...initial, goal: request });
	const seeded = new Set<string>();
	const onProgress = options.onProgress;
	const root = await buildAgentPlanTree(
		request,
		async (context) => {
			const children = seeds.get(context.node.goal)?.children;
			if (children?.length) {
				if (children.length < 2) throw new Error("Each parent goal needs at least two smaller subgoals.");
				seeded.add(context.node.id);
				return { splittable: true, children: children.map(asSpec) };
			}
			return decompose(context);
		},
		{
			signal: options.signal,
			maxDepth: options.maxDepth,
			maxNodes: options.maxNodes,
			onProgress: onProgress && ((progress) => onProgress({ ...progress, seeded: seeded.has(progress.path) })),
		},
	);

	const modules: PlannedModuleInput[] = [];
	const references = new Map<string, string[]>();
	const goalReferences = new Map<string, string[] | null>();
	const dependencies = new Map<string, string[]>();
	function convert(
		node: AgentPlanTreeNode,
		path: string,
		inherited: string[],
		owner?: PlannedModuleInput,
	): PlannedGoalInput {
		const draft = byGoal.get(node.goal);
		owner = draft ?? owner;
		const id = draft?.id ?? path;
		const needs = [...inherited, ...node.dependsOn];
		const children = node.children.map((child, i) =>
			convert(child, path === "root" ? `M${i + 1}` : `${id}.${i + 1}`, needs, owner),
		);
		const leafIds = children.length
			? children.flatMap((child) => references.get(child.id as string) ?? [])
			: [id === "root" ? "M1" : id];
		references.set(id, leafIds);
		references.set(node.id, leafIds);
		goalReferences.set(node.goal, goalReferences.has(node.goal) ? null : leafIds);
		if (node.isLeaf) {
			const moduleId = leafIds[0] as string;
			modules.push({
				...(draft ?? {}),
				id: moduleId,
				title: node.goal,
				purpose: draft?.purpose ?? node.goal,
				instructions: draft?.instructions ?? `${node.goal}\n\n${node.description}`,
				inputs: draft?.inputs ?? node.input,
				outputs: draft?.outputs ?? node.output,
				validation: draft?.validation ?? (node.output.length ? node.output : [`Verify ${node.goal}`]),
				skills: owner?.skills,
			});
			dependencies.set(moduleId, needs);
		}
		return {
			id,
			goal: node.goal,
			description: node.description,
			input: node.input,
			output: node.output,
			moduleId: node.isLeaf ? leafIds[0] : undefined,
			children,
		};
	}
	const tree = convert(root, "root", []);
	for (const module of modules) {
		module.dependsOn = [
			...new Set(
				(dependencies.get(module.id as string) ?? []).flatMap((ref) => {
					const targets = references.get(ref) ?? goalReferences.get(ref);
					if (!targets) throw new Error(`Unknown or ambiguous prerequisite: ${ref}`);
					return targets;
				}),
			),
		];
	}
	const ordered: PlannedModuleInput[] = [];
	const done = new Set<string>();
	while (ordered.length < modules.length) {
		const ready = modules.find(
			(module) => !done.has(module.id as string) && module.dependsOn?.every((id) => done.has(id)),
		);
		if (!ready) throw new Error("Plan tree contains cyclic dependencies.");
		ordered.push(ready);
		done.add(ready.id as string);
	}
	return { modules: ordered, tree };
}
