/**
 * Module data model. See docs/design.md §4.
 *
 * Identity (Module.id) is stable; definitions are versioned (ModuleVersion); executions are
 * separate records (Attempt). The graph shows the latest plan; the timeline shows attempts.
 */

export type ModuleId = string;
/**
 * Who wrote a plan or module version. repair: written by the goal-repair planner after the overseer changed a
 * goal (the plan's `cause` names the goal). Older readers treat any value other than "user" like "agent".
 */
export type Author = "agent" | "user" | "repair";

/** The fields an agent (or user) writes when defining a module. */
export interface ModuleSpec {
	title: string;
	/** One or two words for the plan overview (the Metro line), e.g. "Rounding". */
	label?: string;
	purpose: string;
	instructions: string;
	/** Optional pi skill names this module relies on. */
	skills: string[];
	inputs: string[];
	outputs: string[];
	/** Declared prerequisites. Recorded file dependencies are derived separately. */
	dependsOn: ModuleId[];
	/** Criteria the module's result is checked against. */
	validation: string[];
}

export interface ModuleVersion extends ModuleSpec {
	moduleId: ModuleId;
	version: number;
	author: Author;
	/** Why this version exists (re-plan rationale, user edit note). */
	reason?: string;
	createdAt: number;
}

/** Goal decomposition; only leaves refer to executable modules. */
export interface PlanGoalNode {
	id: string;
	goal: string;
	description: string;
	input: string[];
	output: string[];
	moduleId?: ModuleId;
	children: PlanGoalNode[];
}

/**
 * Why a plan not written by the agent exists. goal_edit: the goal repair after the overseer changed goal
 * `nodeId` (interventionId: the edit_goal intervention, when the server recorded one); redo_restore: a redo
 * re-issued the plan from before `moduleId`.
 */
export type PlanCause =
	| { kind: "goal_edit"; nodeId: string; interventionId?: string }
	| { kind: "redo_restore"; moduleId?: string };

export interface PlanVersion {
	version: number;
	/** Module ids in intended execution order. Modules absent here are dropped from the plan. */
	moduleOrder: ModuleId[];
	author: Author;
	rationale?: string;
	/** Optional for compatibility with traces recorded before hierarchical plans. */
	tree?: PlanGoalNode;
	createdAt: number;
	/**
	 * Absent on agent plans and in traces recorded before this field; the reducer fills it for older
	 * user-authored plans from their rationale (legacyPlanCause).
	 */
	cause?: PlanCause;
}

export type AttemptStatus = "running" | "completed" | "failed" | "invalidated" | "abandoned";

/**
 * Why an attempt ended without finish_module (attempt_ended.status "abandoned"): the overseer stopped the run,
 * the server shut down, the run hit an error, the agent ended its turn with the module open, or a goal
 * repair interrupted it.
 */
export type AttemptCloseCause = "stop" | "shutdown" | "error" | "unfinished" | "goal_revision";

/** Why attempts were invalidated: a redo (the workspace was restored) or a goal edit (the files stay). */
export type InvalidationCause = "redo" | "goal_edit";

/** The end state of an attempt cut off while it ran (it gets no attempt_ended): attempts_invalidated.ends. */
export interface AttemptEnd {
	attemptId: string;
	endCheckpoint: string;
	fileChanges?: FileChange[];
}

export interface ValidationResult {
	criterion: string;
	met: boolean | null;
	evidence?: string;
}

export interface Attempt {
	attemptId: string;
	moduleId: ModuleId;
	moduleVersion: number;
	/** 1-based attempt number for this module. */
	n: number;
	status: AttemptStatus;
	startedAt: number;
	endedAt?: number;
	/** pi session entry to rewind to in order to redo this attempt (parent of the start_module call). */
	startEntryId?: string | null;
	startCheckpoint?: string;
	endCheckpoint?: string;
	summary?: string;
	outputs?: string[];
	validation?: ValidationResult[];
	/** Files changed between this attempt's start and end checkpoints. */
	fileChanges?: FileChange[];
	/** Why it was invalidated/abandoned. */
	statusReason?: string;
	/** Set when it was closed without finish_module; absent in older traces and for finish_module ends. */
	closedBy?: AttemptCloseCause;
	/** Set by the reducer from attempts_invalidated (older traces: classified from the reason). */
	invalidatedBy?: InvalidationCause;
	/** Protocol rules the finish broke but was accepted anyway (e.g. missing evidence after the reject limit). */
	protocolWarnings?: string[];
}

export interface FileChange {
	path: string;
	/** edit/write: from that tool call. diff: from comparing two checkpoints (may include bash changes). */
	kind: "edit" | "write" | "diff";
	/** Unified diff when available. */
	patch?: string;
}

export interface TestRun {
	command: string;
	passed?: number;
	failed?: number;
	errors?: number;
	exitCode?: number;
	ok: boolean;
}

export interface Action {
	/** pi toolCallId. */
	actionId: string;
	attemptId: string | null;
	tool: string;
	args: Record<string, unknown>;
	startedAt: number;
	endedAt?: number;
	isError?: boolean;
	/** A bash command matching the task's test pattern (set at the start, before the result is parsed). */
	isTest?: boolean;
	/**
	 * "host": pi rejected the call before any extension hook ran (e.g. invalid arguments), so the host
	 * recorded it from pi's raw events. Omitted for actions the extension captured.
	 */
	source?: "host";
	resultPreview?: string;
	fileChanges?: FileChange[];
	test?: TestRun;
	/** The module gate refused this call; it did not run (older traces: classified from the host's error text). */
	blocked?: BlockKind;
}

/** Why the module gate refused a call (the call never ran). */
export type BlockKind = "no_module" | "plan_required" | "plan_first" | "halted";

export type BoundaryKind = "after_plan" | "before_start" | "after_finish";

/** Why the host held the run itself (no agent tool is waiting): the review after a goal repair. */
export type HoldCause = "goal_repair" | "goal_repair_failed";

/** What a checkpoint was taken for. Absent: "boundary" (every checkpoint in older traces). */
export type CheckpointKind = "boundary" | "run_end" | "before_redo" | "before_goal_repair";

export interface Checkpoint {
	checkpointId: string;
	commit: string;
	/** The module boundary it was taken at: set for kind "boundary" only. */
	boundary?: BoundaryKind;
	/** Absent: "boundary" (boundary checkpoints stay byte-identical to older traces). */
	kind?: CheckpointKind;
	/**
	 * boundary: the attempt it belongs to; run_end: the attempt it closed (if any); before_redo: the attempt
	 * the redo rewinds to; before_goal_repair: the attempt it interrupted (if any).
	 */
	attemptId?: string;
	/** pi session entry at that moment. */
	sessionEntryId?: string | null;
	planVersion: number;
	createdAt: number;
}

export const checkpointKind = (cp: Checkpoint): CheckpointKind => cp.kind ?? "boundary";

export type DependencyKind = "declared" | "recorded" | "inferred";

export interface Dependency {
	from: ModuleId;
	to: ModuleId;
	kind: DependencyKind;
	/** E.g. the file that links two modules for a recorded dependency. */
	label?: string;
}

/**
 * pause/resume arm and disarm "pause at the next boundary". note = note to the agent (whole run);
 * correct = a correction for the running module. Both are steered as vcm-overseer custom messages; each is
 * delivered (deliveredVia steer|boundary|prompt) or dropped (intervention_dropped). edit_goal = the overseer
 * changed a goal's contract (recorded when the repair starts).
 */
export type InterventionKind =
	| "pause"
	| "resume"
	| "edit_instructions"
	| "edit_goal"
	| "note"
	| "correct"
	| "revise"
	| "stop";

/** A goal's contract as the overseer edits it. */
export interface GoalContract {
	goal: string;
	description: string;
	input: string[];
	output: string[];
}

/** How a note or correction reached the agent: steered mid-turn, with a boundary's result, or in the next prompt. */
export type NoteDeliveryVia = "steer" | "boundary" | "prompt";

/** Why a queued note or correction will never reach the agent. */
export type NoteDropReason = "stop" | "run_ended";

export interface Intervention {
	interventionId: string;
	kind: InterventionKind;
	moduleId?: ModuleId;
	attemptId?: string;
	note?: string;
	at: number;
	/** edit_goal: the goal node, the plan version the edit was made against, and the contract before and after. */
	goal?: { nodeId: string; planVersion: number; before: GoalContract; after: GoalContract };
	/** Set when a steered note or correction reached the agent (intervention_delivered). */
	deliveredAt?: number;
	/** How it was delivered (the reducer sets "steer" for older traces). */
	deliveredVia?: NoteDeliveryVia;
	/** Set when a queued note or correction was dropped (intervention_dropped). */
	droppedAt?: number;
	dropReason?: NoteDropReason;
}
