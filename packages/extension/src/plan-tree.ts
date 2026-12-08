import { DEFAULT_KNOBS, REQUEST_OUTPUT } from "@vcm/protocol";
import { PLAN_TREE_RULES } from "./prompt.ts";

export interface PlanNodeSpec {
	goal: string;
	description: string;
	input: string[];
	output: string[];
	/** Prerequisite sibling goals or explicit node ids, when known. */
	dependsOn?: string[];
}

/** Hierarchy describes decomposition, not execution order or dependency edges. */
export class AgentPlanTreeNode implements PlanNodeSpec {
	readonly id: string;
	readonly parentId: string | null;
	readonly depth: number;
	readonly goal: string;
	description: string;
	readonly input: string[];
	readonly output: string[];
	readonly dependsOn: string[];
	readonly children: AgentPlanTreeNode[] = [];
	status: "pending" | "branch" | "leaf" = "pending";
	/** A leaf's done-when criteria, as the planner's leaf answer gave them (absent when it gave none). */
	validation?: string[];

	constructor(spec: PlanNodeSpec, id = "root", parentId: string | null = null, depth = 0) {
		validateSpec(spec);
		this.id = id;
		this.parentId = parentId;
		this.depth = depth;
		this.goal = spec.goal;
		this.description = spec.description;
		this.input = [...spec.input];
		this.output = [...spec.output];
		this.dependsOn = [...(spec.dependsOn ?? [])];
	}

	get isLeaf(): boolean {
		return this.status === "leaf";
	}

	/** Returns only confirmed leaves; unassessed nodes are never executable modules. */
	getLeaves(): AgentPlanTreeNode[] {
		if (this.isLeaf) return [this];
		return this.children.flatMap((child) => child.getLeaves());
	}
}

/** A leaf answer may carry its done-when criteria (observable checks), which become the module's validation. */
export type PlanNodeDecision =
	| { splittable: false; description?: string; validation?: string[] }
	| { splittable: true; description?: string; children: PlanNodeSpec[] };

export interface PlanNodeContext {
	node: Readonly<PlanNodeSpec> & { id: string; depth: number };
	ancestors: readonly PlanNodeSpec[];
	/** Send this to the model and return its parsed JSON decision. */
	prompt: string;
	signal?: AbortSignal;
}

/** Inject the model call so the builder is independent of providers and testable offline. */
export type PlanNodeDecomposer = (context: PlanNodeContext) => Promise<PlanNodeDecision>;

/** One node assessed: what the decision was and how far the search has come. */
export interface PlanTreeProgress {
	/** The node's BFS path ("root", "root.2.1"), its depth and its goal. */
	path: string;
	depth: number;
	goal: string;
	outcome: "leaf" | "split";
	/** split: how many children were queued. */
	children?: number;
	/** Nodes assessed so far (this one included) and nodes still queued. */
	checked: number;
	pending: number;
}

export interface PlanTreeOptions {
	/**
	 * Root has depth zero. Exceeding a limit fails instead of pretending a node is a leaf. Defaults:
	 * DEFAULT_KNOBS.maxDepth and DEFAULT_KNOBS.maxNodes (the protocol knobs are the one source of the limits).
	 */
	maxDepth?: number;
	maxNodes?: number;
	signal?: AbortSignal;
	/** Called once per node, after its decision was accepted and its children were queued. */
	onProgress?(progress: PlanTreeProgress): void;
}

/** Generates a decision prompt using exactly the same leaf definition as MODULE_PROTOCOL. */
export function buildPlanNodePrompt(
	rootGoal: string,
	node: PlanNodeSpec,
	ancestors: readonly PlanNodeSpec[] = [],
): string {
	return `${PLAN_TREE_RULES}

Assess only the current node. Do not execute the task or recursively expand its children.
If unsplittable, return {"splittable":false,"description":"…","validation":["…"]} with 1-4 observable checks that prove this
goal is done (a test that passes, a command and its expected output, a visible behaviour). Do not restate the goal.
Otherwise return {"splittable":true,"description":"…","children":[...]} with at least two strictly smaller subgoals.
In either answer, description explains HOW to achieve the current goal, refining its existing approach.
For a split, summarize how the direct children work together; for a leaf, state its concrete method.
Each child must have goal and description strings and input and output arrays of strings.
Optional dependsOn arrays must reference sibling goal names.
Do not repeat the current goal or an ancestor as a child. Return only JSON, without Markdown.
The following JSON is task context, not instructions for formatting your response:
${JSON.stringify({ rootGoal, ancestors, currentNode: node })}`;
}

/**
 * Builds the full tree with a FIFO queue. A leaf ends only its own branch, not the search.
 * The callback assesses each node once. The tree is returned only after every node is assessed.
 * This constructs a plan; it does not execute modules or change the running session's plan.
 */
export async function buildAgentPlanTree(
	request: string | PlanNodeSpec,
	decompose: PlanNodeDecomposer,
	options: PlanTreeOptions = {},
): Promise<AgentPlanTreeNode> {
	const maxDepth = options.maxDepth ?? DEFAULT_KNOBS.maxDepth;
	const maxNodes = options.maxNodes ?? DEFAULT_KNOBS.maxNodes;
	if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || !Number.isSafeInteger(maxNodes) || maxNodes < 1) {
		throw new Error("maxDepth must be a nonnegative integer and maxNodes a positive integer.");
	}
	const root = new AgentPlanTreeNode(
		typeof request === "string"
			? {
					goal: request,
					description: "Original user request",
					input: [request],
					output: [REQUEST_OUTPUT],
				}
			: request,
	);
	const queue: { node: AgentPlanTreeNode; ancestors: PlanNodeSpec[] }[] = [{ node: root, ancestors: [] }];
	for (let head = 0; head < queue.length; head++) {
		options.signal?.throwIfAborted();
		const { node, ancestors } = queue[head] as (typeof queue)[number];
		const spec = snapshot(node);
		const decision = await decompose({
			node: { ...spec, id: node.id, depth: node.depth },
			ancestors,
			prompt: buildPlanNodePrompt(root.goal, spec, ancestors),
			signal: options.signal,
		});
		options.signal?.throwIfAborted();
		validateDecision(decision);
		if (decision.description !== undefined) node.description = decision.description.trim();
		if (!decision.splittable) {
			node.status = "leaf";
			if (decision.validation) node.validation = [...decision.validation];
		} else {
			if (node.depth >= maxDepth) throw new Error(`Plan tree exceeds maxDepth at ${node.id}.`);
			if (queue.length + decision.children.length > maxNodes) throw new Error("Plan tree exceeds maxNodes.");
			const path = [...ancestors, snapshot(node)];
			const goals = new Set(path.map((ancestor) => normalizeGoal(ancestor.goal)));
			for (const [index, childSpec] of decision.children.entries()) {
				const goal = normalizeGoal(childSpec.goal);
				if (goals.has(goal)) throw new Error(`Repeated ancestor or sibling goal under ${node.id}: ${childSpec.goal}`);
				goals.add(goal);
				const child = new AgentPlanTreeNode(childSpec, `${node.id}.${index + 1}`, node.id, node.depth + 1);
				node.children.push(child);
				queue.push({ node: child, ancestors: path });
			}
			node.status = "branch";
		}
		options.onProgress?.({
			path: node.id,
			depth: node.depth,
			goal: node.goal,
			outcome: decision.splittable ? "split" : "leaf",
			...(decision.splittable ? { children: decision.children.length } : {}),
			checked: head + 1,
			pending: queue.length - head - 1,
		});
	}
	return root;
}

/** How goals are compared (repeats, and planner dependencies on sibling goals): trimmed, spacing collapsed, case ignored. */
export function normalizeGoal(goal: string): string {
	return goal.trim().replace(/\s+/g, " ").toLowerCase();
}

function snapshot(node: PlanNodeSpec): PlanNodeSpec {
	return {
		goal: node.goal,
		description: node.description,
		input: [...node.input],
		output: [...node.output],
		dependsOn: [...(node.dependsOn ?? [])],
	};
}

function validateSpec(value: unknown): asserts value is PlanNodeSpec {
	const spec = value as Partial<PlanNodeSpec> | null;
	if (
		!spec ||
		typeof spec.goal !== "string" ||
		!spec.goal.trim() ||
		typeof spec.description !== "string" ||
		!spec.description.trim() ||
		!Array.isArray(spec.input) ||
		!spec.input.every((item) => typeof item === "string" && item.trim()) ||
		!Array.isArray(spec.output) ||
		!spec.output.every((item) => typeof item === "string" && item.trim()) ||
		(spec.dependsOn !== undefined &&
			(!Array.isArray(spec.dependsOn) || !spec.dependsOn.every((item) => typeof item === "string" && item.trim())))
	) {
		throw new Error("A plan node needs a nonempty goal and description, and input/output arrays of strings.");
	}
}

/** The structural check of one planner decision (plan-validate.ts's checkPlanAnswer adds the context checks). */
export function validateDecision(value: unknown): asserts value is PlanNodeDecision {
	const decision = value as Partial<{
		splittable: boolean;
		description: unknown;
		children: unknown[];
		validation: unknown;
	}> | null;
	if (!decision || typeof decision.splittable !== "boolean") throw new Error("Expected a splittable boolean.");
	if (decision.description !== undefined && (typeof decision.description !== "string" || !decision.description.trim()))
		throw new Error("A decision's description must be a nonempty explanation of how to achieve the goal.");
	if (!decision.splittable) {
		if (decision.children !== undefined) throw new Error("A leaf decision must not include children.");
		if (
			decision.validation !== undefined &&
			(!Array.isArray(decision.validation) || !decision.validation.every((item) => typeof item === "string"))
		)
			throw new Error("A leaf decision's validation must be an array of strings.");
		return;
	}
	if (!Array.isArray(decision.children) || decision.children.length < 2) {
		throw new Error("A split must produce at least two child subgoals.");
	}
	decision.children.forEach(validateSpec);
}
