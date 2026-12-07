/**
 * buildPanel(): the panel's view model. It turns one RunState (plus the trace it came from) into
 * plain data shaped like the mockup's `DATA`/`mod()`/`events()` (design/mockups/panel.html), so the
 * components port 1:1 and never re-derive anything. Pure: same input, same output; no React, no DOM.
 *
 * Every status, flag and boundary comes from the shared derivations in @vcm/protocol (derive.ts),
 * which keeps the modular view and the log view equivalent (docs/design.md §6.3).
 */

import {
	type Action,
	type Attempt,
	type AttemptCloseCause,
	type AttemptStatus,
	actionPath,
	actionsOf,
	activePlanning,
	attemptCriteria,
	attemptEvidence,
	attemptsOf,
	type BenchmarkInfo,
	type BlockKind,
	type BoundaryKind,
	type CriterionStatus,
	computeFlags,
	criteria,
	currentAction,
	currentAttempt,
	type Decision,
	type DisplayStatus,
	decision,
	diffStats,
	discarded,
	displayStatus,
	endedInAttempt,
	type Flag,
	fileStats,
	type Intervention,
	type InterventionKind,
	type InvalidationCause,
	interruptedTest,
	isBlocked,
	isIncompletePlan,
	isLive,
	isTest,
	lastEnded,
	legacyGoalEdit,
	legacyIncomplete,
	legacyInvalidationCause,
	legacyPlanCause,
	type ModelUsage,
	type ModuleId,
	type ModuleToolErrorCode,
	type ModuleVersion,
	type NoteDropReason,
	neverFinished,
	nextModule,
	normalizePath,
	noteDelivery,
	openGoalRepair,
	type PlanCause,
	type PlanGoalNode,
	type PlanningRun,
	type PlanVersion,
	pauseSlot,
	planModules,
	queuedNotes,
	type RunControlState,
	type RunState,
	type RunStatus,
	type Slot,
	shortLabel,
	stoppedByYou,
	type TraceEvent,
} from "@vcm/protocol";
import type { IconName } from "../ui/icons.tsx";
import {
	type CodeLine,
	capLines,
	clock,
	commandName,
	firstLine,
	joinAnd,
	lineCount,
	newFileLines,
	oneLine,
	outputLines,
	parsePatch,
	plural,
	textLines,
} from "./format.ts";
import {
	CHANGE_WORDS,
	type ChangeCount,
	type ChangeMark,
	changeWords,
	type GoalChangeView,
	goalChanges,
	goalTarget,
	type PlanChanges,
	planChanges,
	rerunWords,
} from "./goal-change.ts";

// ---- ids, statuses and labels ----------------------------------------------------------------

/** Id of the "before plan" station (actions outside any module). Never a real module id. */
export const PRE = "pre";

/** A selectable station: `PRE` or a module id. */
export type SelId = ModuleId;

/** A station's status: a module's display status, or `pre` for the before-plan station. */
export type StationStatus = DisplayStatus | "pre";

/** Every shape `<Glyph>` can draw: station statuses plus `waiting` (held diamond) and `end` (run terminus). */
export type GlyphStatus = StationStatus | "waiting" | "end";

/** Screen-reader / tooltip names of each status shape (the mockup's STATUS_LABEL, plus `end`). */
export const STATUS_LABEL: Record<GlyphStatus, string> = {
	verified: "Done, verified by tests",
	unverified: "Done, unverified (no passing test after last edit)",
	working: "Working",
	waiting: "Waiting for you",
	pending: "Not started",
	failed: "Failed",
	replaced: "Replaced by redo",
	stopped: "Stopped",
	pre: "Before plan",
	end: "Finished",
};

/** A station a redo panel would replace (the preview's `replaced`; STATUS_LABEL.replaced is a redo that happened). */
export const REDO_PREVIEW_LABEL = "Will be replaced by redo";

/**
 * The status words of a module whose work a goal change invalidated (ModView.replacedBy `goal_edit`): it draws
 * the replaced shape, but nothing was rewound (its files stay) and it runs again.
 */
export const GOAL_EDIT_LABEL = "Runs again after your goal change";

/**
 * The status words of a module whose work a goal change set aside and that the repaired plan no longer has (the
 * repair re-planned its goal under other modules): its files stay, but it does not run again.
 */
export const GOAL_DROP_LABEL = "Dropped after your goal change";

/** Who wrote an instruction version: you, the agent, or the goal repair after you changed a goal (X3). */
export type VersionBy = "agent" | "you" | "repair";

const BY_WORDS: Record<VersionBy, string> = { you: "you", agent: "agent", repair: "goal repair" };
const BY_ICON: Record<VersionBy, IconName> = { you: "user", agent: "bot", repair: "target" };

/** `you` / `agent` / `goal repair`, for `· by …` lines. */
export function byWords(by: VersionBy): string {
	return BY_WORDS[by];
}

/** The icon of who wrote a version: `user` / `bot` / `target`. */
export function byIcon(by: VersionBy): IconName {
	return BY_ICON[by];
}

/** STATUS_LABEL for a shown status: the preview wording when only an open redo panel makes it `replaced`. */
export function shownLabel(real: StationStatus, shown: StationStatus): string {
	return shown === "replaced" && real !== "replaced" ? REDO_PREVIEW_LABEL : STATUS_LABEL[shown];
}

/** Short phrase for "what happened" on the decision card: `M3` + `done, no passing test`. */
export const STATUS_PHRASE: Record<StationStatus, string> = {
	verified: "done, tests pass",
	unverified: "done, no passing test",
	working: "working",
	pending: "not started",
	failed: "failed",
	replaced: "replaced",
	stopped: "stopped",
	pre: "before plan",
};

/** Longer twin of STATUS_PHRASE for aria labels: `M3 done, no passing test after its last edit`. */
const STATUS_SENTENCE: Record<StationStatus, string> = {
	...STATUS_PHRASE,
	verified: "done, verified by tests",
	unverified: "done, no passing test after its last edit",
};

/**
 * The status words of a module the agent left open (neverFinished): it draws the unverified shape, but it
 * is not done, so its label does not say "Done".
 */
export const NEVER_FINISHED_LABEL = "Never finished (no finish_module)";

/**
 * The status words of a goal that rolls up `leaves` (rollUpStatus gives `status`): STATUS_LABEL, except
 * - a group whose leaves all read done, but one of which the agent left open, is not "Done" either;
 * - a goal all of whose leaves a goal change set aside (`replaced` with ModView.replacedBy `goal_edit`) runs again.
 */
export function rollUpLabel(
	status: StationStatus,
	leaves: readonly { statusLabel?: string; replacedBy?: InvalidationCause }[],
): string {
	if (status === "unverified" && leaves.some((leaf) => leaf.statusLabel === NEVER_FINISHED_LABEL))
		return NEVER_FINISHED_LABEL;
	if (status === "replaced" && leaves.length > 0 && leaves.every((leaf) => leaf.replacedBy === "goal_edit"))
		return GOAL_EDIT_LABEL;
	return STATUS_LABEL[status];
}

/**
 * The Log row of an attempt closed without finish_module (attempt_ended "abandoned"), by why it was closed,
 * and what the row's detail says when the close recorded no summary of its own. Undefined for a cause this
 * build does not know (a trace from a newer server): that row then reads as an older close.
 */
function closeWords(cause: AttemptCloseCause | undefined, id: ModuleId): { row: string; text: string } | undefined {
	switch (cause) {
		case "stop":
			return {
				row: `Stopped ${id} · not finished`,
				text: "The run was stopped before the agent finished this module.",
			};
		case "shutdown":
			return {
				row: `Stopped ${id} · server shut down`,
				text: "The server shut down before the agent finished this module.",
			};
		case "error":
			return {
				row: `Stopped ${id} · run error`,
				text: "The run ended with an error before the agent finished this module.",
			};
		case "unfinished":
			return {
				row: `${id} never finished · no finish_module`,
				text: "The agent ended its turn without calling finish_module for this module.",
			};
		case "goal_revision":
			return {
				row: `Stopped ${id} · for a goal change`,
				text: "The agent was interrupted for a goal change before it finished this module.",
			};
		default:
			return undefined;
	}
}

/**
 * The words for a run that ended because the agent ended its turn with planned modules unfinished (PR17-4):
 * the Log's run-end row, and the Now bar's screen-reader message.
 */
export const INCOMPLETE_RUN = "Run ended before the plan was finished";

/** A benchmark trial's verifier result: `resolved` when the reward is at least 1 (SWE-bench rewards are 0 or 1). */
export type Verifier = "resolved" | "not resolved" | "no result";

/** The verifier result for a reward (null: the verifier gave none; anything but a number reads the same). */
export function verifierResult(reward: number | null | undefined): Verifier {
	if (typeof reward !== "number" || Number.isNaN(reward)) return "no result";
	return reward >= 1 ? "resolved" : "not resolved";
}

/** A task line longer than this reads as the start of a benchmark issue text: such a run is named by its instance id. */
const TASK_MAX = 80;

/** What kind of step an action is, for icons, activity ticks and log filters. grep/find/ls count as `bash`. */
export type ActType = "read" | "write" | "edit" | "bash" | "test";

/** Step icon per action type (the mockup's STEP_IC), plus `fold` for folded reads. */
export const ACT_ICON: Record<ActType | "fold", IconName> = {
	read: "eye",
	write: "fileplus",
	edit: "edit",
	bash: "term",
	test: "flask",
	fold: "layers",
};

/**
 * Why the module gate refused a call, in words (web-live-gaps T5): the blocked row's detail, the step's tooltip.
 * The call never ran. `plan_required`'s allowance is a knob (prePlanCalls), so its words name no count.
 */
export const BLOCK_WORDS: Record<BlockKind, string> = {
	no_module: "no module was active",
	plan_required: "plan first (too many calls before a plan)",
	plan_first: "this run requires a plan first",
	halted: "the run was stopped at a module boundary earlier in this step",
};

/** What the audit says about calls the module gate refused (the Log's audit row, the summary's pill and row). */
export const BLOCKED_TIP = "Audit · tool calls the module gate refused; they did not run";

/** How a note or correction reached the agent, or why it never did (steering-stop D4). */
export interface NoteDeliveryView {
	/**
	 * carried: in the prompt that followed a redo or a goal change; boundary: with the agent's continue at a hold;
	 * dropped: never (the run was stopped or ended first).
	 */
	kind: "carried" | "boundary" | "dropped";
	/** `Not delivered · the run was stopped first`, `Delivered with the redo prompt`, … */
	words: string;
	/** dropped: why (`unknown`: a finished older trace that recorded no drop). */
	reason?: NoteDropReason | "unknown";
}

/** The words of a dropped note, by why (steering-stop D4). */
const DROP_WORDS: Record<NoteDropReason | "unknown", string> = {
	stop: "Not delivered · the run was stopped first",
	run_ended: "Not delivered · the run ended first",
	unknown: "Not delivered",
};

/** A module tool's rejection reason in words (module_tool_error.code). */
const TOOL_ERROR_WORDS: Record<ModuleToolErrorCode, string> = {
	missing_criteria: "no done-when criteria",
	missing_evidence: "missing evidence",
	unknown_module: "unknown module",
	module_active: "another module is active",
	no_active_module: "no module is active",
	wrong_module: "not the active module",
	invalid_plan: "invalid plan",
};

/**
 * One planner run (protocol-plumbing §7): the goal tree plan_modules builds, or the revision a goal repair makes.
 * The Log's planning row (a plan planning; a repair's goes into its goal-change row, X6), and a line of the
 * before-plan station's card and a step of its Steps tab (the Modules view's twin, 7-D1).
 */
export interface PlanningView {
	planningId: string;
	/** Trace position of its planning_started (where the Log row and the step sit). */
	seq: number;
	/** `m:ss` since run start when it started, and the wall-clock ms. */
	t: string;
	at: number;
	kind: "plan" | "repair";
	/** repair: the goal that changed, and the goal change it belongs to. */
	nodeId?: string;
	interventionId?: string;
	/** running only while the run is live (a planning a run that ended never finished reads `aborted`). */
	status: PlanningRun["status"];
	/** `Planned the goal tree · 23 goals checked · 1:42`, `Planning failed · …`, `Revising the plan · 3 goals checked`. */
	text: string;
	/** A status glyph (working, failed, stopped), or the plan icon once it completed. */
	glyph?: GlyphStatus;
	icon?: IconName;
	/** Evidence level (L3): the model calls, tokens and cost (head); each answer, the error in full (text). */
	detail: { head: string; text: string };
}

/**
 * A call the module gate refused (it never ran): the summary's `N blocked calls`, listed in its Log row's detail
 * and its pill's tooltip.
 */
export interface BlockedCall {
	id: string;
	t: string;
	moduleId: ModuleId | null;
	tool: string;
	target: string;
	kind: BlockKind;
	/** BLOCK_WORDS of `kind`. */
	why: string;
}

// ---- view types ------------------------------------------------------------------------------

/** One tool call, ready to draw as a step, a log row, an activity tick or a Now-bar action. */
export interface ActView {
	/** pi toolCallId (the trace's actionId). */
	id: string;
	/** Trace position of its `action_started`. */
	seq: number;
	/** `m:ss` since the run started. */
	t: string;
	/** Wall-clock start (ms). */
	at: number;
	moduleId: ModuleId | null;
	attemptId: string | null;
	/** The raw tool name (`read`, `bash`, `grep`, …). */
	tool: string;
	type: ActType;
	/** What it acted on: a path for read/write/edit, `pytest` for tests, the command for bash, `grep pattern`. */
	target: string;
	/** The full command (bash, tests, grep/find/ls). */
	cmd?: string;
	/** Normalized path for read/write/edit. */
	path?: string;
	/** Lines read (read only, from the result preview). */
	lines?: number;
	/** Diff size (write/edit). */
	add: number;
	del: number;
	/** Diff lines (write/edit): parsed patch, or the written content as a new file. */
	diff: CodeLine[];
	/** Output lines: `$ cmd` + output for commands/tests (with a running/stopped note), the excerpt for reads. */
	out: CodeLine[];
	/** Test counts (tests only; fail = failed + errors). */
	pass: number;
	fail: number;
	/** No result yet and the run is live (still running). */
	live: boolean;
	/** No result and the run is no longer live (cut off by a stop or an error). */
	stopped: boolean;
	/** A non-test command (or read/edit) that returned an error (never a call the gate refused: it did not run). */
	exit: boolean;
	/** The module gate refused it: it never ran (its `out` says why). Absent for every call that ran. */
	blocked?: BlockKind;
	/** The call as text for detail headers: `read(path="x")`, `bash("pytest -q")`. */
	call: string;
	/** Unassigned actions after the plan: where they happened (`after M2`, `after plan`). */
	where?: string;
	/** Flags anchored on this action (tests failing, stuck, edit outside modules). */
	flags: Flag[];
}

/** One row of a module's Steps tab: an action, folded reads, agent narration, or something you sent. */
export type StepView =
	| { kind: "act"; key: string; seq: number; t: string; act: ActView }
	| { kind: "fold"; key: string; seq: number; t: string; items: ActView[] }
	| {
			kind: "say";
			key: string;
			seq: number;
			t: string;
			text: string;
			/** Unassigned narration after the plan (pre station): where it happened (`after M2`). */
			where?: string;
	  }
	| {
			kind: "you";
			key: string;
			seq: number;
			t: string;
			/** note = note to agent; correct = correction for this module. */
			what: "note" | "correct";
			text: string;
			/** Not delivered to the agent yet, and the run is live (it may still be). */
			queued: boolean;
			/** Carried into a later prompt, delivered with a continue, or never delivered (absent: steered as usual, or queued). */
			delivery?: NoteDeliveryView;
			interventionId: string;
			/** Sent to an earlier attempt of this module that a redo replaced: its number. */
			attemptN?: number;
			/** That attempt was set aside by a goal change (its files stay), not replaced by a redo. Absent otherwise. */
			attemptCause?: "goal_edit";
	  }
	/**
	 * Something besides a tool call that the Log has a row for: a planner run (the before-plan station) or a module
	 * tool's rejection (module_tool_error), with the row's text and detail.
	 */
	| {
			kind: "event";
			key: string;
			seq: number;
			t: string;
			icon?: IconName;
			glyph?: GlyphStatus;
			/** The status glyph is the working arc of something still running. */
			animate?: boolean;
			/** A failure (a planning that failed, a rejected tool call): the step's failed tint. */
			fail?: boolean;
			text: string;
			detail: { icon?: IconName; glyph?: GlyphStatus; head: string; text: string };
			/** After the plan (pre station): where it happened (`after M2`). */
			where?: string;
	  };

/** One instruction version of a module (the Versions tab and the vchip). */
export interface VersionView {
	v: number;
	/** repair: the goal repair wrote it after you changed a goal (its author "repair", or "user" in older traces). */
	by: VersionBy;
	/** `m:ss` since run start when it was created. */
	t: string;
	text: string;
	/** The user's note or the agent's re-plan reason, if any (a repair version: `after your change to goal M2`). */
	note?: string;
}

/** A changed file with its diff stats (fileStats of an attempt) and parsed diff. */
export interface FileView {
	path: string;
	add: number;
	del: number;
	patch?: string;
	diff: CodeLine[];
}

/** The latest test run of an attempt. */
export interface TestsView {
	pass: number;
	fail: number;
	/** Still running. */
	live: boolean;
	/** Cut off before it finished. */
	stopped: boolean;
	act: ActView;
}

/** An attempt chip (replaced attempts stay visible as slashed chips). */
export interface AttemptChip {
	attemptId: string;
	n: number;
	status: AttemptStatus;
	/** Closed without finish_module (status `abandoned`): why. */
	closedBy?: AttemptCloseCause;
	/** Invalidated by a redo or a goal change (slashed either way). */
	replaced: boolean;
	/** Set only when a goal change invalidated it (its files stay; it runs again); absent for a redo. */
	cause?: InvalidationCause;
	/** The attempt the card shows. */
	current: boolean;
}

/** One station / module card: the mockup's `mod(id)`. The `pre` station uses the same shape (`isPre`). */
export interface ModView {
	/** Module id, or `PRE`. */
	id: SelId;
	isPre: boolean;
	/** Full title (pre: "Before plan" or "Outside modules"). */
	title: string;
	/** One or two words for the station label (shortLabel; empty for pre). */
	short: string;
	/** Declared prerequisites that are on the current plan. */
	deps: ModuleId[];
	/** Plan modules that declare this one as a prerequisite. */
	dependents: ModuleId[];
	/** Purpose (pre: the task). */
	goal: string;
	/** Current instructions text (pre: empty). */
	instr: string;
	status: StationStatus;
	/**
	 * The status in words (tooltips, screen readers): STATUS_LABEL of `status`, except for a module the
	 * agent left open (NEVER_FINISHED_LABEL) and one a goal change replaced (GOAL_EDIT_LABEL, or GOAL_DROP_LABEL
	 * when the repaired plan no longer has it).
	 */
	statusLabel: string;
	/** status `replaced`: what invalidated its latest attempt (a redo rewound it; a goal change kept its files). */
	replacedBy?: InvalidationCause;
	/** Any flag points at this module (pre: edits outside modules, run-level command changes). */
	flag: boolean;
	flags: Flag[];
	/** `m:ss` from run start of the shown attempt's start / end; dur ticks while working. */
	start?: string;
	end?: string;
	dur?: string;
	/** Done-when criteria with their source status. */
	criteria: { text: string; st: CriterionStatus }[];
	/** Files the shown attempt changed (fileStats). */
	files: FileView[];
	/** The shown attempt's latest test run, or null if it ran none. */
	tests: TestsView | null;
	/** Distinct paths it read, in first-read order. */
	looked: string[];
	/** The shown attempt's actions in trace order. */
	actions: ActView[];
	/** Steps tab rows (actions with folded reads, narration, your notes/corrections), trace order. */
	steps: StepView[];
	/** Instruction versions, oldest first. */
	versions: VersionView[];
	/** The latest version (pre: a placeholder v0 holding the task, never shown). */
	cur: VersionView;
	/** All attempts of the module, oldest first. */
	attempts: AttemptChip[];
	/** The attempt the card shows: the current one, else the latest replaced one. */
	attemptId?: string;
	attemptN?: number;
	/** Trace position where the shown attempt started (orders redo consequences). */
	startSeq?: number;
	/** On the current plan (dropped modules are not stations). */
	inPlan: boolean;
	/** "Change Mk…" is possible now (not started, agent live). */
	canChange: boolean;
	/** "Correct Mk…" is possible now (running, agent live). */
	canCorrect: boolean;
	/** "Redo from Mk…" is possible now (has an attempt to rewind to, server holds the session). */
	canRedo: boolean;
	/** The card's one primary button, or null when none applies now (replay, ended run without a session). */
	primary: "change" | "correct" | "redo" | null;
	/** Plain-text twin of the station's evidence graphic (`+5 −3 lines · tests 11 passed, 1 failed`). */
	evidenceText: string;
	/** `needs M2 · needed by M4`. */
	depsText: string;
	/** Station description for aria-describedby: evidence + deps (pre: `Read 3 files, ran 1 command`). */
	desc: string;
	/** Station tooltip with the module's real status (Metro swaps in `replaced` during a redo preview). */
	tip: string;
	/** pre only: the clock range it covers, e.g. `0:00–0:20` (before plan). */
	span?: string;
	/** pre only, when the run planned: every planner run, one line each (the Log's planning rows, 7-D1). */
	planning?: PlanningView[];
}

/** The action the Now bar shows (icon + object). */
export interface NowAction {
	id: string;
	type: ActType;
	icon: IconName;
	/** `pytest`, `shop/cart.py`, or the first word of a command. */
	object: string;
	/** `Current action: running pytest`. */
	label: string;
}

/** A note or correction you sent that has not reached the agent yet. */
export interface QueuedNote {
	interventionId: string;
	kind: "note" | "correct";
	/** The module a correction is for. */
	moduleId?: ModuleId;
	text: string;
	/** `m:ss` since run start when you sent it. */
	t: string;
}

/** "What happened" on the decision card: a glyph or icon, an optional module id, a short phrase. */
export interface WhatHappened {
	glyph?: GlyphStatus;
	icon?: IconName;
	/** Drawn in mono before the phrase. */
	mod?: ModuleId;
	/** `done, no passing test` / `Plan v1 · 4 modules` / `About to start M4`. */
	text: string;
	/** Full sentence for aria-label. */
	label: string;
	/** Tooltip: the held module's first flag text, else the label. */
	tip: string;
}

/** The decision card's content while the agent waits at a boundary. */
export interface DecisionView extends Decision {
	nextMod?: ModView;
	redoMod?: ModView;
	what: WhatHappened;
}

/**
 * Level 0, shared by both views.
 * - starting: running, no module active (before the plan, between modules) or no events yet;
 * - working: a module attempt is running; waiting: held at a boundary; stopped: aborted by you;
 * - revising: the plan is being revised after your goal change, or a redo is being set up (Panel.revising): the
 *   agent does not run and only Stop works;
 * - finished: completed; error: the run ended with an error.
 */
export type NowKind = "starting" | "working" | "waiting" | "revising" | "stopped" | "finished" | "error";

/**
 * The run is busy and the agent does not run (web-live-gaps T3): the plan is being revised after your goal change,
 * or a redo is being set up. Every control but Stop waits until it is done.
 */
export interface Revising {
	what: "goal" | "redo";
	/** goal: the goal you changed (unknown when the trace has not recorded the change: older servers). */
	nodeId?: string;
	/** goal: that goal is the plan's root, the request itself. */
	root?: boolean;
	/** redo: the module it starts from (unknown until its revise intervention is recorded). */
	moduleId?: ModuleId;
	/**
	 * redo: its attempts_invalidated is recorded, so the server is restoring the files and the conversation (a Stop
	 * from here on still ends the run, but with the files as they were before `moduleId`). Absent before that.
	 */
	rewinding?: true;
	/** Wall-clock ms it started, when known (the edit_goal intervention, else the server's busySince). */
	since?: number;
	/** `m:ss` since then, when `since` is known (ticks while live; frozen at the replay position). */
	clock?: string;
}

/**
 * What the server is busy with while every control but Stop waits: Panel.revising's, or a redo when the server
 * turned busy before the trace says why (a redo of a run that had ended: a goal change needs a live run).
 * Undefined while it is not busy.
 */
export function busyWhat(panel: Pick<Panel, "busy" | "revising">): Revising["what"] | undefined {
	return panel.revising?.what ?? (panel.busy ? "redo" : undefined);
}

/** What a control waits for while the server is busy (`Wait until …`, `Saving waits until …`). */
export const BUSY_UNTIL: Record<Revising["what"], string> = {
	goal: "the plan revision finishes",
	redo: "the redo has started",
};

export interface NowView {
	kind: NowKind;
	/**
	 * working: the active module; waiting: the held boundary's module; stopped: the module stopped in/before;
	 * revising a redo: the module it starts from.
	 */
	module?: ModView;
	/** stopped: whether the agent was stopped inside `module` or before it started. */
	stoppedWhere?: "in" | "before";
	/** The current action (only while the run is live). */
	action?: NowAction;
	/** ms the agent has waited at the boundary (0 unless waiting). */
	wait: number;
	waitClock: string;
	/** ms since run start (ticks while live; frozen at the end or at the replay position). */
	runTime: number;
	runClock: string;
	/** working: the next module after the active one ("next Mk"). */
	next?: ModView;
	/** Segmented progress: plan modules and their statuses (modular view only). */
	progress: { id: ModuleId; status: StationStatus }[];
	flags: Flag[];
	/** Pause at the next boundary is armed (live only). */
	armed: boolean;
	/**
	 * Where an armed pause would hold the agent (pauseSlot; while held, the first boundary after
	 * Continue). The Metro shows exactly this marker; absent when the agent cannot act.
	 */
	slot?: Slot;
	/** Chip text for the slot: `after M3` / `after plan` / `before M4`. */
	slotLabel?: string;
	/** Present while held (waiting). */
	decision?: DecisionView;
	/** Notes and corrections not delivered yet (dot on the note button, popover list). */
	queued: QueuedNote[];
	/** The note popover's "when" line: `Reaches the agent after its current step (pytest)`. */
	when: string;
	/** For toasts: `after pytest` / `when it continues` / `after its current step`. */
	reaches: string;
	/** error: the run's error message. */
	error?: string;
	/**
	 * error: the agent ended its turn with planned modules unfinished (isIncompletePlan, PR17-4), and the
	 * first unfinished module when the trace names it. The bar says `Plan not finished · next M2`, not the error.
	 */
	incomplete?: { next?: ModuleId };
	/** Once the run has ended: the host's words for why (run_ended.detail), e.g. `The server shut down (SIGINT)`. */
	detail?: string;
	/** revising: Panel.revising. */
	revising?: Revising;
	/**
	 * While live, a planner run in progress (activePlanning): the goal tree plan_modules builds (the title says
	 * `Planning the goal tree · 12 checked, 5 waiting`), or a goal repair's revision (its count joins the revising
	 * title). No action runs meanwhile, so the bar shows none.
	 */
	planning?: NowPlanning;
}

/** NowView.planning. */
export interface NowPlanning {
	kind: "plan" | "repair";
	/** repair: the goal that changed. */
	nodeId?: string;
	/** Goals assessed so far (seeded ones included) and goals still queued. */
	checked: number;
	pending: number;
	/** Wall-clock ms it started, and `m:ss` since then (ticks while live). */
	since: number;
	clock: string;
}

/** `12 checked, 5 waiting` (only the non-zero parts; empty before the first answer). */
export function planningCount(p: Pick<NowPlanning, "checked" | "pending">): string {
	return [p.checked ? `${p.checked} checked` : "", p.pending ? `${p.pending} waiting` : ""].filter(Boolean).join(", ");
}

/** Log event types: the mockup's types plus `say` (agent narration). */
export type LogType = "run" | "plan" | "module" | "read" | "edit" | "bash" | "test" | "user" | "say";

/** One planned module as proposed in a plan_version (the log's plan-row detail; no live status). */
export interface PlanItem {
	id: ModuleId;
	title: string;
	deps: ModuleId[];
	goal: string;
	criteria: string[];
	text: string;
}

/**
 * One goal of a plan version's goal tree as the log's plan row shows it, read-only: its contract
 * (goal, description, inputs, expected outputs) and, for a leaf, the module it maps to (that
 * module's PlanItem in the same detail).
 */
export interface PlanGoalView extends Omit<PlanGoalNode, "children"> {
	/**
	 * The status the Modules view gives this goal, on the current plan's tree only: a leaf its
	 * module's status, a parent the roll-up of its leaves (rollUpStatus, as on its goal card, and on
	 * its overview row and station for a top-level goal). A plan a re-plan replaced has none (today's
	 * statuses would misreport the modules it dropped as not started or stopped).
	 */
	status?: StationStatus;
	/**
	 * `status` in words, with it: a leaf its module's statusLabel (a module left open, or one a goal change set
	 * aside, says so), a parent rollUpLabel.
	 */
	statusLabel?: string;
	/** The modules of its leaves, in tree order (a leaf: its own module). */
	leaves: ModuleId[];
	children: PlanGoalView[];
}

/** What a log row expands into. */
export type LogDetail =
	| { kind: "act"; act: ActView }
	| {
			kind: "plan";
			version: number;
			/** planReason (the agent's reason only; kept for readers of the field). */
			rationale?: string;
			/** What the detail leads with (planLead): the agent's reason, or the goal change you made. */
			lead?: PlanLead;
			modules: PlanItem[];
			/**
			 * The goal tree, only when this plan_version carries one: a plan recorded before hierarchical
			 * plans keeps its flat module list (the overview's synthesized flat tree would repeat it).
			 */
			tree?: PlanGoalView;
	  }
	| { kind: "start"; moduleId: ModuleId; version: VersionView }
	| {
			kind: "finish";
			moduleId: ModuleId;
			attemptId: string;
			criteria: { text: string; st: CriterionStatus }[];
			/** The agent's finish summary, or (closed) why the attempt ended without finish_module. */
			summary?: string;
			/** Closed without finish_module (attempt_ended "abandoned"): `summary` is the host's words, not the agent's. */
			closed?: boolean;
	  }
	| { kind: "versions"; moduleId: ModuleId }
	/**
	 * A goal change you made: what changed (before and after), and what runs again; with the repair's planner runs
	 * (their steps, tokens and cost), which get no Log row of their own (X6).
	 */
	| { kind: "goal"; change: GoalChangeView; planning?: PlanningView[] }
	| { kind: "text"; icon?: IconName; glyph?: GlyphStatus; head: string; text: string }
	| { kind: "flags"; flags: Flag[] }
	| { kind: "none" };

/** One row of the log view (the mockup's `events()` entries), built from the trace in seq order. */
export interface LogEvent {
	/** Stable row id: `run0`, `a:<actionId>`, `plan:<v>`, `s:<attemptId>`, `f:<attemptId>`, `h:<boundaryId>`, … */
	id: string;
	seq: number;
	/** `m:ss` since run start. */
	t: string;
	/** Module tag: a module id, `pre`, `plan` or `run`. */
	mod: string;
	type: LogType;
	/** Leading icon, or a status glyph instead. */
	icon?: IconName;
	glyph?: GlyphStatus;
	/** One-line summary. */
	text: string;
	detail: LogDetail;
	/** Flags anchored on this row. */
	flags: Flag[];
	flag: boolean;
	/** The action of an action row. */
	act?: ActView;
	/** plan: a plan row (carries Change Mk); start/finish: an attempt's start or finish row (carries Redo). */
	kind?: "plan" | "start" | "finish";
	moduleId?: ModuleId;
	attemptId?: string;
	/** plan rows: this is the latest plan; start/finish rows: the module's shown attempt (not replaced). */
	current?: boolean;
	/** user notes/corrections: not delivered yet, and the run is live. */
	queued?: boolean;
	/** user notes/corrections: carried into a later prompt, delivered with a continue, or never delivered. */
	delivery?: NoteDeliveryView;
	/**
	 * Modules a row is also about besides its tag (a goal change: the leaves under the goal and the modules that
	 * run again), so each one's module filter keeps it.
	 */
	mods?: ModuleId[];
}

/** One module of the plan overview: what it does, what it needs first, how its result is checked. */
export interface OverviewRow {
	id: ModuleId;
	title: string;
	/** One line: the module's purpose. */
	goal: string;
	status: StationStatus;
	/** status `replaced`: what invalidated its work (ModView.replacedBy), for a parent goal's roll-up words. */
	replacedBy?: InvalidationCause;
	/** Declared prerequisites on the plan. */
	deps: ModuleId[];
	/** Done-when criteria: how its result will be checked. */
	checks: string[];
	/** The instruction version, when you wrote it (a Change made before it started). */
	yours?: number;
	/** "Change Mk…" is possible now (the module's canChange). */
	canChange: boolean;
	/** Accessible name: `M1 Discount model and registry, Not started`. */
	label: string;
	/** `status` in words (ModView.statusLabel; a parent goal's row: rollUpLabel). */
	statusLabel?: string;
	/** Plain-text twin of the row's graphics (its tooltip): `needs M1 · done when: …`. */
	desc: string;
	/** A module row: what the goal repair did to it, while it has not run since (PlanChanges.marks). */
	change?: ChangeMark;
	/** A parent goal's row: its leaves' marks, per kind (none marked: absent). */
	changeCount?: ChangeCount;
}

/** The whole plan at a glance (Panel.overview). */
export interface PlanOverview {
	version: number;
	/**
	 * Open (rows shown) unless you fold it: while the agent is live and the plan can still be shaped
	 * before its work starts (until one of its modules starts, at the hold right after a re-plan, and at the
	 * first hold after a goal repair's plan, where you review what it changed). Otherwise it starts folded to its
	 * header line.
	 */
	expand: boolean;
	/** The agent's reason for this plan, if it gave one (planReason). */
	rationale?: string;
	/**
	 * The overview's one lead line: the agent's reason, or for a plan your goal change produced
	 * `Re-planned after your change to goal M2` (by `you`).
	 */
	lead?: { by: "agent" | "you"; text: string };
	/** Plan modules in plan order. */
	rows: OverviewRow[];
	/** Parent goals group the executable leaf rows. */
	tree: PlanGoalNode;
	/** The plan is a goal repair's: what it changed (the rows' marks) and what it dropped. */
	changes?: PlanChanges;
}

/** How a module ended, for the run summary's counts and plain words (SUMMARY_OUTCOME). */
export type SummaryOutcome =
	| "verified"
	| "claimed"
	| "unfinished"
	| "failed"
	| "stopped"
	| "pending"
	| "replaced"
	| "rerun"
	| "set_aside";

/**
 * A module's outcome in plain words (the summary's module rows). rerun: a goal change replaced its work (files
 * kept); set_aside: the same, in a module the repaired plan dropped (it does not run again).
 */
export const SUMMARY_OUTCOME: Record<SummaryOutcome, string> = {
	verified: "verified by tests",
	claimed: "claimed by the agent",
	unfinished: "never finished",
	failed: "failed",
	stopped: "stopped",
	pending: "not started",
	replaced: "replaced by a redo",
	rerun: "runs again after your goal change",
	set_aside: "set aside by your goal change",
};

/** One module of the run summary: how it ended, in plain words and as facts. */
export interface SummaryModule {
	id: ModuleId;
	title: string;
	status: StationStatus;
	outcome: SummaryOutcome;
	/** The card row's outcome cell: SUMMARY_OUTCOME of `outcome` (`verified by tests`). */
	cell: string;
	/**
	 * A finished module's done-when criteria the agent itself said were not met or gave no result for
	 * (`1 criterion with no result`): a line each under the cell.
	 */
	open: string[];
	/**
	 * The outcome in words: `cell` and `open` (`verified by tests, 1 criterion with no result`), plus
	 * `dropped from the plan` for a dropped module (the row's label and its log row).
	 */
	words: string;
	/** A re-plan dropped it after it ran (its changes stay): listed after the plan's modules, under its own label. */
	dropped: boolean;
	/** Done-when criteria by where the result comes from (CriterionStatus): tests show it, only the agent says so, not met, no result. */
	criteria: { verified: number; claimed: number; failed: number; unreported: number; total: number };
	/** The shown attempt's latest test run, or null if it ran none (or a redo threw that attempt away). */
	tests: { pass: number; fail: number } | null;
	/** Every attempt, also the ones a redo replaced. */
	attempts: number;
	/** Your interventions about this module (a correction, a change, a redo from it, a change to a goal above it). */
	interventions: number;
	flag: boolean;
	/** `m:ss` from run start when its shown attempt ended (the log row's time); none for a replaced module. */
	end?: string;
	/** Accessible name: `M1 Discount model and registry, verified by tests` (`, flagged` when it is). */
	label: string;
	/** Plain-text twin of the facts: `Criteria: 2 verified by tests · tests 4 passed, 0 failed · 2 attempts`. */
	desc: string;
}

/** One of your interventions in the run summary (state.interventions, in time order). */
export interface SummaryIntervention {
	id: string;
	kind: InterventionKind;
	icon: IconName;
	/** The module it was about (a correction, a change, a redo), if any. */
	moduleId?: ModuleId;
	/** A goal change: the goal it changed (a goal id, shown where a module id would be). */
	goalId?: string;
	/**
	 * `Pause armed after M3`, `Pause removed`, `Note to the agent`, `Correction`, `Changed instructions`,
	 * `Changed goal M2` (` (failed)`, ` (cancelled)`), `Redo` (` (failed)`, ` (cancelled)`), `Stopped the agent`.
	 */
	what: string;
	/** What you wrote with it, if anything. */
	note?: string;
	/** `m:ss` since run start when you sent it. */
	t: string;
	/** A note or correction that never reached the agent (no intervention_delivered). */
	undelivered: boolean;
	/** undelivered: why, in words (`Not delivered · the run was stopped first`). */
	undeliveredWhy?: string;
	/** A note or correction carried into a later prompt, delivered with a continue, or never delivered: in words. */
	delivery?: NoteDeliveryView;
}

/**
 * A recorded file dependency the plan did not declare: work that stays (no attempt a redo threw away)
 * of `to` touched a file that work of `from` wrote last.
 */
export interface SummaryDependency {
	from: ModuleId;
	to: ModuleId;
	/** The file that links them. */
	via?: string;
	/**
	 * The declared chain that already orders them (`M1 → M2 → M3`), when there is one: the plan implies
	 * the link without naming it. Absent: the plan does not order them at all (`not declared`).
	 */
	implied?: ModuleId[];
}

/**
 * One top-level goal of a hierarchical plan in the run summary (SummaryView.goals): the summary card, the Log's
 * end summary and the module map group the modules under it, in the goal tree's order (as the Metro shows them).
 */
export interface SummaryGoal {
	/** The top-level goal's node id (`M2`, `G1`). */
	id: string;
	/** Its goal, first line. */
	title: string;
	/**
	 * Rolled up from its leaves' statuses (rollUpStatus, the run has ended), as its overview row and station; except
	 * that a roll-up reading done for a goal not done (a module a redo threw away never ran again) is stopped.
	 */
	status: StationStatus;
	/** `status` in words (rollUpLabel): a goal with a module the agent left open says so. */
	statusLabel: string;
	/** A top-level leaf: a one-leaf goal, listed as its module's row alone (no header row, no map group). */
	leaf: boolean;
	/** The modules under it on the final plan's tree, in tree order (only those in the plan). */
	leaves: ModuleId[];
	/** Of `leaves`, the ones that finished (outcome verified or claimed). */
	finished: number;
	total: number;
	/** Accessible name: `M2 Cart integration, Done, 2 of 3 modules finished`. */
	label: string;
}

/** The run summary (finished, nothing selected). */
export interface SummaryView {
	status: RunStatus;
	runClock: string;
	/**
	 * One line of plain words, only the non-zero parts (`outcomeParts` joined with ` · `):
	 * `4 of 4 modules finished · 2 verified by tests · 2 claimed by the agent · 1 criterion not met · 1 redo`;
	 * a hierarchical plan leads with its goals: `1 of 2 goals done · 4 of 5 modules finished · …`.
	 */
	outcome: string;
	/**
	 * The parts of `outcome`, each one fact (the card keeps each on one line). A benchmark trial's verifier
	 * result comes first, as its own part (`Verifier: resolved`), apart from the module outcomes.
	 */
	outcomeParts: string[];
	/** A benchmark trial (PanelContext.benchmark): what its verifier said. */
	verifier?: Verifier;
	/**
	 * Modules per outcome (the final plan's), redos that happened, goal changes whose repair applied, and the
	 * done-when criteria of finished modules the agent said were not met (`unmet`) or gave no result for
	 * (`unreported`).
	 */
	counts: Record<SummaryOutcome, number> & {
		modules: number;
		finished: number;
		redos: number;
		goalEdits: number;
		unmet: number;
		unreported: number;
		/** With `goals`: how many top-level goals, and how many of them are done (every one of their modules finished). */
		goals?: number;
		goalsDone?: number;
	};
	/** The final plan's modules in plan order, then dropped modules that ran (marked `dropped`). */
	modules: SummaryModule[];
	/**
	 * The final plan's top-level goals in tree order, only when its goal tree has a top-level goal with goals under
	 * it (a flat plan, or a tree of top-level leaves only, has none). Dropped modules are in no goal.
	 */
	goals?: SummaryGoal[];
	/** Every intervention you made, in time order. */
	interventions: SummaryIntervention[];
	/** Recorded file dependencies between modules that the plan did not declare, from the work that stays. */
	dependencies: SummaryDependency[];
	/** The plan's declared dependencies, [prerequisite, module] (shown next to recorded ones that differ). */
	declared: [ModuleId, ModuleId][];
	flags: Flag[];
	/** Whole-run files: live attempts' fileStats summed per path, with the modules that changed them. */
	files: { path: string; add: number; del: number; by: SelId[] }[];
	total: { files: number; add: number; del: number };
	audit?: {
		missing: number;
		assigned: number;
		unassigned: number;
		unattributed: { attemptId: string | null; path: string }[];
	};
	/** Calls the module gate refused (they never ran), in trace order; absent when there were none. */
	blocked?: BlockedCall[];
}

/**
 * One entry of the summary's module list as its views order it (summaryRows): a top-level goal's header, or a
 * module with the top-level goal it is under (none for a module of the plan in no goal, or a dropped one).
 */
export type SummaryRow =
	| { kind: "goal"; goal: SummaryGoal }
	| { kind: "module"; module: SummaryModule; goal?: SummaryGoal };

/**
 * A module row of summaryRows that starts a top-level leaf's goal after another goal's modules (no header marks
 * where it begins, so the views set it apart: the card's rail starts again there).
 */
export function startsLeafGoal(rows: readonly SummaryRow[], i: number): boolean {
	const r = rows[i];
	const prev = rows[i - 1];
	return (
		r?.kind === "module" &&
		!!r.goal?.leaf &&
		prev?.kind === "module" &&
		!prev.module.dropped &&
		prev.goal?.id !== r.goal.id
	);
}

/**
 * The summary's modules in the order the summary card, the Log's end summary and the module map list them. With
 * `goals`: goal by goal in tree order, a header before each goal that has goals under it (a top-level leaf is its
 * module's row alone), then any module of the plan in no goal; else the plan's order. Dropped modules come last.
 */
export function summaryRows(summary: Pick<SummaryView, "modules" | "goals">): SummaryRow[] {
	const goals = summary.goals;
	if (!goals) return summary.modules.map((module) => ({ kind: "module", module }));
	const byId = new Map(summary.modules.map((m) => [m.id, m]));
	const placed = new Set<ModuleId>();
	const rows: SummaryRow[] = [];
	for (const goal of goals) {
		if (!goal.leaf) rows.push({ kind: "goal", goal });
		for (const id of goal.leaves) {
			const module = byId.get(id);
			if (!module || module.dropped || placed.has(id)) continue;
			placed.add(id);
			rows.push({ kind: "module", module, goal });
		}
	}
	for (const module of summary.modules) {
		if (!module.dropped && !placed.has(module.id)) rows.push({ kind: "module", module });
	}
	for (const module of summary.modules) if (module.dropped) rows.push({ kind: "module", module });
	return rows;
}

/** Inputs besides the state: the trace it was reduced from, the clock, and the server's control state. */
export interface PanelContext {
	/** The events `state` was reduced from, in seq order (for the log and for ordering). */
	events: readonly TraceEvent[];
	/** Wall-clock ms used for ticking clocks (Date.now() while live; the scrub position's event time in replay). */
	now: number;
	/** The server's control state for this run (absent for recorded runs). */
	control?: RunControlState;
	/** Rendering a scrubbed-back replay position: every control is hidden as in a finished run. */
	replaying: boolean;
	/** The run is a benchmark trial (GET /api/runs/:id): its instance and verifier result. */
	benchmark?: BenchmarkInfo;
}

/** The whole view model. */
export interface Panel {
	runId?: string;
	taskId?: string;
	variant?: string;
	model?: string;
	/** First line of the task prompt (the pre station's goal, the summary text). */
	task: string;
	prompt: string;
	status: RunStatus;
	/** The agent can act on controls now: isLive(state) && control.live && !replaying. */
	live: boolean;
	/** The server still holds the session (redo works even after the run ended): control.live && !replaying. */
	serverHeld: boolean;
	replaying: boolean;
	/**
	 * The server is busy (control.busy): setting up a redo, or revising the plan after a goal change. Every control
	 * but Stop waits until it is done.
	 */
	busy: boolean;
	/** The plan is being revised after your goal change, or a redo is being set up: what, and since when. */
	revising?: Revising;
	/** The agent is working right now (not held at a boundary), so a redo stops it first ("Stop & redo"). */
	running: boolean;
	/** Wall-clock ms the run started (first event), if any. */
	startedAt?: number;
	/** The before-plan / outside-modules station. */
	pre: ModView;
	/** Plan modules in plan order. */
	modules: ModView[];
	/** Plan module ids in order. */
	ids: ModuleId[];
	/** Every station by id, including `PRE` and dropped modules. */
	byId: Record<SelId, ModView>;
	/** Declared dependency edges between plan modules: [from (prerequisite), to]. */
	edges: [ModuleId, ModuleId][];
	/** All flags (computeFlags). */
	flags: Flag[];
	now: NowView;
	/** Log rows, oldest first. */
	events: LogEvent[];
	/** Your goal changes and their repairs, in trace order (the Log's goal rows, the goal card's "Changed by you"). */
	goalChanges: GoalChangeView[];
	/** Present once the run has ended (also for a recorded run whose trace never ended). */
	summary?: SummaryView;
	/** The selection when you have not picked one: the active/held module; null after the run ends. */
	defaultSel: SelId | null;
	/**
	 * The agent is between modules (it left one and has not started the next): it waits in the gap after
	 * `after` (null: the before-plan station), before `next` (none: every planned module has ended). The
	 * same rule as the next pause boundary (pauseSlot), in replay too. Unset while a module runs, at a
	 * hold, once you stopped the agent, and before there is a plan.
	 */
	between?: { after: ModuleId | null; next?: ModuleId };
	/** Latest plan version and module count, if a plan exists. */
	plan?: { version: number; count: number };
	/** The plan at a glance, whenever there is one (open or folded by default: PlanOverview.expand). */
	overview?: PlanOverview;
}

// ---- helpers ---------------------------------------------------------------------------------

/** `after M3` / `after plan` / `before M4` for a slot (the armed chip, the pause tooltip). */
export function slotLabel(slot: Pick<Slot, "after" | "boundary" | "moduleId">): string {
	if (slot.boundary === "before_start" && slot.moduleId) return `before ${slot.moduleId}`;
	return slot.after ? `after ${slot.after}` : "after plan";
}

/** What a redo from a module would do (the redo panel's consequence preview and the Metro's cut). */
export interface RedoPreview {
	moduleId: ModuleId;
	/** The attempt the server rewinds to (revise.attemptId). */
	attemptId: string;
	/** Plan modules before it whose work stays. */
	kept: ModuleId[];
	/** Attempts the redo replaces: the target's and every one that started after it. */
	affected: { id: ModuleId; n: number; attemptId: string }[];
	/** Files of the affected attempts that are restored. */
	files: string[];
	/** The agent is working now, so the redo stops it first ("Stop & redo"). */
	running: boolean;
	/** Log row where the cut is drawn (the target attempt's start row). */
	cutRow: string;
	/** Log rows kept before the cut, and all rows (for the rewind strip's label). */
	keepEvents: number;
	totalEvents: number;
}

/** The consequences of "Redo from `moduleId`", or undefined if it has no attempt to rewind to. */
export function redoPreview(panel: Panel, moduleId: ModuleId): RedoPreview | undefined {
	const target = panel.byId[moduleId];
	if (!target || target.isPre || !target.attemptId || target.startSeq === undefined) return undefined;
	const from = target.startSeq;
	const affected = [...panel.modules, ...Object.values(panel.byId).filter((m) => !m.inPlan && !m.isPre)]
		.filter((m) => m.status !== "replaced" && m.startSeq !== undefined && m.startSeq >= from && m.attemptId)
		.sort((a, b) => (a.startSeq ?? 0) - (b.startSeq ?? 0))
		.map((m) => ({ id: m.id, n: m.attemptN ?? 1, attemptId: m.attemptId as string }));
	if (!affected.some((a) => a.id === moduleId)) {
		affected.unshift({ id: moduleId, n: target.attemptN ?? 1, attemptId: target.attemptId });
	}
	const hit = new Set(affected.map((a) => a.id));
	const index = panel.ids.indexOf(moduleId);
	const kept = panel.ids.slice(0, Math.max(0, index)).filter((id) => !hit.has(id));
	const files: string[] = [];
	for (const a of affected) {
		for (const f of panel.byId[a.id]?.files ?? []) if (!files.includes(f.path)) files.push(f.path);
	}
	const cutRow = `s:${target.attemptId}`;
	const at = panel.events.findIndex((e) => e.id === cutRow);
	return {
		moduleId,
		attemptId: target.attemptId,
		kept,
		affected,
		files,
		running: panel.running,
		cutRow,
		keepEvents: Math.max(1, at),
		totalEvents: panel.events.length,
	};
}

/**
 * The status a station shows: its real status, or `replaced` while a redo panel for `redoTarget`
 * is open and the redo would replace it (the mockup's `shownStatus`).
 */
export function shownStatus(panel: Panel, redoTarget: ModuleId | null | undefined, id: SelId): StationStatus {
	const m = panel.byId[id];
	if (!m) return "pending";
	if (!redoTarget || m.isPre || m.status === "pending") return m.status;
	const preview = redoPreview(panel, redoTarget);
	return preview?.affected.some((a) => a.id === id) ? "replaced" : m.status;
}

// ---- buildPanel ------------------------------------------------------------------------------

/** Builds the panel view model for one run state. Pure. */
export function buildPanel(state: RunState, ctx: PanelContext): Panel {
	// a recorded run whose trace never ended (the server restarted mid-run) is not running any more:
	// show it as stopped, not as working
	const incomplete = !ctx.replaying && !!ctx.control && !ctx.control.live && isLive(state);
	const shown: RunState = incomplete ? { ...state, status: "aborted", pendingBoundary: undefined } : state;
	const b = new Builder(shown, ctx);
	return b.build();
}

type ToolErrorEvent = Extract<TraceEvent, { type: "module_tool_error" }>;
type PlanningStepEvent = Extract<TraceEvent, { type: "planning_step" }>;

/** A Steps-tab row besides a tool call, before its time is put as `m:ss` (StepView `event`). */
type RawEvent = Omit<Extract<StepView, { kind: "event" }>, "key" | "t"> & { t: number };

/** One planner answer as a line of its planning's detail: `root.2 “Server” → split into 3`, `invalid: …`. */
function stepWords(s: PlanningStepEvent): string {
	const node = [s.path, s.goal ? `“${oneLine(s.goal, 80)}”` : ""].filter(Boolean).join(" ");
	const what =
		s.outcome === "leaf"
			? "a module"
			: s.outcome === "split"
				? `split into ${s.children ?? "?"}`
				: s.outcome === "review"
					? "reviewed the change"
					: `${s.outcome === "invalid" ? "invalid answer" : "error"}${s.error ? `: ${s.error}` : ""}`;
	return node ? `${node} → ${what}` : what;
}

/** `1,234 tokens · $0.0123` (a planning's detail head). */
function usageWords(u: ModelUsage): string {
	return `${u.tokens.total.toLocaleString("en-US")} tokens · ${costWords(u.cost)}`;
}

/** `1,234 (1,000 in, 234 out, 50 cache read)` (only the cache parts that are non-zero). */
function tokenWords(u: ModelUsage): string {
	const n = (k: number) => k.toLocaleString("en-US");
	const parts = [
		`${n(u.tokens.input)} in`,
		`${n(u.tokens.output)} out`,
		u.tokens.cacheRead ? `${n(u.tokens.cacheRead)} cache read` : "",
		u.tokens.cacheWrite ? `${n(u.tokens.cacheWrite)} cache write` : "",
	].filter(Boolean);
	return `${n(u.tokens.total)} (${parts.join(", ")})`;
}

/** USD with cents, or with four places below a cent (`$0.04`, `$0.0031`, `$0.00`). */
function costWords(cost: number): string {
	return `$${cost.toFixed(cost > 0 && cost < 0.01 ? 4 : 2)}`;
}

/** A module tool's rejection as a row (`finish_module M2 rejected · No evidence: …`) and its detail's head. */
function toolErrorWords(e: ToolErrorEvent): { text: string; head: string } {
	const what = `${e.tool}${e.moduleId ? ` ${e.moduleId}` : ""} rejected`;
	return {
		text: `${what} · ${oneLine(e.message, 80)}`,
		head: `${what}${e.code ? ` · ${TOOL_ERROR_WORDS[e.code] ?? e.code}` : ""}`,
	};
}

const VERB: Record<ActType, string> = { read: "Read", write: "Write", edit: "Edit", bash: "Run", test: "Run" };
const NOW_VERB: Record<ActType, string> = {
	read: "reading",
	write: "writing",
	edit: "editing",
	bash: "running",
	test: "running",
};

class Builder {
	private readonly start: number;
	private readonly liveRun: boolean;
	private readonly flags: Flag[];
	private readonly stoppedByYou: boolean;
	private readonly acts = new Map<string, ActView>();
	/** Per intervention id: the module (and attempt) a note or correction reached or will reach. */
	private readonly noteTarget = new Map<string, { moduleId?: ModuleId; attemptId?: string }>();
	private readonly interventionSeq = new Map<string, number>();
	private readonly endTime: number;
	private readonly state: RunState;
	private readonly ctx: PanelContext;
	/** Your goal changes, in trace order, and by the intervention that recorded each. */
	private readonly goalChanges: GoalChangeView[];
	private readonly changeOf = new Map<string, GoalChangeView>();
	/** `moduleId@version` of each module version a goal repair wrote → the goal change it followed. */
	private readonly repairOf = new Map<string, PlanCause & { kind: "goal_edit" }>();
	/** The plan is being revised or a redo set up (Panel.revising). */
	private readonly revising: Revising | undefined;
	/** Trace position of each note's intervention_delivered (what a note carried into a prompt followed). */
	private readonly deliveredSeq = new Map<string, number>();
	/** Every planner run, in trace order (PlanningView). */
	private readonly plannings: PlanningView[];
	/** Module tools' rejections that get a row: all but a plan_modules call whose planning row already says it failed. */
	private readonly toolErrors: ToolErrorEvent[];

	constructor(state: RunState, ctx: PanelContext) {
		this.state = state;
		this.ctx = ctx;
		this.start = state.startedAt ?? ctx.events[0]?.t ?? ctx.now;
		this.liveRun = isLive(state);
		this.flags = computeFlags(state);
		this.stoppedByYou = stoppedByYou(state);
		this.endTime = this.liveRun ? ctx.now : (state.endedAt ?? ctx.events.at(-1)?.t ?? ctx.now);
		this.goalChanges = goalChanges(state, ctx.events, (t) => this.rel(t));
		for (const change of this.goalChanges) this.changeOf.set(change.interventionId, change);
		for (const e of ctx.events) {
			if (e.type !== "plan_version") continue;
			const cause = planCause(e.plan, e.modules);
			if (cause?.kind !== "goal_edit") continue;
			for (const v of e.modules) this.repairOf.set(`${v.moduleId}@${v.version}`, cause);
		}
		this.walkInterventions();
		this.revising = this.revisingNow();
		this.plannings = this.planningViews();
		// a plan_modules call whose planning failed or stopped: its planning row says so (one that completed does not,
		// so a rejection after it, e.g. once the plan was written, keeps its own row)
		const planned = new Set(state.planning.flatMap((p) => (p.status !== "completed" && p.toolCallId) || []));
		this.toolErrors = ctx.events.filter(
			(e): e is ToolErrorEvent =>
				e.type === "module_tool_error" && !(e.tool === "plan_modules" && planned.has(e.toolCallId)),
		);
	}

	// ---- planning -------------------------------------------------------------------------------

	/** Every planner run as a PlanningView, with its answers (the planning_step events between its start and end). */
	private planningViews(): PlanningView[] {
		const { state, ctx } = this;
		if (!state.planning.length) return [];
		// steps by the seq of their planning_started (planning ids restart with each extension instance)
		const open = new Map<string, number>();
		const steps = new Map<number, PlanningStepEvent[]>();
		for (const e of ctx.events) {
			if (e.type === "planning_started") {
				open.set(e.planningId, e.seq);
				steps.set(e.seq, []);
			} else if (e.type === "planning_step") {
				const at = open.get(e.planningId);
				if (at !== undefined) steps.get(at)?.push(e);
			} else if (e.type === "planning_ended") open.delete(e.planningId);
		}
		return state.planning.map((p) => this.planningView(p, steps.get(p.startSeq) ?? []));
	}

	private planningView(p: PlanningRun, steps: readonly PlanningStepEvent[]): PlanningView {
		// a planning the run ended under (or a recorded run whose trace stops mid-planning) never finished
		const status = p.status === "running" && !this.liveRun ? "aborted" : p.status;
		const repair = p.kind === "repair";
		// a repair's planning belongs to the goal change whose repair it ran inside
		const change = repair ? this.repairChange(p) : undefined;
		const nodeId = p.nodeId ?? change?.nodeId;
		const goals = p.checked ? ` · ${plural(p.checked, "goal")} checked` : "";
		const took = p.endedAt !== undefined ? ` · ${clock(p.endedAt - p.startedAt)}` : "";
		const error = p.error ? ` · ${oneLine(p.error, 80)}` : "";
		// `after your change to goal M2`; with the goal unknown (no nodeId, no goal change found), `after your goal change`
		const after = nodeId !== undefined ? `after your change to ${this.goalWords(nodeId)}` : "after your goal change";
		const text = repair
			? status === "running"
				? `Revising the plan${goals}`
				: status === "completed"
					? `Revised the plan ${after}${goals}${took}`
					: status === "failed"
						? `Plan revision failed${error}`
						: `Plan revision stopped${goals}`
			: status === "running"
				? `Planning the goal tree${goals}`
				: status === "completed"
					? `Planned the goal tree${goals}${took}`
					: status === "failed"
						? `Planning failed${error}`
						: `Planning stopped${goals}`;
		const mark: Pick<PlanningView, "glyph" | "icon"> =
			status === "running"
				? { glyph: "working" }
				: status === "completed"
					? { icon: "plan" }
					: { glyph: status === "failed" ? "failed" : "stopped" };
		const usage = p.usage ? ` · ${usageWords(p.usage)}` : "";
		const lines = [
			...steps.map(stepWords),
			p.error ? `Error: ${p.error}` : "",
			p.usage ? `Tokens: ${tokenWords(p.usage)} · cost ${costWords(p.usage.cost)}` : "",
			p.endedAt !== undefined ? `Took ${clock(p.endedAt - p.startedAt)}` : "",
		].filter(Boolean);
		return {
			planningId: p.planningId,
			seq: p.startSeq,
			t: this.rel(p.startedAt),
			at: p.startedAt,
			kind: p.kind,
			...(nodeId !== undefined ? { nodeId } : {}),
			...(change ? { interventionId: change.interventionId } : {}),
			status,
			text,
			...mark,
			detail: {
				head: `${repair ? "plan revision" : "planning"} ${p.planningId} · ${plural(p.calls, "model call")}${usage}`,
				text: lines.length ? lines.join("\n") : "No planner answers recorded.",
			},
		};
	}

	/**
	 * The goal change a repair's planning ran inside: the edit_goal recorded before it whose repair had not ended;
	 * else, from a server that recorded a change only once its repair applied (legacy), the first such change to the
	 * same goal after it, with no other repair's planning between them. A repair that failed or stopped under that
	 * recording has none.
	 */
	private repairChange(p: PlanningRun): RunState["goalRepairs"][number] | undefined {
		const { goalRepairs, planning } = this.state;
		const sameGoal = (nodeId: string) => p.nodeId === undefined || nodeId === p.nodeId;
		return (
			goalRepairs.findLast(
				(r) =>
					!r.legacy && r.seq < p.startSeq && (r.endSeq === undefined || p.startSeq < r.endSeq) && sameGoal(r.nodeId),
			) ??
			goalRepairs.find(
				(r) =>
					r.legacy &&
					r.seq > p.startSeq &&
					sameGoal(r.nodeId) &&
					!planning.some((q) => q.kind === "repair" && q.startSeq > p.startSeq && q.startSeq < r.seq),
			)
		);
	}

	/** A planner run or a module tool's rejection as a step of the station it belongs to (the Log row's twin). */
	private eventStep(seq: number, at: number, owner: SelId): RawEvent | undefined {
		const planning = this.plannings.find((p) => p.seq === seq);
		const where = owner === PRE && this.state.firstPlanSeq !== undefined && seq > this.state.firstPlanSeq;
		if (planning) {
			return {
				kind: "event",
				seq,
				t: at,
				...(planning.glyph ? { glyph: planning.glyph } : { icon: planning.icon }),
				...(planning.status === "running" ? { animate: true } : {}),
				...(planning.status === "failed" ? { fail: true } : {}),
				text: planning.text,
				detail: { ...(planning.glyph ? { glyph: planning.glyph } : { icon: planning.icon }), ...planning.detail },
				...(where ? { where: this.whereAt(seq) } : {}),
			};
		}
		const error = this.toolErrors.find((e) => e.seq === seq);
		if (!error) return undefined;
		const words = toolErrorWords(error);
		return {
			kind: "event",
			seq,
			t: at,
			icon: "x",
			fail: true,
			text: words.text,
			detail: { icon: "x", head: words.head, text: error.message },
			...(where ? { where: this.whereAt(seq) } : {}),
		};
	}

	/** The station a module tool's rejection belongs to: the module of its attempt, else the before-plan station. */
	private toolErrorOwner(e: ToolErrorEvent): SelId {
		return (e.attemptId ? this.state.attempts[e.attemptId]?.moduleId : undefined) ?? PRE;
	}

	/** The rows of `owner`'s Steps tab besides actions, narration and notes: planner runs (pre) and rejected module tools. */
	private eventSteps(owner: SelId, attemptId: string | undefined): RawEvent[] {
		const out: RawEvent[] = [];
		if (owner === PRE) {
			for (const p of this.plannings) {
				const step = this.eventStep(p.seq, p.at, owner);
				if (step) out.push(step);
			}
		}
		for (const e of this.toolErrors) {
			if (this.toolErrorOwner(e) !== owner) continue;
			// a module's card shows its shown attempt: a rejection inside an earlier one stays in the Log
			if (owner !== PRE && e.attemptId !== attemptId) continue;
			const step = this.eventStep(e.seq, e.t, owner);
			if (step) out.push(step);
		}
		return out;
	}

	/**
	 * A redo that never took effect, and why: the run ended (before a later redo, if any) without this redo's
	 * attempts_invalidated, so nothing was invalidated or rewound. A Stop pressed after it or a shutdown cancelled it
	 * before its restore (the code was kept), or it failed before ("Redo failed: …"). Undefined for a redo that took
	 * effect or is still being set up, and for any other end: an older server wrote a redo asked for while an end
	 * was being written before that end's run_ended, and the redo's invalidation came after it.
	 */
	private redoNotApplied(i: Intervention): "stop" | "shutdown" | "failed" | undefined {
		const seq = this.interventionSeq.get(i.interventionId);
		if (i.kind !== "revise" || seq === undefined) return undefined;
		let stopped = false;
		let ended: Extract<TraceEvent, { type: "run_ended" }> | undefined;
		for (const e of this.ctx.events) {
			if (e.seq <= seq) continue;
			if (e.type === "intervention" && e.intervention.kind === "revise") break;
			if (e.type === "attempts_invalidated" && (e.cause ?? legacyInvalidationCause(e.reason)) === "redo")
				return undefined;
			if (e.type === "intervention" && e.intervention.kind === "stop" && !ended) stopped = true;
			if (e.type === "run_ended") ended = e;
		}
		if (!ended) return undefined;
		if (ended.reason === "shutdown") return "shutdown";
		if (ended.status === "aborted" && stopped) return "stop";
		if (ended.status === "error" && ended.error?.startsWith("Redo failed")) return "failed";
		return undefined;
	}

	// ---- notes ----------------------------------------------------------------------------------

	/**
	 * Where a note or correction stands (noteDelivery): `queued` while it may still reach the agent (live only), and
	 * how it was delivered when that is worth saying (carried into a later prompt, with a continue), or why it never
	 * was. A note steered as usual has neither.
	 */
	private delivery(i: Intervention): { queued: boolean; delivery?: NoteDeliveryView } {
		const fate = noteDelivery(this.state, i);
		if (!fate || fate.status === "queued") return { queued: !!fate };
		if (fate.status === "dropped") {
			const reason = fate.reason ?? "unknown";
			return { queued: false, delivery: { kind: "dropped", reason, words: DROP_WORDS[reason] } };
		}
		if (fate.via === "boundary")
			return { queued: false, delivery: { kind: "boundary", words: "Delivered when the agent continued" } };
		if (fate.via !== "prompt") return { queued: false };
		// carried into the prompt that followed the redo or the goal change before its delivery
		const at = this.deliveredSeq.get(i.interventionId) ?? Number.POSITIVE_INFINITY;
		const cause = this.state.interventions
			.filter(
				(x) =>
					(x.kind === "revise" || x.kind === "edit_goal" || !!legacyGoalEdit(x)) &&
					(this.interventionSeq.get(x.interventionId) ?? Number.POSITIVE_INFINITY) < at,
			)
			.at(-1);
		const causeSeq = cause ? (this.interventionSeq.get(cause.interventionId) ?? -1) : -1;
		// a repair's planning is a goal change too: a server without edit_goal records none for a repair that failed
		const repairSeq = this.state.planning.findLast((p) => p.kind === "repair" && p.startSeq < at)?.startSeq ?? -1;
		const words =
			repairSeq > causeSeq
				? "Delivered after the goal change"
				: !cause
					? "Delivered with the next prompt"
					: cause.kind === "revise"
						? "Delivered with the redo prompt"
						: "Delivered after the goal change";
		return { queued: false, delivery: { kind: "carried", words } };
	}

	/**
	 * Panel.revising, only while the run is live: a goal change whose repair has not ended (from the trace, so in
	 * replay too); else, live, the server's busy state (control.busy), worded by its busyReason, or for a server that
	 * does not send one: a redo when the latest redo has had no attempt started, no goal change recorded and the
	 * agent has not acted since (it acts only once the redo is set up), else a goal change. A trace with the change
	 * gives its goal and start; the server's busySince gives the start otherwise.
	 */
	private revisingNow(): Revising | undefined {
		const { state, ctx } = this;
		if (!this.liveRun) return undefined;
		const repair = openGoalRepair(state);
		let found: Revising | undefined;
		if (repair) {
			const tree = state.plans.findLast((p) => p.tree)?.tree;
			found = {
				what: "goal",
				nodeId: repair.nodeId,
				root: tree ? tree.id === repair.nodeId : repair.nodeId === "root",
				since: repair.at,
			};
		} else if (ctx.control?.busy && !ctx.replaying) {
			// the redo being set up: the latest redo, when no attempt has started and no goal change was recorded since.
			// Not merely the latest intervention: a Stop (the server stays busy until the run has ended), a pause toggled
			// or an edit sent from another tab meanwhile does not change what the server is busy with
			const seqOf = (i: { interventionId: string }) => this.interventionSeq.get(i.interventionId) ?? -1;
			const last = state.interventions.findLast((i) => i.kind === "revise");
			const lastSeq = last ? seqOf(last) : -1;
			const lastStart = state.attemptOrder.reduce((n, id) => Math.max(n, state.attemptSeq[id]?.start ?? -1), -1);
			const goalSince = state.interventions.some(
				(i) => (i.kind === "edit_goal" || !!legacyGoalEdit(i)) && seqOf(i) > lastSeq,
			);
			// the setup ends when the agent is prompted, which the trace does not mark: the agent acting after the
			// redo's rewind (its attempts_invalidated, written once the interrupted turn has settled, so not that turn's
			// last words) means the redo is set up, e.g. busy at a hold before the redone module is a goal change there
			const invalidated = ctx.events.find((e) => e.seq > lastSeq && e.type === "attempts_invalidated");
			const rewound = invalidated?.seq;
			const acted =
				rewound !== undefined &&
				ctx.events.some(
					(e) =>
						e.seq > rewound &&
						(e.type === "boundary_paused" || e.type === "action_started" || e.type === "assistant_text"),
				);
			const redo = last && lastSeq >= 0 && lastStart < lastSeq && !goalSince && !acted ? last : undefined;
			const reason = ctx.control.busyReason ?? (redo ? "redo" : "goal_repair");
			found = { what: reason === "redo" ? "redo" : "goal" };
			if (found.what === "redo" && redo?.moduleId) found.moduleId = redo.moduleId;
			// this redo's invalidation is written: the server has started rewinding the files (it checks for a Stop
			// only before it, so a Stop now ends the run with the files as they were before the module)
			if (
				found.what === "redo" &&
				redo &&
				invalidated?.type === "attempts_invalidated" &&
				(invalidated.cause ?? legacyInvalidationCause(invalidated.reason)) === "redo"
			)
				found.rewinding = true;
			if (ctx.control.busySince !== undefined) found.since = ctx.control.busySince;
		}
		if (found?.since !== undefined) found.clock = clock(ctx.now - found.since);
		return found;
	}

	private rel(t: number | undefined): string {
		return clock((t ?? this.start) - this.start);
	}

	/** Works out where each note/correction landed: the attempt active when it was delivered (or sent). */
	private walkInterventions(): void {
		let active: string | null = null;
		const pending = new Map<string, number>(); // intervention id → index of its target event
		const activeAt: (string | null)[] = [];
		const starts: { seq: number; attemptId: string }[] = [];
		// the boundary the agent was held at, per trace position (where a note sent while held belongs)
		let held: { moduleId?: ModuleId; seq: number } | undefined;
		const heldAt: ({ moduleId?: ModuleId; seq: number } | undefined)[] = [];
		for (const event of this.ctx.events) {
			if (event.type === "attempt_started") {
				active = event.attempt.attemptId;
				starts.push({ seq: event.seq, attemptId: active });
			} else if (event.type === "attempt_ended" && active === event.attemptId) active = null;
			else if (event.type === "attempts_invalidated" && active && event.attemptIds.includes(active)) active = null;
			else if (event.type === "boundary_paused") held = { moduleId: event.moduleId, seq: event.seq };
			else if (event.type === "boundary_resumed" || event.type === "run_ended") held = undefined;
			activeAt[event.seq] = active;
			heldAt[event.seq] = held;
			if (event.type === "intervention") {
				this.interventionSeq.set(event.intervention.interventionId, event.seq);
				pending.set(event.intervention.interventionId, event.seq);
			} else if (event.type === "intervention_delivered") {
				pending.set(event.interventionId, event.seq);
				this.deliveredSeq.set(event.interventionId, event.seq);
			}
		}
		for (const intervention of this.state.interventions) {
			if (intervention.kind !== "note" && intervention.kind !== "correct") continue;
			const seq = pending.get(intervention.interventionId);
			if (seq === undefined) continue;
			const attemptId = activeAt[seq] ?? starts.find((s) => s.seq > seq)?.attemptId ?? undefined;
			const attemptModule = attemptId ? this.state.attempts[attemptId]?.moduleId : undefined;
			if (intervention.kind === "correct" && intervention.moduleId) {
				this.noteTarget.set(intervention.interventionId, {
					moduleId: intervention.moduleId,
					attemptId: attemptModule === intervention.moduleId ? attemptId : undefined,
				});
			} else if (attemptModule) {
				this.noteTarget.set(intervention.interventionId, { moduleId: attemptModule, attemptId });
			} else {
				// no attempt took it (yet): while still held, the module it continues to; else the module of the
				// boundary it was sent at; else the before-plan / outside-modules station
				const sentAt = this.interventionSeq.get(intervention.interventionId) ?? seq;
				const boundary = heldAt[sentAt];
				const pending = decision(this.state);
				const stillHeld = !!boundary && !!pending && boundary.seq === this.boundaryPausedSeq(pending.boundaryId);
				const moduleId = (stillHeld ? pending?.next : undefined) ?? boundary?.moduleId ?? PRE;
				this.noteTarget.set(intervention.interventionId, { moduleId });
			}
		}
	}

	private boundaryPausedSeq(boundaryId: string): number | undefined {
		return this.ctx.events.findLast((e) => e.type === "boundary_paused" && e.boundaryId === boundaryId)?.seq;
	}

	// ---- actions --------------------------------------------------------------------------------

	private act(action: Action): ActView {
		const cached = this.acts.get(action.actionId);
		if (cached) return cached;
		const state = this.state;
		const moduleId = action.attemptId ? (state.attempts[action.attemptId]?.moduleId ?? null) : null;
		const test = isTest(action);
		const done = action.endedAt !== undefined;
		// a redo or a goal change that stopped its attempt cut it off too (it never gets a result), as does a
		// close without finish_module while the run goes on (a goal repair that failed)
		const owner = action.attemptId ? state.attempts[action.attemptId] : undefined;
		const cut = owner?.status === "invalidated" || owner?.status === "abandoned";
		const forGoal = owner?.invalidatedBy === "goal_edit" || owner?.closedBy === "goal_revision";
		// a call the module gate refused never runs: never running, and nothing a stop cut short (the extension
		// writes `blocked` at action_started, a moment before the gate's text arrives as its result)
		const blocked = action.blocked;
		const live = !done && this.liveRun && !cut && !blocked;
		const stopped = !done && (!this.liveRun || cut) && !blocked;
		const path = actionPath(state, action);
		const args = action.args;
		const command = typeof args.command === "string" ? args.command : undefined;
		const str = (v: unknown) => (typeof v === "string" ? v : "");
		// pi rejected a call with invalid arguments (the host recorded it with none): never invent a path
		const named =
			path ??
			(action.source === "host"
				? /"(?:path|file_path)"\s*:\s*"([^"]+)"/.exec(action.resultPreview ?? "")?.[1]
				: undefined);
		const noPath = "(invalid arguments)";
		const pathCall = (tool: string) =>
			named ? `${tool}(path="${named}")` : `${tool}(${oneLine(JSON.stringify(args), 160)})`;
		let type: ActType;
		let target: string;
		let cmd: string | undefined;
		let call: string;
		switch (action.tool) {
			case "read":
				type = "read";
				target = named ?? noPath;
				call = pathCall("read");
				break;
			case "write":
			case "edit":
				type = action.tool === "write" ? "write" : "edit";
				target = named ?? noPath;
				call = pathCall(action.tool);
				break;
			case "grep":
			case "find":
				type = "bash";
				cmd = `${action.tool} ${str(args.pattern)}`.trim();
				target = cmd;
				call = `${action.tool}(pattern="${str(args.pattern)}"${args.path ? `, path="${str(args.path)}"` : ""})`;
				break;
			case "ls":
				type = "bash";
				cmd = `ls ${str(args.path)}`.trim();
				target = cmd;
				call = `ls(${args.path ? `path="${str(args.path)}"` : ""})`;
				break;
			default:
				if (command !== undefined || action.tool === "bash") {
					type = test ? "test" : "bash";
					cmd = command ?? "";
					target = test ? commandName(cmd) : oneLine(cmd, 120);
					call = `bash("${oneLine(cmd, 200)}")`;
				} else {
					type = "bash";
					target = action.tool;
					call = `${action.tool}(${oneLine(JSON.stringify(args), 160)})`;
				}
		}
		if (test) type = "test";

		let add = 0;
		let del = 0;
		let diff: CodeLine[] = [];
		if ((type === "write" || type === "edit") && done && !action.isError) {
			for (const change of action.fileChanges ?? []) {
				if (change.patch) {
					const s = diffStats(change.patch);
					add += s.add;
					del += s.del;
					diff = diff.concat(parsePatch(change.patch));
				} else if (typeof args.content === "string") {
					const lines = newFileLines(args.content);
					add += lines.length - 1;
					diff = diff.concat(lines);
				}
			}
			if (!action.fileChanges?.length && typeof args.content === "string") {
				diff = newFileLines(args.content);
				add = diff.length - 1;
			}
		}

		// a call the module gate refused never ran: why, then the gate's text the agent got back
		let out: CodeLine[];
		if (blocked) out = [["h", `  not run: ${BLOCK_WORDS[blocked]}`], ...textLines(action.resultPreview)];
		else if (type === "read") out = textLines(action.resultPreview);
		else if (type === "write" || type === "edit") out = action.isError ? textLines(action.resultPreview) : [];
		else out = outputLines(action.resultPreview, cmd ?? target);
		if (live && type !== "read") out = [...out, ["h", "  running …"]];
		if (stopped) {
			const why = forGoal ? " for your goal change" : this.stoppedByYou ? " by you" : "";
			out = [...out, ["h", `  stopped${why} before ${target} finished`]];
		}

		const view: ActView = {
			id: action.actionId,
			seq: state.actionSeq[action.actionId] ?? -1,
			t: this.rel(action.startedAt),
			at: action.startedAt,
			moduleId,
			attemptId: action.attemptId,
			tool: action.tool,
			type,
			target,
			cmd,
			path,
			lines: type === "read" && done && !blocked ? lineCount(action.resultPreview) : undefined,
			add,
			del,
			diff: capLines(diff),
			out: capLines(out),
			pass: action.test?.passed ?? 0,
			fail: (action.test?.failed ?? 0) + (action.test?.errors ?? 0),
			live,
			stopped,
			exit: !blocked && !test && done && action.isError === true,
			...(blocked ? { blocked } : {}),
			call,
			flags: this.flags.filter((f) => f.actionId === action.actionId && f.rule !== "unverified"),
		};
		this.acts.set(action.actionId, view);
		return view;
	}

	// ---- modules --------------------------------------------------------------------------------

	private version(v: ModuleVersion): VersionView {
		const by: VersionBy = v.author === "user" ? "you" : v.author === "repair" ? "repair" : "agent";
		// a version the goal repair wrote says which change it followed (the reducer marks older ones "repair")
		const repair = by === "repair" ? this.repairOf.get(`${v.moduleId}@${v.version}`) : undefined;
		return {
			v: v.version,
			by,
			t: this.rel(v.createdAt),
			text: v.instructions,
			note: repair ? `after your change to ${this.goalWords(repair.nodeId)}` : v.reason,
		};
	}

	/** `goal M2`, or `the request` when `nodeId` is the root of the plan's goal tree. */
	private goalWords(nodeId: string): string {
		const tree = this.state.plans.findLast((p) => p.tree)?.tree;
		return goalTarget({ nodeId, root: tree ? tree.id === nodeId : nodeId === "root" });
	}

	private tests(actions: ActView[]): TestsView | null {
		const latest = actions.filter((a) => a.type === "test" && !a.blocked).at(-1);
		if (!latest) return null;
		return { pass: latest.pass, fail: latest.fail, live: latest.live, stopped: latest.stopped, act: latest };
	}

	private files(attempt: Attempt | null): FileView[] {
		return fileStats(this.state, attempt).map((f) => ({ ...f, diff: capLines(parsePatch(f.patch)) }));
	}

	private steps(
		owner: SelId,
		actions: ActView[],
		narration: { seq: number; t: number; text: string; where?: string }[],
	): StepView[] {
		type Raw =
			| { kind: "act"; seq: number; act: ActView }
			| { kind: "say"; seq: number; t: number; text: string; where?: string }
			| {
					kind: "you";
					seq: number;
					t: number;
					what: "note" | "correct";
					text: string;
					queued: boolean;
					delivery?: NoteDeliveryView;
					id: string;
					attemptN?: number;
					attemptCause?: "goal_edit";
			  }
			| RawEvent;
		const shown = this.state.modules[owner] ? this.shownAttempt(owner)?.attemptId : undefined;
		const raw: Raw[] = [
			...actions.map((act): Raw => ({ kind: "act", seq: act.seq, act })),
			...narration.map((n): Raw => ({ kind: "say", seq: n.seq, t: n.t, text: n.text, where: n.where })),
			// planner runs (pre) and module tools' rejections: the Log's rows, here too
			...this.eventSteps(owner, shown),
		];
		for (const i of this.state.interventions) {
			if (i.kind !== "note" && i.kind !== "correct") continue;
			const target = this.noteTarget.get(i.interventionId);
			if (!target || target.moduleId !== owner) continue;
			// what reached an attempt a redo replaced stays reviewable here, marked with that attempt
			const replaced = target.attemptId && shown && target.attemptId !== shown ? target.attemptId : undefined;
			const { queued, delivery } = this.delivery(i);
			raw.push({
				kind: "you",
				seq: this.interventionSeq.get(i.interventionId) ?? 0,
				t: i.at,
				what: i.kind,
				text: i.note ?? "",
				queued,
				...(delivery ? { delivery } : {}),
				id: i.interventionId,
				attemptN: replaced ? this.state.attempts[replaced]?.n : undefined,
				...(replaced && this.keptByGoalEdit(this.state.attempts[replaced])
					? { attemptCause: "goal_edit" as const }
					: {}),
			});
		}
		raw.sort((a, b) => a.seq - b.seq);
		const out: StepView[] = [];
		for (let i = 0; i < raw.length; i++) {
			const r = raw[i] as Raw;
			// runs of 2+ finished, successful reads fold; a failed, running, cut-off or refused read stays its own row
			const foldable = (x: Raw) =>
				x.kind === "act" && x.act.type === "read" && !x.act.exit && !x.act.live && !x.act.stopped && !x.act.blocked;
			if (foldable(r)) {
				let j = i;
				const items: ActView[] = [];
				for (; j < raw.length; j++) {
					const next = raw[j] as Raw;
					if (next.kind !== "act" || !foldable(next)) break;
					items.push(next.act);
				}
				if (items.length >= 2) {
					const first = items[0] as ActView;
					out.push({ kind: "fold", key: `${owner}:fold:${first.id}`, seq: first.seq, t: first.t, items });
					i = j - 1;
					continue;
				}
			}
			if (r.kind === "act") out.push({ kind: "act", key: `${owner}:${r.act.id}`, seq: r.seq, t: r.act.t, act: r.act });
			else if (r.kind === "event") out.push({ ...r, key: `${owner}:ev:${r.seq}`, t: this.rel(r.t) });
			else if (r.kind === "say")
				out.push({
					kind: "say",
					key: `${owner}:say:${r.seq}`,
					seq: r.seq,
					t: this.rel(r.t),
					text: r.text,
					...(r.where ? { where: r.where } : {}),
				});
			else
				out.push({
					kind: "you",
					key: `${owner}:you:${r.id}`,
					seq: r.seq,
					t: this.rel(r.t),
					what: r.what,
					text: r.text,
					queued: r.queued,
					...(r.delivery ? { delivery: r.delivery } : {}),
					interventionId: r.id,
					...(r.attemptN ? { attemptN: r.attemptN } : {}),
					...(r.attemptN && r.attemptCause ? { attemptCause: r.attemptCause } : {}),
				});
		}
		return out;
	}

	private shownAttempt(id: ModuleId): Attempt | undefined {
		return currentAttempt(this.state, id) ?? attemptsOf(this.state, id).at(-1);
	}

	/** `hold`: the server is busy (a goal repair or a redo setup): nothing can be changed, corrected or redone now. */
	private module(id: ModuleId, plan: ModuleId[], live: boolean, serverHeld: boolean, hold: boolean): ModView {
		const state = this.state;
		const module = state.modules[id];
		if (!module) throw new Error(`unknown module ${id}`);
		const latest = module.latest;
		const attempt = this.shownAttempt(id);
		const status = displayStatus(state, id);
		// replaced: by a redo (rewound) or by your goal change (its files stay, it runs again); a goal change's
		// attempt that a later redo rewound past lost its files too, as a redo's would
		const last = attemptsOf(state, id).at(-1);
		const replacedBy =
			status === "replaced" && last
				? last.invalidatedBy === "goal_edit" && !this.keptByGoalEdit(last)
					? "redo"
					: last.invalidatedBy
				: undefined;
		// the agent left it open: the unverified shape, but not "done"
		// (one the repaired plan dropped does not run again)
		const statusLabel =
			status === "unverified" && attempt && neverFinished(state, attempt)
				? NEVER_FINISHED_LABEL
				: replacedBy === "goal_edit"
					? plan.includes(id)
						? GOAL_EDIT_LABEL
						: GOAL_DROP_LABEL
					: STATUS_LABEL[status];
		// a finished module shows the definition its attempt ran (a later re-plan may restate it); one that
		// has not started (or was replaced) shows the latest, which its next attempt will use
		const ended = !!attempt && attempt.status !== "running" && status !== "pending" && status !== "replaced";
		const ran = (ended && module.versions.find((v) => v.version === attempt?.moduleVersion)) || latest;
		const actions = attempt ? actionsOf(state, attempt.attemptId).map((a) => this.act(a)) : [];
		const narration = attempt ? state.narration.filter((n) => n.attemptId === attempt.attemptId) : [];
		const flags = this.flags.filter((f) => f.moduleId === id);
		const deps = latest.dependsOn.filter((d) => plan.includes(d) && d !== id);
		const dependents = plan.filter((other) => state.modules[other]?.latest.dependsOn.includes(id) && other !== id);
		const versions = module.versions.map((v) => this.version(v));
		// a test run an abort killed before it printed counts is no result (derive leaves it out too); the steps
		// still list it
		const tests = this.tests(
			attempt
				? actions.filter((a) => {
						const action = state.actions[a.id];
						return !action || !interruptedTest(attempt, action);
					})
				: actions,
		);
		const files = attempt ? this.files(attempt) : [];
		const looked: string[] = [];
		// a read the gate refused looked at nothing
		for (const a of actions)
			if (a.type === "read" && !a.blocked && a.path && !looked.includes(a.path)) looked.push(a.path);
		const crit = criteria(state, id).map((c) => ({ text: c.text, st: c.status }));
		const end = attempt?.endedAt;
		const durEnd = end ?? (attempt ? this.endTime : undefined);
		const rewindable = !!attempt && !!attempt.startEntryId && !!attempt.startCheckpoint;
		const canChange = live && !hold && (status === "pending" || status === "replaced");
		const canCorrect = live && !hold && status === "working";
		const canRedo = serverHeld && !hold && rewindable && status !== "pending" && status !== "replaced";
		const primary =
			status === "pending" || status === "replaced"
				? canChange
					? "change"
					: null
				: status === "working"
					? canCorrect
						? "correct"
						: canRedo
							? "redo"
							: null
					: canRedo
						? "redo"
						: null;
		const view: ModView = {
			id,
			isPre: false,
			title: latest.title,
			short: shortLabel(latest),
			deps,
			dependents,
			goal: ran.purpose,
			instr: ran.instructions,
			status,
			statusLabel,
			...(replacedBy ? { replacedBy } : {}),
			flag: flags.length > 0,
			flags,
			start: attempt ? this.rel(attempt.startedAt) : undefined,
			end: end !== undefined ? this.rel(end) : undefined,
			dur: attempt && durEnd !== undefined ? clock(durEnd - attempt.startedAt) : undefined,
			criteria: crit,
			files,
			tests,
			looked,
			actions,
			steps: this.steps(id, actions, narration),
			versions,
			cur: this.version(ran),
			attempts: attemptsOf(state, id).map((a) => ({
				attemptId: a.attemptId,
				n: a.n,
				status: a.status,
				...(a.status === "abandoned" && a.closedBy ? { closedBy: a.closedBy } : {}),
				replaced: a.status === "invalidated",
				...(this.keptByGoalEdit(a) ? { cause: "goal_edit" as const } : {}),
				current: a.attemptId === attempt?.attemptId,
			})),
			attemptId: attempt?.attemptId,
			attemptN: attempt?.n,
			startSeq: attempt ? state.attemptSeq[attempt.attemptId]?.start : undefined,
			inPlan: module.inPlan,
			canChange,
			canCorrect,
			canRedo,
			primary,
			evidenceText: "",
			depsText: "",
			desc: "",
			tip: "",
		};
		view.evidenceText = evidenceText(view);
		view.depsText = depsText(view);
		// after a redo the shown evidence is the replaced attempt's, not current work; after a goal change it is
		// an earlier attempt's, whose files are still there
		const evidence =
			status === "replaced" && view.evidenceText
				? `${replacedBy === "goal_edit" ? "earlier attempt, files kept" : "replaced attempt"}: ${view.evidenceText}`
				: view.evidenceText;
		view.desc = [evidence, view.depsText].filter(Boolean).join(" · ");
		view.tip = `${id} · ${view.title} — ${statusLabel}${view.desc ? ` · ${view.desc}` : ""}`;
		return view;
	}

	private pre(): ModView {
		const state = this.state;
		const firstPlanSeq = state.firstPlanSeq ?? Number.POSITIVE_INFINITY;
		const actions = actionsOf(state, null).map((a) => this.act(a));
		// work outside modules after the plan; a call the gate refused there did not run, so it is none (T5)
		const outside = actions.some((a) => a.seq > firstPlanSeq && !a.blocked);
		// where each call happened, once any came after the plan (a refused one too: its step says where)
		if (actions.some((a) => a.seq > firstPlanSeq))
			for (const a of actions) a.where = a.seq < firstPlanSeq ? "before plan" : this.whereAt(a.seq);
		// unassigned narration after the plan (between modules, the final report, acknowledgments) belongs
		// here too, tagged with where it happened as unassigned actions are
		const narration = state.narration
			.filter((n) => n.attemptId === null)
			.map((n) => (n.seq > firstPlanSeq ? { ...n, where: this.whereAt(n.seq) } : n));
		const flags = this.flags.filter((f) => !f.moduleId);
		// what it read and ran: the calls that ran (a refused call is counted apart)
		const ran = actions.filter((a) => !a.blocked);
		const blocked = actions.length - ran.length;
		const reads = ran.filter((a) => a.type === "read");
		const looked: string[] = [];
		for (const a of reads) if (a.path && !looked.includes(a.path)) looked.push(a.path);
		const commands = ran.filter((a) => a.type === "bash" || a.type === "test");
		const planAt = state.firstPlanSeq !== undefined ? this.ctx.events[state.firstPlanSeq]?.t : undefined;
		const tipParts = [
			looked.length ? `read ${looked.join(", ")}` : "",
			commands.length ? `ran ${[...new Set(commands.map((c) => c.target))].join(", ")}` : "",
			blocked ? `${plural(blocked, "call")} blocked (not run)` : "",
		].filter(Boolean);
		const descParts = [
			reads.length ? `Read ${plural(looked.length, "file")}` : "",
			commands.length ? `ran ${plural(commands.length, "command")}` : "",
			blocked ? `${blocked} blocked` : "",
		].filter(Boolean);
		const title = outside ? "Outside modules" : "Before plan";
		const files = this.files(null);
		const desc = descParts.join(", ");
		return {
			id: PRE,
			isPre: true,
			title,
			short: "",
			deps: [],
			dependents: [],
			goal: this.task(),
			instr: "",
			status: "pre",
			statusLabel: STATUS_LABEL.pre,
			flag: flags.length > 0,
			flags,
			criteria: [],
			files,
			tests: this.tests(actions),
			looked,
			actions,
			steps: this.steps(PRE, actions, narration),
			versions: [],
			cur: { v: 0, by: "agent", t: "0:00", text: this.task() },
			attempts: [],
			inPlan: true,
			canChange: false,
			canCorrect: false,
			canRedo: false,
			primary: null,
			evidenceText: desc,
			depsText: "",
			desc: desc.charAt(0).toUpperCase() + desc.slice(1),
			tip: tipParts.length ? `${title}: ${tipParts.join(" · ")}` : title,
			span: outside ? undefined : `0:00–${planAt !== undefined ? this.rel(planAt) : this.rel(this.endTime)}`,
			...(this.plannings.length ? { planning: this.plannings } : {}),
		};
	}

	/** For an unassigned action after the plan: `after Mk` (the latest attempt that ended before it) or `after plan`. */
	private whereAt(seq: number): string {
		let last: string | undefined;
		for (const id of this.state.attemptOrder) {
			const end = this.state.attemptSeq[id]?.end;
			if (end !== undefined && end < seq) last = this.state.attempts[id]?.moduleId;
		}
		return last ? `after ${last}` : "after plan";
	}

	private task(): string {
		const first = firstLine(this.state.prompt ?? "");
		// a benchmark prompt starts with the issue text: the instance id names it better than its first line
		const instance = this.ctx.benchmark?.instance;
		if (instance && (!first || first.length > TASK_MAX)) return instance;
		return first || this.state.run?.taskId || "";
	}

	// ---- build ----------------------------------------------------------------------------------

	build(): Panel {
		const { state, ctx } = this;
		const live = this.liveRun && !!ctx.control?.live && !ctx.replaying;
		const serverHeld = !!ctx.control?.live && !ctx.replaying;
		const ids = planModules(state);
		const byId: Record<SelId, ModView> = {};
		const pre = this.pre();
		byId[PRE] = pre;
		// while the plan is revised or a redo is set up, controls wait (the server refuses them): Stop only
		const hold = !!ctx.control?.busy || !!this.revising;
		for (const id of state.moduleOrder) byId[id] = this.module(id, ids, live, serverHeld, hold);
		const modules = ids.flatMap((id) => byId[id] ?? []);
		const edges: [ModuleId, ModuleId][] = [];
		for (const m of modules) for (const d of m.deps) edges.push([d, m.id]);
		// the agent is streaming (in a module, re-planning, or writing its report), not held at a boundary
		const running = live && state.status === "running";
		const panelBase = {
			runId: state.run?.runId,
			taskId: state.run?.taskId,
			variant: state.run?.variant,
			model: state.run?.model,
			task: this.task(),
			prompt: state.prompt ?? "",
			status: state.status,
			live,
			serverHeld,
			replaying: ctx.replaying,
			busy: !!ctx.control?.busy,
			...(this.revising ? { revising: this.revising } : {}),
			running,
			startedAt: state.startedAt,
			pre,
			modules,
			ids,
			byId,
			edges,
			flags: this.flags,
			plan: state.plans.length
				? { version: state.plans.at(-1)?.version ?? 1, count: state.plans.at(-1)?.moduleOrder.length ?? 0 }
				: undefined,
		};
		const now = this.now(byId, modules, live);
		const events = this.events(byId);
		const panel: Panel = {
			...panelBase,
			now,
			events,
			goalChanges: this.goalChanges,
			summary: this.liveRun || state.status === "idle" ? undefined : this.summary(byId, now.runClock),
			defaultSel: this.defaultSel(now),
			between: this.between(),
			overview: this.overview(modules, now),
		};
		return panel;
	}

	private overview(modules: ModView[], now: NowView): PlanOverview | undefined {
		const plan = this.state.plans.at(-1);
		if (!plan || (!modules.length && !plan.tree)) return undefined;
		// before any work has started; a re-plan mid-run (even one that drops every module that ran) opens
		// only while you are asked to look at it
		const fresh = this.state.attemptOrder.length === 0;
		// a goal repair's plan: what it changed, marked until each module runs again; the first hold after it
		// (the host's review hold after the plan, or an older server's armed pause before the next module) is
		// where you review it, so the overview opens there too
		const changes = planChanges(this.state, this.ctx.events);
		const repairHold =
			!!now.decision &&
			(this.state.pendingBoundary?.cause === "goal_repair" ||
				(!!changes && !this.state.attemptOrder.some((id) => (this.state.attemptSeq[id]?.start ?? -1) > changes.seq)));
		const rows = modules.map((m): OverviewRow => {
			const checks = m.criteria.map((c) => c.text);
			const yours = m.cur.by === "you" ? m.cur.v : undefined;
			const change = changes?.marks[m.id];
			// a module set aside already says it runs again (its status words)
			const marked = change && change !== "rerun" ? CHANGE_WORDS[change] : "";
			const desc = [
				marked,
				m.deps.length ? `needs ${joinAnd(m.deps)}` : "",
				checks.length ? `done when: ${checks.join("; ")}` : "",
				yours ? `instructions v${yours} by you` : "",
			]
				.filter(Boolean)
				.join(" · ");
			return {
				id: m.id,
				title: m.title,
				goal: m.goal,
				status: m.status,
				...(m.replacedBy ? { replacedBy: m.replacedBy } : {}),
				deps: m.deps,
				checks,
				yours,
				canChange: m.canChange,
				label: `${m.id} ${m.title}, ${m.statusLabel}${marked ? `, ${marked}` : ""}`,
				statusLabel: m.statusLabel,
				desc: desc.charAt(0).toUpperCase() + desc.slice(1),
				...(change ? { change } : {}),
			};
		});
		const lead = planLead(plan);
		return {
			version: plan.version,
			expand: this.liveRun && (fresh || now.decision?.boundary === "after_plan" || repairHold),
			rationale: planReason(plan),
			...(lead
				? {
						lead: {
							by: lead.by,
							text: lead.by === "you" ? `Re-planned ${lead.head}` : lead.text,
						},
					}
				: {}),
			rows,
			tree: plan.tree ?? {
				id: "root",
				goal: this.state.prompt?.trim() || "User request",
				description: "",
				input: [],
				output: [],
				children: rows.map((row) => ({
					id: `goal-${row.id}`,
					goal: row.title,
					description: row.goal,
					input: [],
					output: [],
					moduleId: row.id,
					children: [],
				})),
			},
			...(changes ? { changes } : {}),
		};
	}

	private between(): Panel["between"] {
		const state = this.state;
		if (state.status !== "running" || state.activeAttemptId || state.pendingBoundary || !state.plans.length)
			return undefined;
		if (stoppedByYou(state)) return undefined; // stopping: the run ends next, the agent is not heading anywhere
		if (this.revising) return undefined; // the plan is being revised or a redo set up: the agent waits for it
		const slot = pauseSlot(state);
		if (!slot || slot.boundary === "after_finish") return undefined;
		return slot.boundary === "before_start" && slot.moduleId
			? { after: slot.after, next: slot.moduleId }
			: { after: slot.after };
	}

	private defaultSel(now: NowView): SelId | null {
		const state = this.state;
		if (!this.liveRun) return state.status === "idle" ? PRE : null;
		// a redo being set up: the module it starts from (a goal repair names no module)
		if (now.kind === "revising" && now.module) return now.module.id;
		if (now.kind === "working" || now.kind === "waiting") {
			const d = now.decision;
			if (d) return (d.boundary === "before_start" ? d.moduleId : d.after) ?? d.moduleId ?? d.next ?? PRE;
			return now.module?.id ?? PRE;
		}
		const last = state.attemptOrder.at(-1);
		const lastModule = last ? state.attempts[last]?.moduleId : undefined;
		if (lastModule && planModules(state).includes(lastModule)) return lastModule;
		/* after the plan, before the first module has started: the module about to run, not back to before-plan */
		return this.between()?.next ?? PRE;
	}

	private now(byId: Record<SelId, ModView>, modules: ModView[], live: boolean): NowView {
		const state = this.state;
		const ctx = this.ctx;
		const runTime = Math.max(0, this.endTime - this.start);
		const active = state.activeAttemptId ? state.attempts[state.activeAttemptId] : undefined;
		const pending = state.pendingBoundary;
		const raw = decision(state);
		let kind: NowKind;
		if (pending && raw) kind = "waiting";
		else if (state.status === "running" && active) kind = "working";
		else if (state.status === "running" || state.status === "paused" || state.status === "idle") kind = "starting";
		else if (state.status === "aborted") kind = "stopped";
		else if (state.status === "error") kind = "error";
		else kind = "finished";
		// the plan is being revised (or a redo set up): the agent does not run, also while a hold the repair
		// ended is still on record or the module it interrupted is still open
		const revising = this.revising;
		if (revising && kind !== "stopped" && kind !== "finished" && kind !== "error") kind = "revising";

		let module: ModView | undefined;
		let stoppedWhere: "in" | "before" | undefined;
		if (kind === "revising") module = revising?.moduleId ? byId[revising.moduleId] : undefined;
		else if (kind === "working" && active) module = byId[active.moduleId];
		else if (kind === "waiting" && raw) {
			const id = raw.boundary === "before_start" ? raw.moduleId : (raw.after ?? undefined);
			module = id ? byId[id] : undefined;
		} else if (kind === "stopped" || kind === "error") {
			// the module whose attempt the run ended in (closed at the end, or still running in older traces);
			// else the one it would start next; a module the agent itself finished as failed only when neither applies
			const open = endedInAttempt(state);
			// an incomplete plan names its first unfinished module: the bar names that one too, so the title and the
			// `next Mk` pill agree (the agent may have skipped it, or finished it as failed and gone on)
			const endNext = kind === "error" && isIncompletePlan(state) && state.endNext ? byId[state.endNext] : undefined;
			const next = open || endNext ? undefined : nextModule(state, lastEnded(state)?.moduleId);
			const failed = kind === "error" ? modules.findLast((m) => m.status === "failed") : undefined;
			if (open) {
				module = byId[open.moduleId];
				stoppedWhere = module ? "in" : undefined;
			} else if (endNext) {
				module = endNext;
				// a module the agent finished as failed: the run ended in it; else before it (nothing has run there)
				stoppedWhere = endNext.status === "failed" ? "in" : "before";
			} else if (next) {
				module = byId[next];
				stoppedWhere = module ? "before" : undefined;
			} else if (failed) {
				module = failed;
				stoppedWhere = "in";
			}
		}

		// a planner run in progress: the goal tree being built (before the plan, or a re-plan between modules or inside
		// one: plan_modules takes no module), or a goal repair's revision; no action runs meanwhile
		const run = kind === "starting" || kind === "working" || kind === "revising" ? activePlanning(state) : undefined;
		const planning: NowPlanning | undefined = run
			? {
					kind: run.kind,
					...(run.nodeId !== undefined ? { nodeId: run.nodeId } : {}),
					checked: run.checked,
					pending: run.pending,
					since: run.startedAt,
					clock: clock(ctx.now - run.startedAt),
				}
			: undefined;

		const current = currentAction(state);
		const actView = current ? this.act(current) : undefined;
		const action: NowAction | undefined =
			actView && this.liveRun && !planning
				? {
						id: actView.id,
						type: actView.type,
						icon: actView.type === "test" ? "term" : ACT_ICON[actView.type],
						object: actView.type === "bash" ? commandName(actView.cmd ?? actView.target) : actView.target,
						label: "",
					}
				: undefined;
		if (action) action.label = `Current action: ${NOW_VERB[actView?.type ?? "bash"]} ${action.object}`;

		let decisionView: DecisionView | undefined;
		if (kind === "waiting" && raw) decisionView = { ...raw, ...this.decisionExtras(raw, byId) };

		// no pause can be armed while the plan is revised: the agent is not heading to any boundary
		const slot =
			live && kind !== "revising" ? (pauseSlot(state) ?? (raw ? this.slotAfterContinue(raw) : undefined)) : undefined;
		const next = kind === "working" && active ? nextModule(state, active.moduleId) : undefined;
		const queued: QueuedNote[] = queuedNotes(state).map((i) => ({
			interventionId: i.interventionId,
			kind: i.kind === "correct" ? "correct" : "note",
			moduleId: i.moduleId,
			text: i.note ?? "",
			t: this.rel(i.at),
		}));
		const held = kind === "waiting";
		const continuesTo = decisionView?.next ? ` to ${decisionView.next}` : "";
		const when = held
			? `Reaches the agent when it continues${continuesTo}`
			: action
				? `Reaches the agent after its current step (${action.object})`
				: "Reaches the agent after its current step";
		const reaches = held ? "when it continues" : action ? `after ${action.object}` : "after its current step";
		return {
			kind,
			module,
			stoppedWhere,
			action,
			wait: held && pending ? Math.max(0, ctx.now - pending.since) : 0,
			waitClock: clock(held && pending ? ctx.now - pending.since : 0),
			runTime,
			runClock: clock(runTime),
			next: next ? byId[next] : undefined,
			progress: modules.map((m) => ({ id: m.id, status: m.status })),
			flags: this.flags,
			// the automatic pause after the first plan holds the agent just as an armed one does
			armed:
				live &&
				kind !== "revising" &&
				(!!ctx.control?.pauseAtBoundary || (!!ctx.control?.pauseAfterPlan && state.plans.length === 0)),
			slot,
			slotLabel: slot ? slotLabel(slot) : undefined,
			decision: decisionView,
			queued,
			when,
			reaches,
			error: kind === "error" ? state.error : undefined,
			incomplete: kind === "error" && isIncompletePlan(state) ? { next: state.endNext } : undefined,
			detail: this.liveRun ? undefined : state.endDetail,
			...(kind === "revising" && revising ? { revising } : {}),
			...(planning ? { planning } : {}),
		};
	}

	/**
	 * While the agent is held, the boundary an armed pause would hold it at after Continue: after Mk
	 * when held before Mk starts; before the next module when held after the plan or after a module.
	 */
	private slotAfterContinue(d: Decision): Slot | undefined {
		if (d.boundary === "before_start" && d.moduleId) {
			return { after: d.moduleId, boundary: "after_finish", moduleId: d.moduleId };
		}
		if (!d.next) return undefined;
		const order = planModules(this.state);
		const i = order.indexOf(d.next);
		return { after: i > 0 ? (order[i - 1] ?? null) : null, boundary: "before_start", moduleId: d.next };
	}

	private decisionExtras(raw: Decision, byId: Record<SelId, ModView>): Omit<DecisionView, keyof Decision> {
		const nextMod = raw.next ? byId[raw.next] : undefined;
		const redoMod = raw.redo ? byId[raw.redo.moduleId] : undefined;
		let what: WhatHappened;
		if (raw.boundary === "after_plan") {
			const count = this.state.plans.at(-1)?.moduleOrder.length ?? 0;
			const text = `Plan v${this.state.plans.at(-1)?.version ?? 1} · ${plural(count, "module")}`;
			what = { icon: "plan", text, label: text, tip: text };
		} else if (raw.boundary === "before_start") {
			const text = `About to start ${raw.moduleId ?? ""}`.trim();
			what = { glyph: "pending", text, label: text, tip: text };
		} else {
			const held = raw.after ? byId[raw.after] : undefined;
			const status = held?.status ?? "pending";
			const label = `${raw.after ?? ""} ${STATUS_SENTENCE[status]}`.trim();
			what = {
				glyph: status,
				mod: raw.after ?? undefined,
				text: STATUS_PHRASE[status],
				label,
				tip: held?.flags[0]?.text ?? label,
			};
		}
		return { nextMod, redoMod, what };
	}

	// ---- log ------------------------------------------------------------------------------------

	private events(byId: Record<SelId, ModView>): LogEvent[] {
		const state = this.state;
		const rows: LogEvent[] = [];
		const latestPlan = state.plans.at(-1)?.version;
		// the run is over (the panel has its summary): a goal branch left partly done reads as unfinished
		const ended = !this.liveRun && state.status !== "idle";
		let active: string | null = null;
		let planned = false;
		// the plan's modules at this point of the trace (a goal repair's invalidation follows its plan)
		let planOrder: readonly ModuleId[] = [];
		// a goal repair's plan came and nothing has started or held since: the next hold is where you review it
		// (an older server records no cause on that hold: it is its armed pause before the next module, or the hold
		// after the agent's re-plan)
		let reviewNext = false;
		const startSeqs = this.ctx.events.filter((e) => e.type === "attempt_started");
		// a redo after the run ended appends a second audit and run end: later repeats get their seq as a suffix
		const used = new Set<string>();
		const row = (r: Omit<LogEvent, "flags" | "flag">) => {
			const id = used.has(r.id) ? `${r.id}:${r.seq}` : r.id;
			used.add(id);
			rows.push({ ...r, id, flags: [], flag: false });
		};
		for (const event of this.ctx.events) {
			const t = this.rel(event.t);
			const seq = event.seq;
			switch (event.type) {
				case "run_started":
					row({
						id: "run0",
						seq,
						t,
						mod: "run",
						type: "run",
						icon: "playc",
						text: "Run started",
						detail: { kind: "text", icon: "playc", head: "task", text: event.prompt },
					});
					break;
				case "plan_version": {
					planned = true;
					planOrder = event.plan.moduleOrder;
					const n = event.plan.moduleOrder.length;
					const items = event.plan.moduleOrder.map((id): PlanItem => {
						const v =
							event.modules.find((m) => m.moduleId === id) ??
							state.modules[id]?.versions.filter((x) => x.createdAt <= event.t).at(-1) ??
							state.modules[id]?.latest;
						return {
							id,
							title: v?.title ?? id,
							deps: (v?.dependsOn ?? []).filter((d) => event.plan.moduleOrder.includes(d)),
							goal: v?.purpose ?? "",
							criteria: v?.validation ?? [],
							text: v?.instructions ?? "",
						};
					});
					// an older trace's repair plan has no recorded cause: the reducer's classifier finds it, as here
					const cause = planCause(event.plan, event.modules);
					// a repair's plan: the next hold reviews it (an agent's re-plan before that hold keeps it so; a
					// plan a redo restored undoes it)
					if (cause?.kind === "goal_edit") reviewNext = true;
					else if (cause?.kind === "redo_restore") reviewNext = false;
					const lead = planLead({ ...event.plan, cause });
					const repaired =
						cause?.kind === "goal_edit"
							? cause.nodeId && event.plan.tree?.id === cause.nodeId
								? " · after your change to the request"
								: ` · after your goal change${cause.nodeId ? ` (${cause.nodeId})` : ""}`
							: "";
					row({
						id: `plan:${event.plan.version}`,
						seq,
						t,
						mod: "plan",
						type: "plan",
						icon: "plan",
						text: `Plan v${event.plan.version} · ${plural(n, "module")}${repaired}`,
						detail: {
							kind: "plan",
							version: event.plan.version,
							rationale: planReason(event.plan),
							...(lead ? { lead } : {}),
							modules: items,
							tree: event.plan.tree
								? goalView(event.plan.tree, event.plan.version === latestPlan ? { byId, ended } : undefined)
								: undefined,
						},
						kind: "plan",
						current: event.plan.version === latestPlan,
					});
					break;
				}
				case "module_version": {
					const m = event.module;
					const by = this.version(m).by;
					row({
						id: `v:${m.moduleId}:${m.version}`,
						seq,
						t,
						mod: m.moduleId,
						type: "plan",
						icon: byIcon(by),
						text: `${m.moduleId} instructions v${m.version} · by ${byWords(by)}`,
						detail: { kind: "versions", moduleId: m.moduleId },
						moduleId: m.moduleId,
					});
					break;
				}
				case "attempt_started": {
					const a = event.attempt;
					active = a.attemptId;
					reviewNext = false;
					const m = state.modules[a.moduleId];
					const v = m?.versions.find((x) => x.version === a.moduleVersion) ?? m?.latest;
					row({
						id: `s:${a.attemptId}`,
						seq,
						t,
						mod: a.moduleId,
						type: "module",
						icon: "playc",
						text: `Start ${a.moduleId} · ${v?.title ?? a.moduleId}${a.n > 1 ? ` #${a.n}` : ""}`,
						detail: v ? { kind: "start", moduleId: a.moduleId, version: this.version(v) } : { kind: "none" },
						kind: "start",
						moduleId: a.moduleId,
						attemptId: a.attemptId,
						current:
							byId[a.moduleId]?.attemptId === a.attemptId && state.attempts[a.attemptId]?.status !== "invalidated",
					});
					break;
				}
				case "attempt_ended": {
					if (active === event.attemptId) active = null;
					const a = state.attempts[event.attemptId];
					if (!a) break;
					const status = this.endStatus(a, event.status);
					// closed without finish_module: worded from why (older traces without a cause read as before)
					const close = event.status === "abandoned" ? closeWords(a.closedBy, a.moduleId) : undefined;
					row({
						id: `f:${a.attemptId}`,
						seq,
						t,
						mod: a.moduleId,
						type: "module",
						glyph: status,
						text: close?.row ?? `Finish ${a.moduleId} · ${status}`,
						detail: {
							kind: "finish",
							moduleId: a.moduleId,
							attemptId: a.attemptId,
							criteria: this.attemptCriteria(a),
							summary: event.summary ?? close?.text,
							...(event.status === "abandoned" ? { closed: true } : {}),
						},
						kind: "finish",
						moduleId: a.moduleId,
						attemptId: a.attemptId,
						current: byId[a.moduleId]?.attemptId === a.attemptId && a.status !== "invalidated",
					});
					break;
				}
				case "attempts_invalidated": {
					if (active && event.attemptIds.includes(active)) active = null;
					const names = event.attemptIds.map((id) => {
						const a = state.attempts[id];
						return a ? `${a.moduleId} #${a.n}` : id;
					});
					const goal = (event.cause ?? legacyInvalidationCause(event.reason)) === "goal_edit";
					if (goal) {
						// your goal change: nothing was rewound, the files stay and these modules run again, except one
						// the repaired plan no longer has (the repair re-planned its goal under other modules)
						const node = this.invalidationGoal(event.interventionId, event.reason);
						const modules = [...new Set(event.attemptIds.flatMap((id) => state.attempts[id]?.moduleId ?? []))];
						const planned = event.attemptIds.map((id) => {
							const moduleId = state.attempts[id]?.moduleId;
							return !moduleId || planOrder.includes(moduleId);
						});
						const again = names.filter((_, i) => planned[i]);
						const gone = names.filter((_, i) => !planned[i]);
						const dropped = modules.filter((id) => !planOrder.includes(id));
						const rerun = modules.length - dropped.length;
						const what = [
							again.length ? `Runs again: ${again.join(", ")}` : "",
							gone.length ? `${again.length ? "dropped" : "Dropped"}: ${gone.join(", ")}` : "",
						]
							.filter(Boolean)
							.join(" · ");
						row({
							id: `x:${seq}`,
							seq,
							t,
							mod: "run",
							type: "run",
							glyph: "replaced",
							text: `${what}${node ? ` (${goalTarget(node)} changed)` : ""}`,
							detail: {
								kind: "text",
								glyph: "replaced",
								head: names.join(", "),
								text: [
									event.reason,
									`Files are kept${rerun ? `; ${rerun > 1 ? "the modules run" : "the module runs"} again` : ""}.`,
									dropped.length ? `No longer in the plan: ${joinAnd(dropped)}.` : "",
								]
									.filter(Boolean)
									.join("\n"),
							},
							mods: modules,
						});
						break;
					}
					row({
						id: `x:${seq}`,
						seq,
						t,
						mod: "run",
						type: "run",
						glyph: "replaced",
						text: `Replaced ${names.join(", ")}`,
						detail: { kind: "text", glyph: "replaced", head: names.join(", "), text: event.reason },
					});
					break;
				}
				case "action_started": {
					const action = state.actions[event.action.actionId];
					if (!action) break;
					const act = this.act(action);
					row({
						id: `a:${act.id}`,
						seq,
						t,
						mod: act.moduleId ?? PRE,
						type: act.type === "write" ? "edit" : act.type,
						// a call the module gate refused never ran: not a failure, and nothing it did
						icon: act.blocked ? "x" : ACT_ICON[act.type],
						text: act.blocked
							? `Blocked · ${VERB[act.type]} ${act.target} (not run)`
							: `${VERB[act.type]} ${act.target}${act.live ? " · running" : act.stopped ? " · stopped" : ""}`,
						detail: { kind: "act", act },
						act,
						moduleId: act.moduleId ?? undefined,
						attemptId: act.attemptId ?? undefined,
					});
					break;
				}
				case "assistant_text": {
					const moduleId = event.attemptId ? state.attempts[event.attemptId]?.moduleId : undefined;
					row({
						id: `n:${seq}`,
						seq,
						t,
						mod: moduleId ?? (planned ? "run" : PRE),
						type: "say",
						icon: "say",
						text: oneLine(event.text),
						detail: { kind: "text", icon: "say", head: "agent", text: event.text },
						moduleId,
						attemptId: event.attemptId ?? undefined,
					});
					break;
				}
				case "boundary_paused": {
					const where =
						event.boundary === "after_plan"
							? "after plan"
							: event.boundary === "before_start"
								? `before ${event.moduleId ?? ""}`.trim()
								: `after ${event.moduleId ?? ""}`.trim();
					const waiting = state.pendingBoundary?.boundaryId === event.boundaryId;
					const flags = this.flags.filter((f) => event.moduleId && f.moduleId === event.moduleId);
					// the review hold after a goal repair (the host's, with its cause; an older server's first hold after
					// the repair's plan), and the one after a repair that failed
					const review =
						event.cause === "goal_repair" || (!event.cause && reviewNext)
							? " · review the repaired plan"
							: event.cause === "goal_repair_failed"
								? " · the goal change failed, the plan stays"
								: "";
					reviewNext = false;
					row({
						id: `h:${event.boundaryId}`,
						seq,
						t,
						mod: "run",
						type: "run",
						glyph: "waiting",
						text: `Held ${where}${review}${waiting ? " · waiting for you" : ""}`,
						detail: flags.length ? { kind: "flags", flags } : { kind: "none" },
						moduleId: event.moduleId,
					});
					break;
				}
				case "boundary_resumed":
					if (event.decision === "continue" || event.decision === "edit") {
						row({
							id: `c:${event.boundaryId}`,
							seq,
							t,
							mod: "run",
							type: "user",
							icon: "user",
							text: "Continued by you",
							detail: { kind: "none" },
						});
					}
					break;
				case "intervention": {
					const i =
						state.interventions.find((x) => x.interventionId === event.intervention.interventionId) ??
						event.intervention;
					const id = `u:${i.interventionId}`;
					const base = { id, seq, t, detail: { kind: "none" } as LogDetail };
					const change = this.changeOf.get(i.interventionId);
					if (change) {
						// your goal change (an older server recorded it only after the repair applied, as an edit_instructions)
						const revising = change.outcome === "pending" && this.liveRun;
						const what = change.root ? "Request" : `Goal ${change.nodeId}`;
						// the repair's planner runs: no row of their own, their steps and cost go in this row's detail (X6)
						const planning = this.plannings.filter((p) => p.interventionId === change.interventionId);
						row({
							...base,
							mod: "plan",
							type: "user",
							icon: "target",
							text: `${what} changed · by you${revising ? " · revising…" : ""}`,
							detail: { kind: "goal", change, ...(planning.length ? { planning } : {}) },
							mods: changeMods(change),
						});
					} else if (i.kind === "pause") {
						const where = active
							? `after ${state.attempts[active]?.moduleId ?? ""}`
							: !planned
								? "after plan"
								: this.beforeNext(startSeqs, seq);
						row({ ...base, mod: "run", type: "user", icon: "pausestop", text: `Pause armed ${where}`.trim() });
					} else if (i.kind === "resume") {
						row({ ...base, mod: "run", type: "user", icon: "pausestop", text: "Pause removed" });
					} else if (i.kind === "note" || i.kind === "correct") {
						const correct = i.kind === "correct" && !!i.moduleId;
						// where it stands (noteDelivery): queued only while live; carried, or never delivered and why
						const { queued, delivery } = this.delivery(i);
						const head = queued ? "by you · queued" : delivery ? `by you · ${delivery.words}` : "by you";
						row({
							...base,
							mod: correct ? (i.moduleId as string) : "run",
							type: "user",
							icon: "note",
							text: correct ? `Correction for ${i.moduleId} · by you` : "Note to agent · by you",
							detail: { kind: "text", icon: "user", head, text: i.note ?? "" },
							moduleId: i.moduleId,
							queued,
							...(delivery ? { delivery } : {}),
						});
					} else if (i.kind === "revise") {
						// a redo the run ended before (a Stop before its restore): it changed nothing
						const not = this.redoNotApplied(i);
						const end =
							not === "stop"
								? " · cancelled by Stop"
								: not === "shutdown"
									? " · cancelled · server shut down"
									: not === "failed"
										? " · failed"
										: "";
						row({
							...base,
							mod: i.moduleId ?? "run",
							type: "user",
							icon: "undo",
							text: `${i.moduleId ? `Redo from ${i.moduleId} · by you` : "Redo · by you"}${end}`,
							detail: i.note ? { kind: "text", icon: "user", head: "by you", text: i.note } : { kind: "none" },
							moduleId: i.moduleId,
							attemptId: i.attemptId,
						});
					} else if (i.kind === "stop") {
						row({ ...base, mod: "run", type: "user", glyph: "stopped", text: "Stopped by you" });
					}
					break;
				}
				case "goal_repair_ended": {
					const change = this.changeOf.get(event.interventionId);
					if (!change) break;
					const base = { id: `g:${event.interventionId}`, seq, t, mod: "plan", type: "plan" as const };
					const target = change.root ? "the request" : change.nodeId;
					const held = change.held ? " · held for your review" : "";
					if (event.outcome === "applied") {
						const n = change.affected.length;
						const again = n ? `${plural(n, "module")} ${n === 1 ? "runs" : "run"} again` : "nothing runs again";
						const dropped = change.dropped.length ? ` · ${change.dropped.length} dropped` : "";
						row({
							...base,
							icon: "plan",
							text: `Plan repaired after your change to ${target} · ${again}${dropped}${held}`,
							detail: {
								kind: "text",
								icon: "plan",
								head: `${change.planVersion ? `plan v${change.planVersion} · ` : ""}after your change to ${goalTarget(change)}`,
								text: `${rerunWords(change.affected, change.dropped).replace(/$/gm, ".")}${n || change.dropped.length ? "\nFiles are kept." : ""}`,
							},
							mods: changeMods(change),
						});
					} else if (event.outcome === "failed") {
						row({
							...base,
							glyph: "failed",
							text: `Goal change failed${event.error ? ` · ${oneLine(event.error, 80)}` : ""}${held}`,
							detail: {
								kind: "text",
								glyph: "failed",
								head: "goal repair failed · the previous plan stays",
								text: event.error ?? "The repair gave no reason.",
							},
							mods: changeMods(change),
						});
					} else {
						row({
							...base,
							glyph: "stopped",
							text: "Goal change cancelled by Stop",
							detail: { kind: "none" },
							mods: changeMods(change),
						});
					}
					break;
				}
				case "planning_started": {
					// one row per goal-tree planning (a repair's planning goes into its goal-change row, X6); a repair's
					// with no goal change recorded (an older server records none for a repair that failed or stopped,
					// and the change only after it applied) has its own once it ended without one, so the Log lists every
					// planner run the card does (while it runs, or right after it completed in a live run, its change may
					// still come: no row that would vanish)
					const planning = this.plannings.find((p) => p.seq === seq);
					if (!planning) break;
					if (planning.kind !== "plan") {
						const endedAlone =
							planning.status === "failed" ||
							planning.status === "aborted" ||
							(planning.status === "completed" && !this.liveRun);
						if (planning.interventionId !== undefined || !endedAlone) break;
					}
					row({
						id: `planning:${planning.planningId}`,
						seq,
						t,
						mod: "plan",
						type: "plan",
						...(planning.glyph ? { glyph: planning.glyph } : { icon: planning.icon ?? "plan" }),
						text: planning.text,
						detail: {
							kind: "text",
							...(planning.glyph ? { glyph: planning.glyph } : { icon: planning.icon ?? "plan" }),
							...planning.detail,
						},
						// the before-plan station lists it too: its filter keeps the row
						mods: [PRE],
					});
					break;
				}
				case "module_tool_error": {
					const error = this.toolErrors.find((e) => e.seq === seq);
					if (!error) break;
					const words = toolErrorWords(error);
					const owner = this.toolErrorOwner(error);
					row({
						id: `te:${seq}`,
						seq,
						t,
						mod: owner,
						type: error.tool === "plan_modules" ? "plan" : "module",
						icon: "x",
						text: words.text,
						detail: { kind: "text", icon: "x", head: words.head, text: error.message },
						...(owner !== PRE ? { moduleId: owner, attemptId: error.attemptId } : {}),
					});
					break;
				}
				case "audit": {
					const r = event.report;
					// the same count the Modules view's summary shows: exploring before the plan is expected, and a call
					// the module gate refused did not run (T5)
					const outside = this.outsideAfterPlan();
					const calls = state.actionOrder.flatMap((id) => {
						const a = state.actions[id];
						return a && isBlocked(a) && (state.actionSeq[id] ?? Number.POSITIVE_INFINITY) < seq ? [a] : [];
					});
					const blocked = calls.length;
					// an older server counted refused calls as actions (no blockedActions): take them out of its counts
					const legacy = r.blockedActions === undefined;
					const unassignedBlocked = calls.filter((a) => a.attemptId === null).length;
					const assigned = Math.max(0, r.assignedActions - (legacy ? blocked - unassignedBlocked : 0));
					const beforePlan = Math.max(0, r.unassignedActions - outside - (legacy ? unassignedBlocked : 0));
					const parts = [
						outside ? `${outside} outside modules` : "",
						blocked ? `${blocked} blocked` : "",
						r.unattributedChanges.length ? `${plural(r.unattributedChanges.length, "unattributed change")}` : "",
						r.missingActions.length ? `${r.missingActions.length} missing` : "",
					].filter(Boolean);
					const lines = [
						`${assigned} actions in modules, ${outside} outside modules${beforePlan > 0 ? `, ${beforePlan} before plan` : ""}`,
						blocked ? `${plural(blocked, "call")} blocked by the module gate (not run)` : "",
						...r.unattributedChanges.map(
							(c) => `changed by a command: ${c.path}${c.attemptId ? ` (${c.attemptId})` : ""}`,
						),
						...r.missingActions.map((m) => `missing from the trace: ${m}`),
					].filter(Boolean);
					row({
						id: "audit",
						seq,
						t,
						mod: "run",
						type: "run",
						icon: "list",
						text: ["Audit", ...parts].join(" · "),
						detail: { kind: "text", icon: "list", head: "audit", text: lines.join("\n") },
					});
					break;
				}
				case "run_ended": {
					const n = planModules(state).length;
					const flags = this.flags.length;
					const facts = [plural(n, "module"), flags ? plural(flags, "flag") : ""].filter(Boolean);
					const head = [...facts, this.rel(event.t)].join(" · ");
					// the host's words for why it ended (run_ended.detail) lead the expanded row, whatever the status:
					// the Now bar shows them for every ended run, so the Log keeps them too
					const lead = (text: string) => [event.detail, text].filter(Boolean).join("\n");
					if (event.status === "completed") {
						row({
							id: "run1",
							seq,
							t,
							mod: "run",
							type: "run",
							glyph: "end",
							text: ["Run finished", ...facts].join(" · "),
							detail: { kind: "text", glyph: "end", head, text: lead(this.task()) },
						});
					} else if (event.status === "aborted") {
						// the host's words when it, not you, ended the run (`The server shut down (SIGINT)`)
						row({
							id: "run1",
							seq,
							t,
							mod: "run",
							type: "run",
							glyph: "stopped",
							text: event.detail ? `Run stopped · ${event.detail}` : "Run stopped",
							// expanded, it is whole too (a narrow screen cuts the row's line)
							detail: { kind: "text", glyph: "stopped", head, text: lead(this.task()) },
						});
					} else if (event.reason === "incomplete_plan" || (!event.reason && legacyIncomplete(event.error))) {
						// the agent ended its turn with planned modules unfinished: say so and name the next one,
						// the whole error stays in the detail
						const next = event.nextModule ?? legacyIncomplete(event.error)?.next;
						row({
							id: "run1",
							seq,
							t,
							mod: "run",
							type: "run",
							glyph: "failed",
							text: `${INCOMPLETE_RUN}${next ? ` · next ${next}` : ""}`,
							detail: { kind: "text", glyph: "failed", head, text: lead(event.error ?? "") },
						});
					} else {
						row({
							id: "run1",
							seq,
							t,
							mod: "run",
							type: "run",
							glyph: "failed",
							text: `Run error${event.error ? ` · ${oneLine(event.error, 100)}` : ""}`,
							detail: { kind: "text", glyph: "failed", head, text: lead(event.error ?? "") },
						});
					}
					break;
				}
				default:
					break;
			}
		}
		this.anchorFlags(rows);
		return rows;
	}

	/**
	 * The goal a goal-edit invalidation followed: its recorded change (by intervention id), else the goal its
	 * reason names (the fixed text goal repairs write, also in older traces).
	 */
	private invalidationGoal(
		interventionId: string | undefined,
		reason: string,
	): { nodeId: string; root: boolean } | undefined {
		const change = interventionId ? this.changeOf.get(interventionId) : undefined;
		if (change) return change;
		const nodeId = /^Goal (\S+) changed/.exec(reason)?.[1];
		if (!nodeId) return undefined;
		const tree = this.state.plans.findLast((p) => p.tree)?.tree;
		return { nodeId, root: tree ? tree.id === nodeId : nodeId === "root" };
	}

	/**
	 * Unassigned actions after the first plan (none when there is no plan: all of it is before the plan), not
	 * counting calls the module gate refused (they did not run).
	 */
	private outsideAfterPlan(): number {
		const first = this.state.firstPlanSeq;
		if (first === undefined) return 0;
		return actionsOf(this.state, null).filter((a) => !isBlocked(a) && (this.state.actionSeq[a.actionId] ?? -1) > first)
			.length;
	}

	private beforeNext(starts: TraceEvent[], seq: number): string {
		const next = starts.find((e) => e.seq > seq);
		return next?.type === "attempt_started" ? `before ${next.attempt.moduleId}` : "";
	}

	/** Puts each flag on its row: an action's row, else the attempt's finish row, else the audit row. */
	private anchorFlags(rows: LogEvent[]): void {
		const byId = new Map(rows.map((r) => [r.id, r]));
		const audit = rows.findLast((r) => r.id === "audit" || r.id.startsWith("audit:"));
		for (const flag of this.flags) {
			const target =
				(flag.actionId && flag.rule !== "unverified" ? byId.get(`a:${flag.actionId}`) : undefined) ??
				(flag.attemptId ? byId.get(`f:${flag.attemptId}`) : undefined) ??
				(flag.rule === "command_change" && !flag.attemptId ? audit : undefined);
			if (!target) continue;
			target.flags.push(flag);
			target.flag = true;
		}
	}

	/** The status a finished attempt ended with (independent of later redos). */
	private endStatus(attempt: Attempt, ended: AttemptStatus): "verified" | "unverified" | "failed" | "stopped" {
		if (ended === "failed") return "failed";
		// closed without finish_module: never finished when the agent left it open (neverFinished's rule for a
		// closed attempt, read from closedBy so that a later redo does not change the row), else cut off
		if (ended === "abandoned") return attempt.closedBy === "unfinished" ? "unverified" : "stopped";
		if (ended !== "completed" && ended !== "invalidated") return "stopped";
		return attemptEvidence(this.state, attempt).verified ? "verified" : "unverified";
	}

	/** Done-when results for one attempt: criteria() for the module's current attempt, the same rule for older ones. */
	private attemptCriteria(attempt: Attempt): { text: string; st: CriterionStatus }[] {
		return attemptCriteria(this.state, attempt.moduleId, attempt).map((c) => ({ text: c.text, st: c.status }));
	}

	// ---- summary --------------------------------------------------------------------------------

	private summary(byId: Record<SelId, ModView>, runClock: string): SummaryView {
		const state = this.state;
		const files = new Map<string, { path: string; add: number; del: number; by: SelId[] }>();
		const addFiles = (owner: SelId, list: FileView[]) => {
			for (const f of list) {
				const entry = files.get(f.path) ?? { path: f.path, add: 0, del: 0, by: [] };
				entry.add += f.add;
				entry.del += f.del;
				if (!entry.by.includes(owner)) entry.by.push(owner);
				files.set(f.path, entry);
			}
		};
		addFiles(PRE, this.files(null));
		// every module whose work stays, also one a re-plan dropped after it ran; and the attempts a goal change
		// invalidated or a failed goal repair closed: nothing was rewound, so their changes are still on disk
		for (const m of Object.values(byId)) {
			if (m.isPre) continue;
			if (m.status !== "replaced") addFiles(m.id, m.files);
			for (const a of attemptsOf(state, m.id)) {
				const repairClosed =
					a.status === "abandoned" &&
					a.closedBy === "goal_revision" &&
					a.attemptId !== m.attemptId &&
					!discarded(state, state.attemptSeq[a.attemptId]?.start);
				if (this.keptByGoalEdit(a) || repairClosed) addFiles(m.id, this.files(a));
			}
		}
		const audit = state.audit;
		// files commands changed outside any module (the audit's final diff)
		for (const c of audit?.unattributedChanges ?? []) {
			const path = normalizePath(state, c.path);
			if (c.attemptId !== null || files.has(path)) continue;
			addFiles(PRE, [{ path, ...diffStats(c.patch), patch: c.patch, diff: [] }]);
		}
		const list = [...files.values()];
		const ids = planModules(state);
		// the summary describes the result: the final plan's modules (one a redo replaced and that never ran
		// again stays, as `replaced`), then a module a re-plan dropped after it ran, marked, since its changes
		// are still in the workspace (as the whole-run files count them), also one a goal change set aside;
		// one dropped before it ran, or whose work a redo took back, left nothing behind and is left out
		const dropped = state.moduleOrder.filter((id) => {
			const m = byId[id];
			const st = m?.status;
			return !ids.includes(id) && !!st && st !== "pending" && (st !== "replaced" || m?.replacedBy === "goal_edit");
		});
		const modules = [...ids, ...dropped].flatMap((id) => {
			const m = byId[id];
			return m ? [this.summaryModule(m, !ids.includes(id))] : [];
		});
		const inPlan = modules.filter((m) => !m.dropped);
		const goals = this.summaryGoals(byId, inPlan);
		const count = (o: SummaryOutcome) => inPlan.filter((m) => m.outcome === o).length;
		// the criteria of finished modules the agent itself said were not met or left without a result: a
		// module stays verified or claimed (its glyph and the line say so), the words say what it left open
		const finished = inPlan.filter((m) => m.outcome === "verified" || m.outcome === "claimed");
		const counts = {
			modules: inPlan.length,
			finished: finished.length,
			verified: count("verified"),
			claimed: count("claimed"),
			unfinished: count("unfinished"),
			failed: count("failed"),
			stopped: count("stopped"),
			pending: count("pending"),
			replaced: count("replaced"),
			rerun: count("rerun"),
			set_aside: count("set_aside"),
			// redos that happened (each discarded a span of work), not redo requests; a goal change discards none
			redos: state.discarded.length,
			// goal changes whose repair applied (one that failed or was stopped changed nothing)
			goalEdits: state.goalRepairs.filter((r) => r.outcome === "applied").length,
			unmet: finished.reduce((n, m) => n + m.criteria.failed, 0),
			unreported: finished.reduce((n, m) => n + m.criteria.unreported, 0),
			...(goals ? { goals: goals.length, goalsDone: goals.filter(goalDone).length } : {}),
		};
		// a benchmark trial: what its verifier said, first and apart from the module outcomes
		const verifier = this.ctx.benchmark ? verifierResult(this.ctx.benchmark.reward) : undefined;
		const outcomeParts = [
			verifier ? `Verifier: ${verifier}` : "",
			// a hierarchical plan: its top-level goals first, as the Metro shows them
			goals ? `${counts.goalsDone} of ${plural(goals.length, "goal")} done` : "",
			counts.modules ? `${counts.finished} of ${plural(counts.modules, "module")} finished` : "No modules planned",
			counts.verified ? `${counts.verified} verified by tests` : "",
			counts.claimed ? `${counts.claimed} claimed by the agent` : "",
			counts.unfinished ? `${counts.unfinished} never finished` : "",
			counts.failed ? `${counts.failed} failed` : "",
			counts.stopped ? `${counts.stopped} stopped` : "",
			counts.replaced ? `${counts.replaced} replaced by a redo` : "",
			counts.rerun ? `${counts.rerun} to run again after a goal change` : "",
			counts.pending ? `${counts.pending} not started` : "",
			...openCriteria(counts.unmet, counts.unreported),
			counts.redos ? plural(counts.redos, "redo") : "",
			counts.goalEdits ? plural(counts.goalEdits, "goal change") : "",
		].filter(Boolean);
		const declared: [ModuleId, ModuleId][] = [];
		for (const id of ids) for (const d of byId[id]?.deps ?? []) declared.push([d, id]);
		// calls the module gate refused (they never ran): the audit's own count, apart from the actions
		const blocked = state.actionOrder.flatMap((id): BlockedCall[] => {
			const action = state.actions[id];
			if (!action?.blocked) return [];
			const act = this.act(action);
			return [
				{
					id,
					t: act.t,
					moduleId: act.moduleId,
					tool: action.tool,
					target: act.target,
					kind: action.blocked,
					why: BLOCK_WORDS[action.blocked],
				},
			];
		});
		return {
			status: state.status,
			runClock,
			outcome: outcomeParts.join(" · "),
			outcomeParts,
			...(verifier ? { verifier } : {}),
			counts,
			modules,
			...(goals ? { goals } : {}),
			interventions: this.summaryInterventions(),
			dependencies: this.summaryDependencies(),
			declared,
			flags: this.flags,
			files: list,
			total: {
				files: list.length,
				add: list.reduce((n, f) => n + f.add, 0),
				del: list.reduce((n, f) => n + f.del, 0),
			},
			audit: audit
				? {
						missing: audit.missingActions.length,
						assigned: audit.assignedActions,
						unassigned: audit.unassignedActions,
						unattributed: audit.unattributedChanges.map((c) => ({
							attemptId: c.attemptId,
							path: normalizePath(state, c.path),
						})),
					}
				: undefined,
			...(blocked.length ? { blocked } : {}),
		};
	}

	/**
	 * An attempt a goal change invalidated whose work is still in the workspace (no later redo rewound past its
	 * start): its files count, and what it read and wrote still links modules.
	 */
	private keptByGoalEdit(attempt: Attempt | undefined): boolean {
		return (
			!!attempt &&
			attempt.status === "invalidated" &&
			attempt.invalidatedBy === "goal_edit" &&
			!discarded(this.state, this.state.attemptSeq[attempt.attemptId]?.start)
		);
	}

	/**
	 * The final plan's top-level goals in tree order (SummaryView.goals): only for a recorded goal tree with at least
	 * one top-level goal that has goals under it (and modules of the plan). Each takes the plan's modules among its
	 * leaves; a goal with none in the plan is left out.
	 */
	private summaryGoals(byId: Record<SelId, ModView>, inPlan: SummaryModule[]): SummaryGoal[] | undefined {
		const tree = this.state.plans.at(-1)?.tree;
		if (!tree?.children.some((node) => !node.moduleId)) return undefined;
		const rows = new Map(inPlan.map((m) => [m.id, m]));
		const goals = tree.children.flatMap((node): SummaryGoal[] => {
			const leaves = treeLeaves(node).filter((id) => rows.has(id));
			if (!leaves.length) return [];
			// as the overview's goal rows: a leaf with no module view does not count
			const views = leaves.flatMap((id) => byId[id] ?? []);
			let status = rollUpStatus(views, true);
			let statusLabel = rollUpLabel(status, views);
			const finished = leaves.filter((id) => {
				const outcome = rows.get(id)?.outcome;
				return outcome === "verified" || outcome === "claimed";
			}).length;
			// the roll-up leaves out a module a redo threw away that never ran again, so it can read done while the
			// goal is not (goalDone): the run has ended, so the goal was left unfinished, as the outcome line counts it
			if (
				(status === "verified" || status === "unverified") &&
				statusLabel === STATUS_LABEL[status] &&
				finished < leaves.length
			) {
				status = "stopped";
				statusLabel = STATUS_LABEL.stopped;
			}
			const title = firstLine(node.goal) || node.id;
			return [
				{
					id: node.id,
					title,
					status,
					statusLabel,
					leaf: !!node.moduleId,
					leaves,
					finished,
					total: leaves.length,
					label: `${node.id} ${title}, ${statusLabel}, ${finished} of ${plural(leaves.length, "module")} finished`,
				},
			];
		});
		return goals.some((goal) => !goal.leaf) ? goals : undefined;
	}

	/** The agent left this attempt open (neverFinished): it ended its turn without finish_module. */
	private leftOpen(attemptId: string): boolean {
		const attempt = this.state.attempts[attemptId];
		return !!attempt && neverFinished(this.state, attempt);
	}

	/** One module row of the summary: its outcome and the facts behind it. */
	private summaryModule(m: ModView, dropped: boolean): SummaryModule {
		const shown = m.attempts.find((a) => a.current);
		const outcome: SummaryOutcome =
			m.status === "verified"
				? "verified"
				: m.status === "unverified"
					? // the agent left its attempt open: it never called finish_module
						shown && this.leftOpen(shown.attemptId)
						? "unfinished"
						: "claimed"
					: m.status === "failed"
						? "failed"
						: m.status === "stopped"
							? "stopped"
							: m.status === "replaced"
								? // a goal change kept its files and runs it again (or, dropped, set it aside for good);
									// a redo threw its work away
									m.replacedBy === "goal_edit"
									? dropped
										? "set_aside"
										: "rerun"
									: "replaced"
								: "pending";
		const by = (st: CriterionStatus) => m.criteria.filter((c) => c.st === st).length;
		const criteria = {
			verified: by("verified"),
			claimed: by("agent"),
			failed: by("failed"),
			unreported: by("unreported"),
			total: m.criteria.length,
		};
		// a module a redo replaced (and that never ran again) left nothing: its card shows the thrown-away
		// attempt's evidence, the summary does not count it as what the run came to; nor an earlier attempt a
		// goal change set aside (its files stay, in the whole-run files)
		const replaced = outcome === "replaced" || outcome === "rerun" || outcome === "set_aside";
		const tests = m.tests && !replaced ? { pass: m.tests.pass, fail: m.tests.fail } : null;
		// your interventions about it: a correction, a change or a redo from it, and each goal change on a goal
		// above it (counted for the leaves under the goal you changed, not for the modules that merely run again)
		const interventions =
			this.state.interventions.filter((i) => i.moduleId === m.id && !this.changeOf.has(i.interventionId)).length +
			this.goalChanges.filter((c) => c.leaves.includes(m.id)).length;
		// a finished module: the criteria the agent itself said were not met or gave no result for
		const open =
			outcome === "verified" || outcome === "claimed" ? openCriteria(criteria.failed, criteria.unreported) : [];
		const cell = SUMMARY_OUTCOME[outcome];
		const said = [cell, ...open].join(", ");
		const words = dropped ? `${said}, dropped from the plan` : said;
		const crit = [
			criteria.verified ? `${criteria.verified} verified by tests` : "",
			criteria.claimed ? `${criteria.claimed} claimed by the agent` : "",
			criteria.failed ? `${criteria.failed} not met` : "",
			criteria.unreported ? `${criteria.unreported} with no result` : "",
		].filter(Boolean);
		const desc = [
			crit.length ? `${criteria.total === 1 ? "criterion" : "criteria"}: ${crit.join(", ")}` : "",
			tests ? `tests ${tests.pass} passed, ${tests.fail} failed` : "",
			m.attempts.length > 1 ? plural(m.attempts.length, "attempt") : "",
			interventions ? `${plural(interventions, "intervention")} by you` : "",
		]
			.filter(Boolean)
			.join(" · ");
		return {
			id: m.id,
			title: m.title,
			status: m.status,
			outcome,
			cell,
			open,
			words,
			dropped,
			criteria,
			tests,
			attempts: m.attempts.length,
			interventions,
			flag: m.flag,
			...(m.end !== undefined && !replaced ? { end: m.end } : {}),
			label: `${m.id} ${m.title}, ${words}${m.flag ? ", flagged" : ""}`,
			desc: desc.charAt(0).toUpperCase() + desc.slice(1),
		};
	}

	/**
	 * Recorded file dependencies of the work that stays, the reducer's rule (a module touched a file
	 * another module wrote last) replayed over the trace without the attempts a redo threw away: the
	 * workspace went back to before them, so what they wrote is gone and what they read no longer
	 * matters. state.dependencies keeps every link ever seen (the line's arcs draw those). A link the
	 * plan declares directly is left out, as there; one the declared chain already orders says so.
	 */
	private summaryDependencies(): SummaryDependency[] {
		const state = this.state;
		// a redo threw an attempt's work away; a goal change did not (its files stay, so its links do too)
		const gone = (attemptId: string | null | undefined) => {
			const attempt = attemptId ? state.attempts[attemptId] : undefined;
			return !attempt || (attempt.status === "invalidated" && !this.keptByGoalEdit(attempt));
		};
		const moduleOf = (attemptId: string) => state.attempts[attemptId]?.moduleId;
		const writer = new Map<string, ModuleId>();
		const found = new Map<string, SummaryDependency>();
		for (const e of this.ctx.events) {
			if (e.type === "action_started") {
				const action = state.actions[e.action.actionId] ?? e.action;
				if (gone(action.attemptId)) continue;
				const to = moduleOf(action.attemptId as string);
				const path = actionPath(state, action);
				const from = path ? writer.get(path) : undefined;
				if (!to || !path || !from || from === to) continue;
				if (state.modules[to]?.latest.dependsOn.includes(from)) continue;
				found.set(`${from}->${to}`, { from, to, via: path });
			} else if (e.type === "action_ended" && !e.isError) {
				const attemptId = state.actions[e.actionId]?.attemptId;
				if (gone(attemptId)) continue;
				const by = moduleOf(attemptId as string);
				if (!by) continue;
				for (const c of e.fileChanges ?? []) writer.set(normalizePath(state, c.path), by);
			}
		}
		return [...found.values()].map((d) => {
			const chain = declaredChain(state, d.from, d.to);
			return chain ? { ...d, implied: chain } : d;
		});
	}

	/** Every intervention in time order, in words; a pause says where it would hold (as the log's row does). */
	private summaryInterventions(): SummaryIntervention[] {
		const state = this.state;
		const where = new Map<string, string>();
		let active: string | null = null;
		let planned = false;
		for (const e of this.ctx.events) {
			if (e.type === "plan_version") planned = true;
			else if (e.type === "attempt_started") active = e.attempt.attemptId;
			else if (e.type === "attempt_ended" && active === e.attemptId) active = null;
			else if (e.type === "attempts_invalidated" && active && e.attemptIds.includes(active)) active = null;
			else if (e.type === "intervention" && e.intervention.kind === "pause") {
				const next = this.ctx.events.find((x) => x.seq > e.seq && x.type === "attempt_started");
				const at = active
					? `after ${state.attempts[active]?.moduleId ?? ""}`
					: !planned
						? "after plan"
						: next?.type === "attempt_started"
							? `before ${next.attempt.moduleId}`
							: "";
				where.set(e.intervention.interventionId, at.trim());
			}
		}
		const WHAT: Record<InterventionKind, string> = {
			pause: "Pause armed",
			resume: "Pause removed",
			edit_instructions: "Changed instructions",
			edit_goal: "Changed goal",
			note: "Note to the agent",
			correct: "Correction",
			revise: "Redo",
			stop: "Stopped the agent",
		};
		const ICON: Record<InterventionKind, IconName> = {
			pause: "pausestop",
			resume: "pausestop",
			edit_instructions: "edit",
			edit_goal: "target",
			note: "note",
			correct: "note",
			revise: "undo",
			stop: "stop",
		};
		return state.interventions
			.map((i) => ({ i, seq: this.interventionSeq.get(i.interventionId) ?? 0 }))
			.sort((a, b) => a.seq - b.seq)
			.map(({ i }): SummaryIntervention => {
				const change = this.changeOf.get(i.interventionId);
				if (change) {
					// a goal change (an older server's post-success edit_instructions too): the goal, not a module
					const end = change.outcome === "failed" ? " (failed)" : change.outcome === "stopped" ? " (cancelled)" : "";
					const words = changeWords(change);
					return {
						id: i.interventionId,
						kind: "edit_goal",
						icon: ICON.edit_goal,
						goalId: change.nodeId,
						what: `${change.root ? "Changed the request" : `${WHAT.edit_goal} ${change.nodeId}`}${end}`,
						...(words ? { note: words } : {}),
						t: this.rel(i.at),
						undelivered: false,
					};
				}
				const at = where.get(i.interventionId);
				const note = i.note?.trim();
				// a note or correction: never delivered (and why), or carried into a later prompt (noteDelivery)
				const { delivery } = this.delivery(i);
				// a redo the run ended before: as a goal change, cancelled or failed
				const not = this.redoNotApplied(i);
				const end = not === "failed" ? " (failed)" : not ? " (cancelled)" : "";
				return {
					id: i.interventionId,
					kind: i.kind,
					icon: ICON[i.kind],
					...(i.moduleId ? { moduleId: i.moduleId } : {}),
					what: `${at ? `${WHAT[i.kind]} ${at}` : WHAT[i.kind]}${end}`,
					...(note ? { note } : {}),
					t: this.rel(i.at),
					undelivered: delivery?.kind === "dropped",
					...(delivery?.kind === "dropped" ? { undeliveredWhy: delivery.words } : {}),
					...(delivery ? { delivery } : {}),
				};
			});
	}
}

/** The done-when criteria a finished module left open, in words (`1 criterion not met`, `2 criteria with no result`). */
function openCriteria(unmet: number, unreported: number): string[] {
	const n = (k: number) => (k === 1 ? "1 criterion" : `${k} criteria`);
	return [unmet ? `${n(unmet)} not met` : "", unreported ? `${n(unreported)} with no result` : ""].filter(Boolean);
}

/**
 * The shortest chain of declared prerequisites from `from` to `to` (`[M1, M2, M3]`: M2 depends on M1, M3
 * on M2), each module's latest definition; undefined when the plan does not order them.
 */
function declaredChain(state: RunState, from: ModuleId, to: ModuleId): ModuleId[] | undefined {
	const back = new Map<ModuleId, ModuleId>([[from, from]]);
	const queue: ModuleId[] = [from];
	while (queue.length) {
		const at = queue.shift() as ModuleId;
		if (at === to) {
			const chain: ModuleId[] = [to];
			while (chain[0] !== from) chain.unshift(back.get(chain[0] as ModuleId) as ModuleId);
			return chain;
		}
		for (const [m, module] of Object.entries(state.modules)) {
			if (!back.has(m) && module.latest.dependsOn.includes(at)) {
				back.set(m, at);
				queue.push(m);
			}
		}
	}
	return undefined;
}

/** Plain-text twin of a station's one evidence graphic (the mockup's `evidenceText`). */
export function evidenceText(m: Pick<ModView, "tests" | "files" | "status" | "actions" | "dur">): string {
	if (!m.tests) return "";
	const t = `tests ${m.tests.pass} passed, ${m.tests.fail} failed`;
	const add = m.files.reduce((n, f) => n + f.add, 0);
	const del = m.files.reduce((n, f) => n + f.del, 0);
	const d = `+${add} −${del} lines`;
	if (m.status === "working") {
		const ran = m.actions.filter((a) => !a.blocked);
		const read = ran.filter((a) => a.type === "read").length;
		const edit = ran.filter((a) => a.type === "edit" || a.type === "write").length;
		return `running ${m.dur ?? "0:00"} · ${read} read, ${edit} edit, ${d} · ${t} so far, still running`;
	}
	return `${d} · ${t}`;
}

/**
 * The agent's reason for a plan version, for both views (the overview's lead line, the log's plan row).
 * A plan a redo restored is authored by the user and carries the panel's own note: no reason.
 */
export function planReason(plan: Pick<PlanVersion, "author" | "rationale">): string | undefined {
	return plan.author === "agent" ? plan.rationale?.trim() || undefined : undefined;
}

/** What a plan's detail leads with: whose it is, a head line, and the text under it. */
export interface PlanLead {
	by: "agent" | "you";
	/** `agent’s reason`, or `after your change to goal M2` (`… to the request` for the root). */
	head: string;
	text: string;
}

/**
 * The lead of a plan version, for both views (the Log's plan row, the overview's line): the agent's reason
 * (planReason), or for the plan a goal repair produced, the goal change you made (its rationale under it).
 * A plan a redo restored, or one without a reason, has none.
 */
export function planLead(plan: Pick<PlanVersion, "author" | "rationale" | "cause" | "tree">): PlanLead | undefined {
	if (plan.cause?.kind === "goal_edit") {
		const { nodeId } = plan.cause;
		const root = !!nodeId && plan.tree?.id === nodeId;
		return {
			by: "you",
			head: `after your change to ${goalTarget({ nodeId, root })}`,
			text: plan.rationale?.trim() ?? "",
		};
	}
	const reason = planReason(plan);
	return reason ? { by: "agent", head: "agent’s reason", text: reason } : undefined;
}

/** A plan_version's cause: recorded, or for an older trace the reducer's classifier (legacyPlanCause). */
function planCause(plan: PlanVersion, modules: readonly ModuleVersion[]): PlanCause | undefined {
	return plan.cause ?? legacyPlanCause(plan, modules);
}

/**
 * The modules a goal change's rows are also about: the leaves under the goal, then the ones that run again and
 * the ones the repaired plan dropped.
 */
function changeMods(change: GoalChangeView): ModuleId[] {
	return [...new Set([...change.leaves, ...change.affected, ...change.dropped])];
}

/**
 * A parent goal's status from its leaves' statuses (the overview, the Metro's top-level stations and
 * the log's goal tree). Leaves a redo replaced do not count. A branch with some leaves finished and
 * the rest not started is under way while the run goes on (`ended` false), and was left unfinished
 * once the run ended, so it never reads as not started. A leaf a goal change set aside (ModView.replacedBy
 * `goal_edit`) ran and runs again: next to other leaves, its goal is under way (or was left unfinished) too.
 */
export function rollUpStatus(
	leaves: readonly { status: StationStatus; replacedBy?: InvalidationCause }[],
	ended = false,
): StationStatus {
	const kept = leaves.map((leaf) => leaf.status).filter((status) => status !== "replaced");
	if (!kept.length) return leaves.length ? "replaced" : "pending";
	for (const status of ["working", "failed", "stopped"] as const) if (kept.includes(status)) return status;
	if (leaves.some((leaf) => leaf.status === "replaced" && leaf.replacedBy === "goal_edit"))
		return ended ? "stopped" : "working";
	if (kept.every((status) => status === "verified")) return "verified";
	if (kept.every((status) => status === "verified" || status === "unverified")) return "unverified";
	if (kept.some((status) => status === "verified" || status === "unverified")) return ended ? "stopped" : "working";
	return "pending";
}

/** The modules of a goal's leaves, in tree order (a leaf: its own module). */
function treeLeaves(node: PlanGoalNode): ModuleId[] {
	return node.moduleId ? [node.moduleId] : node.children.flatMap(treeLeaves);
}

/**
 * A summary goal is done when every one of its modules in the plan finished (outcome verified or claimed): not one
 * the agent left open, and not one a redo threw away that never ran again (the roll-up leaves that one out, so
 * summaryGoals words such a goal as stopped).
 */
function goalDone(goal: Pick<SummaryGoal, "finished" | "total">): boolean {
	return goal.total > 0 && goal.finished === goal.total;
}

/**
 * The log's read-only goal tree of one plan version. `live`: the module statuses and whether the run
 * is over, given only for the current plan; then leaves carry their module's status and parents their
 * roll-up, as the Modules view shows them (PlanGoalView.status).
 */
function goalView(
	node: PlanGoalNode,
	live: { byId: Record<SelId, ModView>; ended: boolean } | undefined,
): PlanGoalView {
	const children = node.children.map((child) => goalView(child, live));
	const leaves = node.moduleId ? [node.moduleId] : children.flatMap((child) => child.leaves);
	if (!live) return { ...node, status: undefined, leaves, children };
	if (node.moduleId) {
		const view = live.byId[node.moduleId];
		const status = view?.status ?? "pending";
		return { ...node, status, statusLabel: view?.statusLabel ?? STATUS_LABEL[status], leaves, children };
	}
	// as goalRow: a leaf with no module view does not count
	const views = leaves.flatMap((id) => live.byId[id] ?? []);
	const status = rollUpStatus(views, live.ended);
	return { ...node, status, statusLabel: rollUpLabel(status, views), leaves, children };
}

/** `needs M1 and M2 · needed by M4` (the mockup's `depsText`). */
export function depsText(m: Pick<ModView, "deps" | "dependents">): string {
	const parts: string[] = [];
	if (m.deps.length) parts.push(`needs ${joinAnd(m.deps)}`);
	if (m.dependents.length) parts.push(`needed by ${joinAnd(m.dependents)}`);
	return parts.join(" · ");
}

/** Re-exported for components: the boundary kinds a slot or decision can have. */
export type { BoundaryKind, Decision, Flag, Slot };
