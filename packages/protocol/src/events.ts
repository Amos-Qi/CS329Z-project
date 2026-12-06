/**
 * The trace: an append-only list of TraceEvents. It is the single source of truth for both the
 * modular view and the log view, which both derive their state with reduceTrace().
 *
 * Every field and event added after the first recordings is optional or new-only: absent means "not
 * recorded" (the reducer's legacy classifiers in legacy.ts cover what older servers wrote as text).
 */

import type {
	Action,
	Attempt,
	AttemptCloseCause,
	AttemptEnd,
	AttemptStatus,
	BoundaryKind,
	Checkpoint,
	FileChange,
	HoldCause,
	Intervention,
	InvalidationCause,
	ModuleId,
	ModuleVersion,
	NoteDeliveryVia,
	NoteDropReason,
	PlanVersion,
	TestRun,
	ValidationResult,
} from "./model.ts";
import type { ModelUsage, PlanningPurpose, ProtocolInfo, RunSettings } from "./version.ts";

export interface RunInfo {
	runId: string;
	taskId: string;
	model: string;
	/** Seeded-failure variant id, if any. Hidden from participants in study mode. */
	variant?: string;
	workspace: string;
	/** TRACE_VERSION of the writer; absent = 1. */
	traceVersion?: number;
	/** Absent in traces recorded before this field: show "not recorded". */
	protocol?: ProtocolInfo;
	settings?: RunSettings;
}

export interface AuditReport {
	/** Raw tool executions that have no trace action. */
	missingActions: string[];
	/** Files changed between checkpoints that no edit/write action accounts for. */
	/** `patch`: the change's diff, for changes outside any module (from the final diff; absent in older traces). */
	unattributedChanges: { attemptId: string | null; path: string; patch?: string }[];
	assignedActions: number;
	unassignedActions: number;
	/**
	 * Calls the module gate refused (they never ran), counted in neither number above. Absent in older traces,
	 * whose `unassignedActions` still include them.
	 */
	blockedActions?: number;
}

/**
 * Why a run ended. done: every planned module finished; stopped: the overseer pressed Stop; shutdown: the host
 * ended it (server shutdown, interrupted recording, benchmark time limit); model_error: a model call failed
 * after pi's retries; exception: the host threw (e.g. a failed redo); incomplete_plan: the agent ended its
 * turn with planned modules unfinished (status "error").
 */
export type RunEndReason = "done" | "stopped" | "shutdown" | "model_error" | "exception" | "incomplete_plan";

/** Prefix of run_ended.error for an incomplete plan (also how older traces without `reason` are recognized). */
export const INCOMPLETE_PLAN_ERROR = "The agent stopped before completing the plan.";

/** The full incomplete-plan error text (the wording the server has written since #17; legacyIncomplete parses it). */
export function incompletePlanError(next: ModuleId): string {
	return `${INCOMPLETE_PLAN_ERROR} Next unfinished module: ${next}. Planned modules must be started and finished through the module tools.`;
}

/** How a goal repair ended: its plan was applied, it failed (the old plan stays), or the overseer stopped the run. */
export type GoalRepairOutcome = "applied" | "failed" | "stopped";

/** Why a module tool (plan_modules, start_module, finish_module) rejected a call. */
export type ModuleToolErrorCode =
	| "missing_criteria"
	| "missing_evidence"
	| "unknown_module"
	| "module_active"
	| "no_active_module"
	| "wrong_module"
	| "invalid_plan";

export type TraceEventBody =
	| { type: "run_started"; run: RunInfo; prompt: string }
	| { type: "plan_version"; plan: PlanVersion; modules: ModuleVersion[] }
	| { type: "module_version"; module: ModuleVersion }
	| { type: "attempt_started"; attempt: Attempt }
	| {
			type: "attempt_ended";
			attemptId: string;
			status: AttemptStatus;
			summary?: string;
			outputs?: string[];
			validation?: ValidationResult[];
			endCheckpoint?: string;
			fileChanges?: FileChange[];
			/** Closed without finish_module: why. Absent for finish_module and in older traces. */
			cause?: AttemptCloseCause;
			/** Protocol rules a finish broke but was accepted anyway. */
			protocolWarnings?: string[];
	  }
	| {
			type: "attempts_invalidated";
			attemptIds: string[];
			reason: string;
			/** Absent in older traces: classified from `reason` (legacyInvalidationCause). */
			cause?: InvalidationCause;
			/** goal_edit: the edit_goal intervention that caused it. */
			interventionId?: string;
			/** Commit of the before_redo / before_goal_repair checkpoint taken just before. */
			checkpoint?: string;
			/** End state of listed attempts that were still running. */
			ends?: AttemptEnd[];
	  }
	| { type: "action_started"; action: Action }
	| {
			type: "action_ended";
			actionId: string;
			isError: boolean;
			resultPreview?: string;
			fileChanges?: FileChange[];
			test?: TestRun;
	  }
	| { type: "assistant_text"; attemptId: string | null; text: string }
	| { type: "checkpoint"; checkpoint: Checkpoint }
	| {
			type: "boundary_paused";
			boundaryId: string;
			boundary: BoundaryKind;
			moduleId?: ModuleId;
			/** Set when the host held the run itself (no tool is waiting); absent in older traces. */
			cause?: HoldCause;
	  }
	| { type: "boundary_resumed"; boundaryId: string; decision: "continue" | "edit" | "revise" | "stop" }
	| { type: "intervention"; intervention: Intervention }
	/**
	 * A note or correction reached the agent. via: how (absent in older traces = "steer"); a boundary note counts once
	 * the resumed tool's result reaches the agent.
	 */
	| { type: "intervention_delivered"; interventionId: string; via?: NoteDeliveryVia }
	/** A queued note or correction that will never reach the agent (the run was stopped or ended first). */
	| { type: "intervention_dropped"; interventionId: string; reason: NoteDropReason }
	/** The goal repair an edit_goal intervention started has ended. */
	| {
			type: "goal_repair_ended";
			interventionId: string;
			outcome: GoalRepairOutcome;
			/** applied: the new plan version. */
			planVersion?: number;
			/** applied: the modules whose attempts were invalidated. */
			affected?: ModuleId[];
			error?: string;
	  }
	/** A planner run started: the BFS goal tree for plan_modules, or a goal repair. */
	| {
			type: "planning_started";
			/** "p1", "p2"… per extension instance. */
			planningId: string;
			kind: "plan" | "repair";
			/** plan: the plan_modules call (correlates with raw.jsonl). */
			toolCallId?: string;
			/** repair: the edited goal node id. */
			nodeId?: string;
			limits: { maxDepth: number; maxNodes: number };
	  }
	/** One planner model answer. */
	| {
			type: "planning_step";
			planningId: string;
			purpose: PlanningPurpose;
			/** BFS path of the node ("root", "root.2.1"); not a module id. Absent for repair-review. */
			path?: string;
			depth?: number;
			/** Clipped to 160 chars. */
			goal?: string;
			outcome: "leaf" | "split" | "review" | "invalid" | "error";
			/** split: how many children. */
			children?: number;
			/** invalid | error, clipped to 300 chars. */
			error?: string;
			/** Nodes assessed so far in this planning (seeded nodes included) and nodes still queued. */
			checked: number;
			pending: number;
			/** Absent when the call returned no response. */
			usage?: ModelUsage;
			/** provider/model of the call. */
			model?: string;
			durationMs: number;
	  }
	/** Exactly one per planning_started (unless the process died). */
	| {
			type: "planning_ended";
			planningId: string;
			status: "completed" | "failed" | "aborted";
			error?: string;
			checked: number;
			/** Model calls, rejected answers included. */
			calls: number;
			/** Sum over every model call of this planning, including any call that got no planning_step. */
			usage: ModelUsage;
			durationMs: number;
			/** The plan it produced. */
			planVersion?: number;
	  }
	/**
	 * A module tool rejected a call (module tools are not recorded as actions, so this is their only trace). A call
	 * pi refused before the tool ran (arguments that fail the schema) has no code; attemptId is the running attempt,
	 * except for plan_modules.
	 */
	| {
			type: "module_tool_error";
			tool: "plan_modules" | "start_module" | "finish_module";
			toolCallId: string;
			moduleId?: ModuleId;
			attemptId?: string;
			code?: ModuleToolErrorCode;
			/** Clipped to 500 chars. */
			message: string;
	  }
	| { type: "audit"; report: AuditReport }
	| {
			type: "run_ended";
			status: "completed" | "aborted" | "error";
			error?: string;
			/** Always set by new servers; absent in older traces (an incomplete plan is then recognized by its error). */
			reason?: RunEndReason;
			/** reason "incomplete_plan": the first unfinished module of the plan. */
			nextModule?: ModuleId;
			/** Human text from the host, e.g. "The server shut down (SIGTERM)". */
			detail?: string;
	  };

export type TraceEvent = TraceEventBody & {
	/** Position in the trace, starting at 0. */
	seq: number;
	/** Wall-clock milliseconds. */
	t: number;
};

export type TraceEventType = TraceEventBody["type"];
