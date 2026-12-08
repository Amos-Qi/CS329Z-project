import { DEFAULT_KNOBS, realCriteria } from "@vcm/protocol";
import {
	type AgentPlanTreeNode,
	buildAgentPlanTree,
	normalizeGoal,
	type PlanNodeContext,
	type PlanNodeDecision,
	type PlanNodeDecomposer,
	type PlanNodeSpec,
	type PlanTreeProgress,
} from "./plan-tree.ts";
import { checkPlanAnswer, PlanAnswerError, quoteGoal, topoOrder } from "./plan-validate.ts";
import { MissingCriteriaError, type PlannedGoalInput, type PlannedModuleInput } from "./store.ts";

/** A node assessed while refining a plan. seeded: it took its children from the draft (no model call). */
export type LivePlanProgress = PlanTreeProgress & { seeded: boolean };

/** A planner answer that was rejected for its node (it may be asked again). */
export interface PlanAnswerRejection {
	/** The node's BFS path ("root", "root.2.1"), its depth and its goal. */
	path: string;
	depth: number;
	goal: string;
	/** Why the answer was rejected (also what the planner is told when asked again). */
	error: string;
	/** Which answer for this node it was (1 = the first). */
	answer: number;
	/** Whether the node will be asked again. */
	retrying: boolean;
}

export interface LivePlanOptions {
	/** False when building a subtree whose root remains an executable child of a larger plan. */
	rootIsRequest?: boolean;
	modules?: PlannedModuleInput[];
	/** Current human-authored instructions, keyed by module id; planner refinements cannot overwrite them. */
	protectedInstructions?: ReadonlyMap<string, string>;
	tree?: PlannedGoalInput;
	signal?: AbortSignal;
	/** The goal tree's limits (knobs maxDepth / maxNodes); absent: buildAgentPlanTree's defaults. */
	maxDepth?: number;
	maxNodes?: number;
	/**
	 * How many times a node's rejected planner answer (bad JSON, or a PlanAnswerError) is asked again (knob
	 * planNodeRetries). Absent: DEFAULT_KNOBS.planNodeRetries. Provider errors, aborts and limits are not retried.
	 */
	retries?: number;
	/**
	 * Knob requireCriteria: a leaf whose criteria (below) are all placeholders or absent is a rejected answer for
	 * its node (MissingCriteriaError, asked again while retries remain). Absent: false, the old fallback ("Verify
	 * <goal>"); the extension passes its knob.
	 */
	requireCriteria?: boolean;
	onProgress?(progress: LivePlanProgress): void;
	/** Called for every rejected planner answer, before the node is asked again or the planning fails. */
	onInvalid?(rejection: PlanAnswerRejection): void;
}

/** What the planner is told when its answer for a node is asked again. */
function retryPrompt(prompt: string, error: string): string {
	return `${prompt}\n\nYour previous answer was rejected: ${error}\nReturn corrected JSON only.`;
}

/**
 * A leaf's done-when criteria: the first list with a criterion that is not a placeholder, of its draft's
 * validation, the planner's leaf validation and its outputs, placeholders removed. Undefined when none has one.
 */
function leafCriteria(
	goal: string,
	draft: PlannedModuleInput | undefined,
	answered: readonly string[] | undefined,
	output: readonly string[],
): string[] | undefined {
	return realCriteria(draft?.validation, goal) ?? realCriteria(answered, goal) ?? realCriteria(output, goal);
}

/** Why a leaf answer without criteria was rejected (also what the planner is told when asked again). */
function missingCriteria(goal: string, path: string): string {
	return `Leaf ${quoteGoal(goal)} (${path}) has no done-when criteria; return {"splittable":false,"validation":[…]}.`;
}

/**
 * Refine draft goals, then adapt the tree's leaves to the existing module execution store.
 *
 * Drafts are placed by tree position: the root's children when only drafts are given, else the nodes of the
 * submitted tree whose goal is a draft's title. A node the planner adds never takes a draft, even when its goal
 * equals a draft's title in another branch (it would take that draft's id twice).
 */
export async function buildLivePlan(
	request: string,
	decompose: PlanNodeDecomposer,
	options: LivePlanOptions = {},
): Promise<{ modules: PlannedModuleInput[]; tree: PlannedGoalInput }> {
	const drafts = options.modules ?? [];
	const byGoal = new Map(drafts.map((module) => [module.title, module]));
	// by BFS path ("root", "root.2.1"), which buildAgentPlanTree gives a seeded node's children in order
	const seeds = new Map<string, PlannedGoalInput>();
	const draftAt = new Map<string, PlannedModuleInput>();
	const asSpec = (node: PlannedGoalInput, path: string): PlanNodeSpec => ({
		goal: node.goal,
		description: node.description || node.goal,
		input: node.input ?? [],
		output: node.output ?? [],
		dependsOn: draftAt.get(path)?.dependsOn,
	});
	function seed(node: PlannedGoalInput, path: string): void {
		seeds.set(path, node);
		const draft = byGoal.get(node.goal);
		if (draft) draftAt.set(path, draft);
		node.children?.forEach((child, i) => {
			seed(child, `${path}.${i + 1}`);
		});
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
	if (initial) seed({ ...initial, goal: request }, "root");
	else {
		// no draft tree (one draft or none): only the root's own goal can name a draft
		const draft = byGoal.get(request);
		if (draft) draftAt.set("root", draft);
	}
	const requireCriteria = options.requireCriteria ?? false;
	const seeded = new Set<string>();
	const onProgress = options.onProgress;
	const maxDepth = options.maxDepth ?? DEFAULT_KNOBS.maxDepth;
	const retries = options.retries ?? DEFAULT_KNOBS.planNodeRetries;
	// a planner child's prerequisites as its siblings' BFS paths, so they resolve to those siblings even when
	// another branch has a goal with the same name
	const siblingRefs = new Map<string, string[]>();
	const refinedDescriptions = new Map<string, string>();
	/** Asks the planner for one node until an answer passes checkPlanAnswer or the retries are spent. */
	async function plannerDecision(context: PlanNodeContext): Promise<PlanNodeDecision> {
		const draftId = draftAt.get(context.node.id)?.id;
		const protectedHow = draftId ? options.protectedInstructions?.get(draftId) : undefined;
		if (protectedHow !== undefined)
			context = {
				...context,
				prompt: `${context.prompt}\nPreserve these human-authored instructions: ${JSON.stringify(protectedHow)}`,
			};
		const node = { path: context.node.id, depth: context.node.depth, goal: context.node.goal };
		let rejected: string | undefined;
		for (let answer = 1; ; answer++) {
			let decision: unknown;
			try {
				decision = await decompose(
					rejected === undefined ? context : { ...context, prompt: retryPrompt(context.prompt, rejected) },
				);
				checkPlanAnswer(decision, { ...node, dependsOn: context.node.dependsOn }, context.ancestors, { maxDepth });
				// at the node, so a leaf without criteria is asked again before the rest of the tree is planned
				if (
					requireCriteria &&
					!decision.splittable &&
					!leafCriteria(node.goal, draftAt.get(node.path), decision.validation, context.node.output)
				)
					throw new MissingCriteriaError(missingCriteria(node.goal, node.path));
			} catch (error) {
				// bad JSON (from the decomposer's parse) or a fixable mistake; provider errors, aborts and limits fail at once
				if (!(error instanceof PlanAnswerError || error instanceof SyntaxError)) throw error;
				const retrying = answer <= retries && !context.signal?.aborted;
				options.onInvalid?.({ ...node, error: error.message, answer, retrying });
				if (!retrying) {
					context.signal?.throwIfAborted();
					const answers = `${answer} answer${answer === 1 ? "" : "s"}`;
					// the goal is shortened: at the root it is the user's whole request, and the reason must stay readable
					throw new Error(`Planning ${quoteGoal(node.goal)} (${node.path}) failed after ${answers}: ${error.message}`, {
						cause: error,
					});
				}
				rejected = error.message;
				continue;
			}
			if (decision.splittable) {
				const index = new Map(decision.children.map((child, i) => [normalizeGoal(child.goal), i + 1]));
				decision.children.forEach((child, i) => {
					if (child.dependsOn?.length)
						siblingRefs.set(
							`${node.path}.${i + 1}`,
							child.dependsOn.map((dep) => `${node.path}.${index.get(normalizeGoal(dep))}`),
						);
				});
			}
			if (protectedHow !== undefined) decision.description = protectedHow;
			if (decision.description !== undefined) refinedDescriptions.set(context.node.id, decision.description.trim());
			return decision;
		}
	}
	const root = await buildAgentPlanTree(
		initial ? asSpec({ ...initial, goal: request }, "root") : request,
		async (context) => {
			const children = seeds.get(context.node.id)?.children;
			if (children?.length) {
				if (children.length < 2) throw new Error("Each parent goal needs at least two smaller subgoals.");
				seeded.add(context.node.id);
				return { splittable: true, children: children.map((child, i) => asSpec(child, `${context.node.id}.${i + 1}`)) };
			}
			return plannerDecision(context);
		},
		{
			signal: options.signal,
			maxDepth: options.maxDepth,
			maxNodes: options.maxNodes,
			onProgress: onProgress && ((progress) => onProgress({ ...progress, seeded: seeded.has(progress.path) })),
		},
	);

	/** A leaf without criteria: plannerDecision rejected it already under requireCriteria; otherwise the old fallback. */
	function fallbackCriteria(node: AgentPlanTreeNode, draft: PlannedModuleInput | undefined): string[] {
		if (requireCriteria) throw new MissingCriteriaError(missingCriteria(node.goal, node.id));
		return draft?.validation ?? (node.output.length ? node.output : [`Verify ${node.goal}`]);
	}

	const modules: PlannedModuleInput[] = [];
	// A request that needs no decomposition remains the root, not an invented executable M1.
	if (root.isLeaf && options.rootIsRequest !== false) {
		return {
			modules,
			tree: {
				id: "root",
				goal: root.goal,
				description: root.description,
				input: root.input,
				output: root.output,
				children: [],
			},
		};
	}
	const references = new Map<string, string[]>();
	const goalReferences = new Map<string, string[] | null>();
	const dependencies = new Map<string, string[]>();
	function convert(
		node: AgentPlanTreeNode,
		path: string,
		inherited: string[],
		owner?: PlannedModuleInput,
	): PlannedGoalInput {
		const draft = draftAt.get(node.id);
		owner = draft ?? owner;
		const id = draft?.id ?? path;
		const needs = [...inherited, ...(siblingRefs.get(node.id) ?? node.dependsOn)];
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
			const protectedHow = draft?.id ? options.protectedInstructions?.get(draft.id) : undefined;
			const refinedHow = refinedDescriptions.get(node.id);
			const instructions =
				protectedHow ??
				(refinedHow !== undefined
					? `${node.goal}\n\n${node.description}`
					: (draft?.instructions ?? `${node.goal}\n\n${node.description}`));
			// The displayed method must be the same one the implementation agent receives.
			node.description = protectedHow ?? refinedHow ?? draft?.instructions ?? node.description;
			modules.push({
				...(draft ?? {}),
				id: moduleId,
				title: node.goal,
				purpose: draft?.purpose ?? node.goal,
				instructions,
				inputs: draft?.inputs ?? node.input,
				outputs: draft?.outputs ?? node.output,
				validation: leafCriteria(node.goal, draft, node.validation, node.output) ?? fallbackCriteria(node, draft),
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
					if (targets) return targets;
					const which = goalReferences.get(ref) === null ? "more than one goal" : "no goal or module id";
					throw new Error(
						`Module "${module.title}" (${module.id}) depends on "${ref}", which matches ${which} in the plan.`,
					);
				}),
			),
		];
	}
	return { modules: topoOrder(modules, "Plan has a dependency cycle"), tree };
}
