import {
	type Attempt,
	type AttemptCloseCause,
	type AttemptEnd,
	type AttemptStatus,
	type Author,
	DEFAULT_KNOBS,
	type FileChange,
	type InvalidationCause,
	type ModuleEdit,
	type ModuleId,
	type ModuleSpec,
	type ModuleVersion,
	type PlanGoalNode,
	type PlanVersion,
	realCriteria,
	type TraceEventBody,
	type ValidationResult,
} from "@vcm/protocol";
import { findCycle, PlanAnswerError } from "./plan-validate.ts";

/**
 * A module or planner leaf without a done-when criterion (knob requireCriteria). A PlanAnswerError, so a planner
 * leaf answer that has none is asked again for its node; module tools record it as `missing_criteria`.
 */
export class MissingCriteriaError extends PlanAnswerError {
	override name = "MissingCriteriaError";
}

export interface PlannedModuleInput {
	id?: string;
	title: string;
	label?: string;
	purpose: string;
	instructions: string;
	inputs?: string[];
	outputs?: string[];
	dependsOn?: string[];
	validation?: string[];
	skills?: string[];
}

/** Accepts the tree builder's nodes; leaf module references may be ids or titles. */
export interface PlannedGoalInput {
	id?: string;
	goal: string;
	description?: string;
	input?: string[];
	output?: string[];
	moduleId?: string;
	children?: PlannedGoalInput[];
}

/** The size and depth a linked goal tree may have (the root has depth 0). */
export interface GoalTreeLimits {
	/** Nodes in the whole tree. Default: DEFAULT_KNOBS.maxNodes (200). */
	treeNodes?: number;
	/**
	 * Depth of the whole tree. Default: 2 × DEFAULT_KNOBS.maxDepth (16): a goal repair rebuilds an edited subtree
	 * with its own depth budget (its root at depth 0) under a node that is already deep in the tree.
	 */
	treeDepth?: number;
}

export interface ModuleStoreOptions extends GoalTreeLimits {
	/**
	 * Knob requireCriteria: plan() rejects a module whose validation is empty after placeholder filtering, unless
	 * it carries over its current criteria unchanged. Default false: a bare store accepts what it is given (the
	 * extension passes its knob, true by default).
	 */
	requireCriteria?: boolean;
}

function linkGoalTree(
	root: PlannedGoalInput,
	ids: string[],
	resolve: (ref: string) => string | undefined,
	limits: Required<GoalTreeLimits>,
): PlanGoalNode {
	const linked = new Set<string>();
	const nodeIds = new Set<string>();
	let count = 0;
	function visit(node: PlannedGoalInput, path: string, depth: number): PlanGoalNode {
		if (++count > limits.treeNodes || depth > limits.treeDepth)
			throw new Error("Goal tree exceeds the size or depth limit.");
		if (!node.goal.trim()) throw new Error("Every goal tree node needs a goal.");
		const id = node.id ?? path;
		if (nodeIds.has(id)) throw new Error(`Duplicate goal node id: ${id}`);
		nodeIds.add(id);
		const children = (node.children ?? []).map((child, i) => visit(child, `${path}.${i + 1}`, depth + 1));
		let moduleId: string | undefined;
		if (!children.length && !(depth === 0 && id === "root" && ids.length === 0 && !node.moduleId)) {
			moduleId = resolve(node.moduleId ?? node.goal);
			if (!moduleId || !ids.includes(moduleId)) throw new Error(`Unmatched goal tree leaf: ${node.goal}`);
			if (linked.has(moduleId)) throw new Error(`Module ${moduleId} appears more than once in the goal tree.`);
			linked.add(moduleId);
		} else if (node.moduleId) throw new Error("Parent goals group subgoals and cannot be executable modules.");
		return {
			id,
			goal: node.goal,
			description: node.description ?? "",
			input: [...(node.input ?? [])],
			output: [...(node.output ?? [])],
			moduleId,
			children,
		};
	}
	const tree = visit(root, "root", 0);
	if (linked.size !== ids.length) throw new Error("The goal tree must include every planned module exactly once.");
	return tree;
}

const SPEC_KEYS: (keyof ModuleSpec)[] = [
	"title",
	"label",
	"purpose",
	"instructions",
	"skills",
	"inputs",
	"outputs",
	"dependsOn",
	"validation",
];

function sameSpec(a: ModuleSpec, b: ModuleSpec): boolean {
	return SPEC_KEYS.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

/**
 * Authoritative module state for one run. Every mutation is emitted as a trace event, so the
 * trace can always be replayed into the same state with reduceTrace().
 */
export class ModuleStore {
	private versions = new Map<ModuleId, ModuleVersion[]>();
	private plans: PlanVersion[] = [];
	/** What the agent last proposed for each module in plan_modules (before the overseer's edits). */
	private proposals = new Map<ModuleId, ModuleSpec>();
	private attempts = new Map<string, Attempt>();
	private attemptOrder: string[] = [];
	private nextModule = 1;
	activeAttemptId: string | null = null;
	private emit: (event: TraceEventBody) => void;
	private readonly treeLimits: Required<GoalTreeLimits>;
	private readonly requireCriteria: boolean;

	constructor(emit: (event: TraceEventBody) => void, options: ModuleStoreOptions = {}) {
		this.emit = emit;
		this.treeLimits = {
			treeNodes: options.treeNodes ?? DEFAULT_KNOBS.maxNodes,
			treeDepth: options.treeDepth ?? 2 * DEFAULT_KNOBS.maxDepth,
		};
		this.requireCriteria = options.requireCriteria ?? false;
	}

	get planVersion(): number {
		return this.plans.at(-1)?.version ?? 0;
	}

	get currentPlan(): PlanVersion | undefined {
		return this.plans.at(-1);
	}

	latest(moduleId: ModuleId): ModuleVersion | undefined {
		return this.versions.get(moduleId)?.at(-1);
	}

	hasModule(moduleId: ModuleId): boolean {
		return this.versions.has(moduleId);
	}

	attempt(attemptId: string): Attempt | undefined {
		return this.attempts.get(attemptId);
	}

	get activeAttempt(): Attempt | undefined {
		return this.activeAttemptId ? this.attempts.get(this.activeAttemptId) : undefined;
	}

	/** Attempts still running, in start order (at most one in practice; a run end closes them all). */
	openAttempts(): Attempt[] {
		return this.attemptOrder.flatMap((id) => {
			const attempt = this.attempts.get(id);
			return attempt?.status === "running" ? [attempt] : [];
		});
	}

	/** Attempts that started after the given one, in order (for conservative invalidation). */
	attemptsAfter(attemptId: string): Attempt[] {
		const index = this.attemptOrder.indexOf(attemptId);
		if (index < 0) return [];
		return this.attemptOrder.slice(index + 1).flatMap((id) => this.attempts.get(id) ?? []);
	}

	/** First module in plan order whose latest live attempt has not completed. */
	nextUnfinishedModule(): ModuleId | undefined {
		return this.currentPlan?.moduleOrder.find((moduleId) => {
			const live = this.attemptOrder
				.map((id) => this.attempts.get(id))
				.filter((a) => a?.moduleId === moduleId && a.status !== "invalidated" && a.status !== "abandoned");
			return live.at(-1)?.status !== "completed";
		});
	}

	/**
	 * Creates a plan version; new or changed modules get new versions. Dependencies are module ids or titles
	 * (case-insensitive) of this plan's modules. A dependency on anything else (a module dropped from the plan
	 * included), on the module itself, or a dependency cycle throws before anything changes. With requireCriteria,
	 * so does a module without a done-when criterion (MissingCriteriaError), unless its criteria are the ones it
	 * already has (a goal repair or re-plan carries over a module the overseer left without criteria).
	 */
	plan(
		modules: PlannedModuleInput[],
		rationale: string | undefined,
		author: Author,
		goalTree?: PlannedGoalInput,
	): PlanVersion {
		const now = Date.now();
		const reserved = new Set([...this.versions.keys(), ...modules.flatMap((m) => (m.id ? [m.id] : []))]);
		// the counter advances only when the plan is accepted (no partial state on a rejection)
		let nextModule = this.nextModule;
		const ids = modules.map((m) => {
			if (m.id) return m.id;
			while (reserved.has(`M${nextModule}`)) nextModule++;
			const id = `M${nextModule++}`;
			reserved.add(id);
			return id;
		});
		if (new Set(ids).size !== ids.length) throw new Error("Each planned module needs a unique id.");
		if (this.requireCriteria)
			modules.forEach((input, i) => {
				const moduleId = ids[i] as string;
				const given = input.validation ?? [];
				const current = this.latest(moduleId)?.validation;
				if (current && JSON.stringify(current) === JSON.stringify(given)) return;
				if (!realCriteria(given, input.title))
					throw new MissingCriteriaError(`Module ${moduleId} ("${input.title}") has no done-when criteria.`);
			});
		const byTitle = new Map(modules.map((m, i) => [m.title.trim().toLowerCase(), ids[i]]));
		const resolveDep = (dep: string): string | undefined =>
			this.versions.has(dep) || ids.includes(dep) ? dep : byTitle.get(dep.trim().toLowerCase());
		const dependsOn = modules.map((input, i) => {
			const moduleId = ids[i] as string;
			return (input.dependsOn ?? []).map((dep) => {
				const resolved = ids.includes(dep) ? dep : byTitle.get(dep.trim().toLowerCase());
				if (!resolved)
					throw new Error(
						`Module ${moduleId} ("${input.title}") depends on unknown module "${dep}". Modules in this plan: ${ids.join(", ")}.`,
					);
				if (resolved === moduleId) throw new Error(`Module ${moduleId} ("${input.title}") lists itself in dependsOn.`);
				return resolved;
			});
		});
		const cycle = findCycle(ids.map((id, i) => ({ id, dependsOn: dependsOn[i] })));
		if (cycle) throw new Error(`The plan has a dependency cycle: ${cycle.join(" → ")}.`);
		// the dependencies each module ends with: an agent that repeats its own last proposal keeps the current
		// ones (see the merge below), but only while they name other modules of this plan without a cycle (a
		// goal repair's split modules may be gone again); otherwise the agent's checked ones
		const finalDeps = dependsOn.map((deps, i) => {
			const moduleId = ids[i] as string;
			const current = this.latest(moduleId)?.dependsOn;
			const proposed = this.proposals.get(moduleId)?.dependsOn;
			const repeated = author === "agent" && proposed && JSON.stringify(deps) === JSON.stringify(proposed);
			return repeated && current?.every((dep) => dep !== moduleId && ids.includes(dep)) ? current : deps;
		});
		for (let loop = findCycle(ids.map((id, i) => ({ id, dependsOn: finalDeps[i] }))); loop; ) {
			for (const id of loop) finalDeps[ids.indexOf(id)] = dependsOn[ids.indexOf(id)] as string[];
			loop = findCycle(ids.map((id, i) => ({ id, dependsOn: finalDeps[i] })));
		}
		const tree = goalTree
			? linkGoalTree(goalTree, ids, resolveDep, this.treeLimits)
			: JSON.stringify(this.currentPlan?.moduleOrder) === JSON.stringify(ids)
				? this.currentPlan?.tree
				: undefined;
		this.nextModule = nextModule;

		const changed: ModuleVersion[] = [];
		modules.forEach((input, i) => {
			const moduleId = ids[i] as string;
			const spec: ModuleSpec = {
				title: input.title,
				label: input.label?.trim() || undefined,
				purpose: input.purpose,
				instructions: input.instructions,
				skills: input.skills ?? [],
				inputs: input.inputs ?? [],
				outputs: input.outputs ?? [],
				dependsOn: dependsOn[i] as string[],
				validation: input.validation ?? [],
			};
			const previous = this.latest(moduleId);
			const proposed = this.proposals.get(moduleId);
			if (author === "agent" || !proposed) this.proposals.set(moduleId, { ...spec });
			if (previous && proposed && author === "agent") {
				// a field the agent repeats unchanged from its own last proposal keeps the current value, so a
				// re-plan never silently undoes the overseer's "Change Mk"
				const fields = spec as unknown as Record<string, unknown>;
				for (const key of SPEC_KEYS) {
					if (JSON.stringify(spec[key]) === JSON.stringify(proposed[key])) fields[key] = previous[key];
				}
				spec.dependsOn = finalDeps[i] as string[];
			}
			if (previous && sameSpec(previous, spec)) return;
			const version: ModuleVersion = {
				...spec,
				moduleId,
				version: (previous?.version ?? 0) + 1,
				author,
				reason: previous ? rationale : undefined,
				createdAt: now,
			};
			this.versions.set(moduleId, [...(this.versions.get(moduleId) ?? []), version]);
			changed.push(version);
		});

		const plan: PlanVersion = {
			version: this.planVersion + 1,
			moduleOrder: ids,
			author,
			rationale,
			tree,
			createdAt: now,
		};
		this.plans.push(plan);
		this.emit({ type: "plan_version", plan, modules: changed });
		return plan;
	}

	/**
	 * Re-issues an earlier plan's module order as a new plan version (used when a redo rewinds past a re-plan).
	 * The plan records its cause, `redo_restore` with the redone module (`moduleId`) when given.
	 */
	restorePlan(version: number, reason: string, moduleId?: ModuleId): PlanVersion | undefined {
		const earlier = this.plans.find((p) => p.version === version);
		if (!earlier || version === this.planVersion) return undefined;
		const plan: PlanVersion = {
			version: this.planVersion + 1,
			moduleOrder: [...earlier.moduleOrder],
			tree: earlier.tree,
			author: "user",
			rationale: reason,
			createdAt: Date.now(),
			cause: { kind: "redo_restore", ...(moduleId !== undefined && { moduleId }) },
		};
		this.plans.push(plan);
		this.emit({ type: "plan_version", plan, modules: [] });
		return plan;
	}

	/**
	 * Rewinding to `asOf` (a checkpoint's time): every module of the current plan whose definition the
	 * agent changed after that time gets a new version with the definition it had then (a later edit by
	 * the overseer is kept). Returns the versions created.
	 */
	restoreVersions(asOf: number, reason: string): ModuleVersion[] {
		const created: ModuleVersion[] = [];
		for (const moduleId of this.currentPlan?.moduleOrder ?? []) {
			const versions = this.versions.get(moduleId) ?? [];
			const latest = versions.at(-1);
			const then = versions.filter((v) => v.createdAt <= asOf).at(-1);
			if (!latest || !then || latest === then || latest.author !== "agent" || sameSpec(then, latest)) continue;
			const spec = Object.fromEntries(SPEC_KEYS.map((key) => [key, then[key]])) as unknown as ModuleSpec;
			const next: ModuleVersion = {
				...spec,
				moduleId,
				version: latest.version + 1,
				author: then.author,
				reason,
				createdAt: Date.now(),
			};
			versions.push(next);
			this.emit({ type: "module_version", module: next });
			created.push(next);
		}
		return created;
	}

	/** Whether applying `edit` would create a new version (it changes the module's definition). */
	changes(edit: ModuleEdit): boolean {
		const previous = this.latest(edit.moduleId);
		if (!previous) return false;
		const changes = Object.fromEntries(Object.entries(edit.changes).filter(([, v]) => v !== undefined));
		return !sameSpec(previous, { ...previous, ...changes });
	}

	/** Applies user edits as new module versions. Returns the versions created. */
	applyEdits(edits: ModuleEdit[]): ModuleVersion[] {
		const created: ModuleVersion[] = [];
		for (const edit of edits) {
			const previous = this.latest(edit.moduleId);
			if (!previous) continue;
			const next: ModuleVersion = {
				...previous,
				...Object.fromEntries(Object.entries(edit.changes).filter(([, v]) => v !== undefined)),
				version: previous.version + 1,
				author: "user",
				reason: edit.note,
				createdAt: Date.now(),
			};
			if (sameSpec(previous, next)) continue;
			this.versions.get(edit.moduleId)?.push(next);
			this.emit({ type: "module_version", module: next });
			created.push(next);
		}
		return created;
	}

	startAttempt(moduleId: ModuleId, startEntryId: string | null | undefined, startCheckpoint?: string): Attempt {
		const version = this.latest(moduleId);
		if (!version) throw new Error(`Unknown module ${moduleId}`);
		const n = this.attemptOrder.filter((id) => this.attempts.get(id)?.moduleId === moduleId).length + 1;
		const attempt: Attempt = {
			attemptId: `${moduleId}.${n}`,
			moduleId,
			moduleVersion: version.version,
			n,
			status: "running",
			startedAt: Date.now(),
			startEntryId,
			startCheckpoint,
		};
		this.attempts.set(attempt.attemptId, attempt);
		this.attemptOrder.push(attempt.attemptId);
		this.activeAttemptId = attempt.attemptId;
		// a copy: endAttempt and invalidate change the store's attempt, and the event must keep its start state
		this.emit({ type: "attempt_started", attempt: { ...attempt } });
		return attempt;
	}

	endAttempt(
		attemptId: string,
		result: {
			status: AttemptStatus;
			summary?: string;
			outputs?: string[];
			validation?: ValidationResult[];
			endCheckpoint?: string;
			fileChanges?: FileChange[];
			/** Closed without finish_module (status "abandoned"): why. Recorded as `closedBy`. */
			cause?: AttemptCloseCause;
			/** Protocol rules the finish broke but was accepted anyway (the finish-reject loop guard). */
			protocolWarnings?: string[];
		},
	): void {
		const attempt = this.attempts.get(attemptId);
		if (!attempt) return;
		const { cause, protocolWarnings, ...rest } = result;
		const ended = protocolWarnings?.length ? { ...rest, protocolWarnings } : rest;
		Object.assign(attempt, { ...ended, endedAt: Date.now() });
		if (cause) attempt.closedBy = cause;
		if (this.activeAttemptId === attemptId) this.activeAttemptId = null;
		this.emit({ type: "attempt_ended", attemptId, ...ended, ...(cause && { cause }) });
	}

	/**
	 * Invalidates the live (not invalidated, not abandoned) attempts of `moduleIds` (a goal repair's affected
	 * modules); `extra` as for invalidate().
	 */
	invalidateModules(moduleIds: ReadonlySet<string>, reason: string, extra: InvalidationExtra = {}): void {
		this.invalidate(
			this.attemptOrder.filter((id) => {
				const attempt = this.attempts.get(id);
				return (
					attempt &&
					moduleIds.has(attempt.moduleId) &&
					attempt.status !== "invalidated" &&
					attempt.status !== "abandoned"
				);
			}),
			reason,
			extra,
		);
	}

	/**
	 * Marks attempts invalidated (a redo discarded them, or a goal repair recomputes them) and emits one
	 * attempts_invalidated with `extra`'s cause, intervention and checkpoint. `extra.ends` gives the end state of
	 * an attempt that was cut off while it ran: it applies only to listed attempts without an end checkpoint (an
	 * attempt that ended keeps its own end state, D7), and only the applied ones are emitted.
	 */
	invalidate(attemptIds: string[], reason: string, extra: InvalidationExtra = {}): void {
		if (attemptIds.length === 0) return;
		const ends: AttemptEnd[] = [];
		const now = Date.now();
		for (const end of extra.ends ?? []) {
			const attempt = this.attempts.get(end.attemptId);
			if (!attempt || attempt.endCheckpoint || !attemptIds.includes(end.attemptId)) continue;
			Object.assign(attempt, { endCheckpoint: end.endCheckpoint, fileChanges: end.fileChanges, endedAt: now });
			ends.push(end);
		}
		for (const id of attemptIds) {
			const attempt = this.attempts.get(id);
			if (attempt) attempt.status = "invalidated";
			if (this.activeAttemptId === id) this.activeAttemptId = null;
		}
		this.emit({
			type: "attempts_invalidated",
			attemptIds,
			reason,
			...(extra.cause && { cause: extra.cause }),
			...(extra.interventionId && { interventionId: extra.interventionId }),
			...(extra.checkpoint && { checkpoint: extra.checkpoint }),
			...(ends.length > 0 && { ends }),
		});
	}
}

/** What a redo or a goal repair adds to its attempts_invalidated. Every field is optional (older callers pass none). */
export interface InvalidationExtra {
	/** Why: a redo (the workspace is restored) or a goal edit (the files stay). */
	cause?: InvalidationCause;
	/** goal_edit: the edit_goal intervention that caused it. */
	interventionId?: string;
	/** Commit of the before_redo / before_goal_repair checkpoint taken just before. */
	checkpoint?: string;
	/** End states of attempts cut off while they ran (applied to listed attempts without an end checkpoint). */
	ends?: AttemptEnd[];
}

export function formatModule(version: ModuleVersion): string {
	const list = (items: string[]) => (items.length ? items.map((i) => `  - ${i}`).join("\n") : "  (none)");
	return [
		`${version.moduleId}: ${version.title}  [instructions v${version.version}${version.author === "user" ? ", edited by the overseer" : ""}]`,
		`Purpose: ${version.purpose}`,
		`Instructions:\n${version.instructions}`,
		`Inputs:\n${list(version.inputs)}`,
		`Outputs:\n${list(version.outputs)}`,
		`Depends on: ${version.dependsOn.length ? version.dependsOn.join(", ") : "(none)"}`,
		`Validation criteria:\n${list(version.validation)}`,
		version.author === "user" && version.reason ? `Overseer note: ${version.reason}` : undefined,
	]
		.filter(Boolean)
		.join("\n");
}
