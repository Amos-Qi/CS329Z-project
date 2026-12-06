/**
 * Exact texts the extension and server write, and classifiers for traces recorded before the structured
 * fields existed (between the #17 merge and the servers that emit `cause`, `reason`, `blocked`…).
 *
 * Each classifier keys on a constant string the code writes, never on model text, so the texts below are a
 * contract: change them only here (the extension and server build them with these helpers), and the tests
 * pin them. Pre-#17 traces contain none of these situations, so the classifiers never fire on them.
 */

import { INCOMPLETE_PLAN_ERROR } from "./events.ts";
import type {
	AttemptCloseCause,
	AttemptStatus,
	BlockKind,
	Intervention,
	InvalidationCause,
	ModuleId,
	ModuleVersion,
	PlanCause,
	PlanVersion,
} from "./model.ts";

/**
 * The start of each module-gate refusal text (the call never ran). A prefix, so a parametric wording
 * after it (e.g. "needs more than N tool calls") keeps classifying.
 */
export const GATE_TEXT: Readonly<Record<BlockKind, string>> = Object.freeze({
	no_module: "[modules] Blocked: no module is active.",
	plan_required: "[modules] This request needs",
	plan_first: "[modules] Call plan_modules before implementation",
	halted: "[modules] Not run: the overseer stopped the run",
});

const BLOCK_KINDS = Object.keys(GATE_TEXT) as BlockKind[];

/** The kind of gate refusal a tool result starts with, if it is one. */
export function blockKindOf(preview: string | undefined): BlockKind | undefined {
	if (!preview) return undefined;
	return BLOCK_KINDS.find((kind) => preview.startsWith(GATE_TEXT[kind]));
}

// ---- texts the goal repair and the redo write (built here so readers can recognize them) ---------

/** The rationale of the plan a goal repair produced. */
export const goalRepairRationale = (nodeId: string): string =>
	`Goal ${nodeId} contract revised; related workflow adapted`;

/** The reason on the attempts_invalidated a goal repair emits. */
export const goalRepairInvalidation = (nodeId: string): string => `Goal ${nodeId} changed; recompute affected results`;

/** The note of the post-success edit_instructions intervention older servers wrote after a goal repair. */
export const legacyGoalEditNote = (nodeId: string): string =>
	`Goal ${nodeId} contract revised; related workflow repaired`;

/** The rationale of the plan a redo restored (re-issued from before the redone module). */
export const redoRestoreRationale = (moduleId: ModuleId): string => `Restored the plan from before ${moduleId}`;

/** The reason on the attempts_invalidated a redo emits. */
export const redoInvalidation = (moduleId: ModuleId): string => `The overseer revised ${moduleId}`;

/** The summary of an attempt a goal repair interrupted (attempt_ended status "abandoned"). */
export const GOAL_REVISION_SUMMARY = "Interrupted for goal revision";

const GOAL_PLAN = /^Goal (\S+) contract revised/;
const RESTORE_PLAN = /^Restored the plan from before (\S+)/;
const GOAL_INVALIDATION = /^Goal (\S+) changed; recompute affected results$/;
const NEXT_MODULE = /Next unfinished module: (\S+)\./;

// ---- classifiers --------------------------------------------------------------------------------

/**
 * Why a plan without a recorded `cause` exists. Only user-authored plans have one: a goal repair (it carries
 * module versions, or its rationale says so; `store.plan(…, "user")` was only called by the goal repair) or a
 * redo's restore (always `modules: []`). `nodeId` is "" when a repair plan's rationale does not name it.
 */
export function legacyPlanCause(
	plan: Pick<PlanVersion, "author" | "rationale">,
	modules: readonly ModuleVersion[],
): PlanCause | undefined {
	if (plan.author !== "user") return undefined;
	const rationale = plan.rationale ?? "";
	const restored = RESTORE_PLAN.exec(rationale);
	if (restored) return { kind: "redo_restore", moduleId: restored[1] };
	const goal = GOAL_PLAN.exec(rationale);
	if (goal || modules.length > 0) return { kind: "goal_edit", nodeId: goal?.[1] ?? "" };
	return undefined;
}

/** attempts_invalidated without a cause: a goal repair's reason, otherwise a redo ("The overseer revised Mk"). */
export function legacyInvalidationCause(reason: string): InvalidationCause {
	return GOAL_INVALIDATION.test(reason) ? "goal_edit" : "redo";
}

/** The post-success goal intervention of older servers (an edit_instructions with the goal's id and fixed note). */
export function legacyGoalEdit(i: Pick<Intervention, "kind" | "moduleId" | "note">): { nodeId: string } | undefined {
	return i.kind === "edit_instructions" && i.moduleId && i.note === legacyGoalEditNote(i.moduleId)
		? { nodeId: i.moduleId }
		: undefined;
}

/** run_ended.error of an incomplete plan (status "error"), with the next unfinished module when it names one. */
export function legacyIncomplete(error: string | undefined): { next?: ModuleId } | undefined {
	if (!error?.startsWith(INCOMPLETE_PLAN_ERROR)) return undefined;
	const next = NEXT_MODULE.exec(error.slice(INCOMPLETE_PLAN_ERROR.length))?.[1];
	return next ? { next } : {};
}

/** attempt_ended without a cause: older servers closed an attempt only for a failed goal repair. */
export function legacyCloseCause(status: AttemptStatus, summary: string | undefined): AttemptCloseCause | undefined {
	return status === "abandoned" && summary === GOAL_REVISION_SUMMARY ? "goal_revision" : undefined;
}
