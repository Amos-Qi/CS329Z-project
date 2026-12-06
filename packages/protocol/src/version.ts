/**
 * Versions and protocol knobs. The agent-facing protocol (prompt text, module tools, gate semantics) has a
 * name; the trace format has a number; the knob values a run used are recorded next to both in
 * `run_started.run.protocol`, so recordings made under different settings can be told apart.
 */

/**
 * Agent-facing protocol (prompt text, module tools, gate semantics). Bumped by protocol tasks; knob values are
 * recorded separately and do not bump it.
 * - 2.0: the knobs are recorded in `run_started`.
 * - 2.1: plans are validated more strictly (unknown, self, cyclic and dropped-module dependencies are rejected,
 *   with the cycle named; a planner answer may depend only on sibling goals) and a rejected planner answer is
 *   asked again for its node (`planNodeRetries`).
 * - 2.2: every executable module has done-when criteria from plan time (a planner leaf answer carries its own
 *   `validation`; a leaf without criteria is asked again, `requireCriteria`), and finish_module needs a result
 *   with evidence for each criterion of a completed module (`requireEvidence`), rejecting up to
 *   `finishRejectLimit` times before it accepts with `protocolWarnings`.
 */
export const PROTOCOL_VERSION = "vcm-modules/2.2";

/**
 * Trace format. Bump when an event type or an ambiguous-if-absent field is added.
 * - 1: every trace before this field existed (no `traceVersion`).
 * - 2: `run_started.run` gains `traceVersion`, `protocol` and `settings`.
 * - 3: planner runs are recorded (`planning_started` / `planning_step` / `planning_ended`), so a trace without
 *   them made no planning calls.
 * - 4: a module tool's rejected call is recorded (`module_tool_error`), and `attempt_ended.protocolWarnings`
 *   lists the protocol rules a finish broke but was accepted anyway, so a trace without them had none.
 */
export const TRACE_VERSION = 4;

/** After a plan exists: which work tools need an active module. */
export type GateScope = "all" | "edits" | "off";

/** Before a plan: block direct tool calls after `prePlanCalls`, or let them run and remind on writes. */
export type PrePlanPolicy = "block" | "remind";

export interface ProtocolKnobs {
	/** Planner: only "bfs" exists. Recorded so a future agent-only planner is distinguishable. */
	planner: "bfs";
	/** BFS goal-tree limits; the root has depth 0. */
	maxDepth: number;
	maxNodes: number;
	/** maxItems of plan_modules.modules (draft subgoals). */
	maxDraftModules: number;
	/** After a plan exists: which work tools need an active module. */
	gate: GateScope;
	/** Direct tool calls per user prompt before a plan (policy "block" only). */
	prePlanCalls: number;
	prePlanPolicy: PrePlanPolicy;
	/** Benchmark mode: only reads before a plan. */
	requirePlan: boolean;
	/** Remind the agent when it works with no module active. */
	remindUnassigned: boolean;
	/**
	 * How many times one goal node's planner answer is asked again after it was rejected (bad JSON, or a
	 * fixable mistake such as a self or non-sibling dependency). 0: the first rejection fails the planning.
	 */
	planNodeRetries: number;
	/**
	 * Every executable module needs a done-when criterion that is not a placeholder (criteria.ts): a planner leaf
	 * without one is asked again, and a plan that still has one is rejected. false: the old fallback (the leaf's
	 * outputs, else "Verify <goal>").
	 */
	requireCriteria: boolean;
	/**
	 * finish_module needs, for a completed module, one result with evidence (not a placeholder) per criterion of
	 * the module's latest version; a failed module may leave criteria unreported, but each result it gives for a
	 * criterion needs evidence. Results are matched to criteria as the card matches them (matchCriteria). false:
	 * finishes are not checked.
	 */
	requireEvidence: boolean;
	/**
	 * How many of one attempt's finishes requireEvidence rejects; the next one is accepted with
	 * `attempt_ended.protocolWarnings` (a loop guard for agents that cannot comply). 0: accept at once, with warnings.
	 */
	finishRejectLimit: number;
}

/**
 * The production defaults (the server's; the extension library keeps `gate: "off"` unless told otherwise). Both
 * are strict about criteria and evidence.
 */
export const DEFAULT_KNOBS: Readonly<ProtocolKnobs> = Object.freeze({
	planner: "bfs",
	maxDepth: 8,
	maxNodes: 200,
	maxDraftModules: 200,
	gate: "all",
	prePlanCalls: 2,
	prePlanPolicy: "block",
	requirePlan: false,
	remindUnassigned: true,
	planNodeRetries: 1,
	requireCriteria: true,
	requireEvidence: true,
	finishRejectLimit: 2,
});

type Check = (value: unknown) => boolean;
const int =
	(min: number, max: number): Check =>
	(v) =>
		typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const oneOf =
	(...values: readonly string[]): Check =>
	(v) =>
		typeof v === "string" && values.includes(v);
const bool: Check = (v) => typeof v === "boolean";

/** One rule per knob (a knob added to ProtocolKnobs must add its rule here), with the words for the error. */
const KNOB_RULES: Record<keyof ProtocolKnobs, { check: Check; expected: string }> = {
	planner: { check: oneOf("bfs"), expected: '"bfs"' },
	maxDepth: { check: int(0, 32), expected: "an integer from 0 to 32" },
	maxNodes: { check: int(1, 1000), expected: "an integer from 1 to 1000" },
	maxDraftModules: { check: int(1, 1000), expected: "an integer from 1 to 1000" },
	gate: { check: oneOf("all", "edits", "off"), expected: '"all", "edits" or "off"' },
	prePlanCalls: { check: int(0, 20), expected: "an integer from 0 to 20" },
	prePlanPolicy: { check: oneOf("block", "remind"), expected: '"block" or "remind"' },
	requirePlan: { check: bool, expected: "true or false" },
	remindUnassigned: { check: bool, expected: "true or false" },
	planNodeRetries: { check: int(0, 5), expected: "an integer from 0 to 5" },
	requireCriteria: { check: bool, expected: "true or false" },
	requireEvidence: { check: bool, expected: "true or false" },
	finishRejectLimit: { check: int(0, 10), expected: "an integer from 0 to 10" },
};

/**
 * DEFAULT_KNOBS with `partial` merged over it (keys whose value is undefined keep the default), range-checked.
 * Throws an Error naming the first bad or unknown knob.
 */
export function resolveKnobs(partial: Partial<ProtocolKnobs> = {}): ProtocolKnobs {
	const knobs: Record<string, unknown> = { ...DEFAULT_KNOBS };
	for (const [key, value] of Object.entries(partial)) {
		if (value === undefined) continue;
		if (!Object.hasOwn(KNOB_RULES, key)) throw new Error(`Unknown protocol knob: ${key}`);
		knobs[key] = value;
	}
	for (const [key, rule] of Object.entries(KNOB_RULES)) {
		if (!rule.check(knobs[key])) {
			throw new Error(`Invalid protocol knob ${key}: ${JSON.stringify(knobs[key])} (expected ${rule.expected})`);
		}
	}
	return knobs as unknown as ProtocolKnobs;
}

/** What `run_started.run.protocol` records. */
export interface ProtocolInfo {
	/** PROTOCOL_VERSION of the code that ran. */
	version: string;
	/**
	 * The effective knob values (the extension's resolved set). A trace recorded before a knob existed does not
	 * have it: readers of recorded traces treat each knob as possibly absent.
	 */
	knobs: ProtocolKnobs;
	/** git HEAD of the code that ran, and whether tracked files differed from it. Absent outside a git checkout (e.g. a Harbor container). */
	sha?: string;
	dirty?: boolean;
}

/** How a run was started (`run_started.run.settings`). */
export interface RunSettings {
	agent: "model" | "scripted" | "benchmark";
	/** "modules" now; A-eval-arms (paused) adds "none". */
	arm: "modules";
	/** Model runs only. */
	thinking?: string;
	pauseAfterPlan: boolean;
}

export interface TokenCounts {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

/** Mirrors stats.json's session shape so the two can be added. cost = pi's usage.cost.total (USD, from the model catalog). */
export interface ModelUsage {
	tokens: TokenCounts;
	cost: number;
}

/** A fresh zero usage (a new object each call, so an emitted event never shares one with another). */
export function zeroUsage(): ModelUsage {
	return { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
}

/** a + b, as a new object; an absent `a` counts as zero. */
export function addUsage(a: ModelUsage | undefined, b: ModelUsage): ModelUsage {
	const base = a ?? zeroUsage();
	return {
		tokens: {
			input: base.tokens.input + b.tokens.input,
			output: base.tokens.output + b.tokens.output,
			cacheRead: base.tokens.cacheRead + b.tokens.cacheRead,
			cacheWrite: base.tokens.cacheWrite + b.tokens.cacheWrite,
			total: base.tokens.total + b.tokens.total,
		},
		cost: base.cost + b.cost,
	};
}

/** What a planning model call was for. */
export type PlanningPurpose = "plan-node" | "repair-review" | "repair-decompose";
