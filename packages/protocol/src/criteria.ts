/** Done-when criteria and the agent's results for them, shared by derive.ts and the extension's plan and finish checks. */

import type { ValidationResult } from "./model.ts";

const key = (s: string) => s.trim().toLowerCase();

/**
 * The agent's result for each criterion: the one with the same text (trimmed, case-insensitive), else the one
 * at the same position when it reported one result per criterion and that result names no other criterion.
 * When that leaves exactly one criterion and one result unpaired, and that result names no criterion, they are
 * paired: the agent reordered its results and reworded one of them (a repeated report of another criterion is no
 * result for the missing one).
 */
export function matchCriteria(
	texts: readonly string[],
	results: readonly ValidationResult[],
): (ValidationResult | undefined)[] {
	const matched = texts.map((text, i) => {
		const atIndex = results.length === texts.length ? results[i] : undefined;
		return (
			results.find((r) => key(r.criterion) === key(text)) ??
			(atIndex && !texts.some((other) => key(other) === key(atIndex.criterion)) ? atIndex : undefined)
		);
	});
	const missing = matched.flatMap((result, i) => (result ? [] : [i]));
	const unused = results.filter(
		(result) => !matched.includes(result) && !texts.some((text) => key(text) === key(result.criterion)),
	);
	if (missing.length === 1 && unused.length === 1) matched[missing[0] as number] = unused[0];
	return matched;
}

/**
 * The output the plan-tree builder gives the user's request (the tree's root). Auto-text, not a check: a simple
 * request that stays one leaf must get its criteria from the planner.
 */
export const REQUEST_OUTPUT = "Fulfill the user's request";

/** Trimmed, inner spacing collapsed, case ignored. */
const normal = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

const PLACEHOLDER_CRITERIA = new Set(["", "tbd", "todo", "n/a", "na", "none", "-", "…", "...", normal(REQUEST_OUTPUT)]);

/**
 * Whether a done-when criterion says nothing checkable: empty, "tbd", "todo", "n/a", "na", "none", "-", "…"
 * (or "..."), the goal (module title) itself, or auto-text: "Verify <goal>" (the planner's old fallback) and
 * REQUEST_OUTPUT. Compared trimmed, spacing collapsed, case ignored.
 */
export function isPlaceholderCriterion(text: string, goal: string): boolean {
	const t = normal(text);
	const g = normal(goal);
	return PLACEHOLDER_CRITERIA.has(t) || t === g || t === `verify ${g}`;
}

const PLACEHOLDER_EVIDENCE = new Set(["done", "yes", "ok", "true", "n/a", "na", "none", "-"]);

/**
 * Whether a result's evidence is missing or says nothing: empty after trim, or exactly one of "done", "yes",
 * "ok", "true", "n/a", "na", "none", "-" (case ignored). Anything else counts, however short: what evidence
 * shows a test passing is the verified rule's business, not this check's.
 */
export function isPlaceholderEvidence(text: string | undefined): boolean {
	const t = (text ?? "").trim().toLowerCase();
	return t === "" || PLACEHOLDER_EVIDENCE.has(t);
}

/** `list` without its placeholders (isPlaceholderCriterion for `goal`), or undefined when nothing is left. */
export function realCriteria(list: readonly string[] | undefined, goal: string): string[] | undefined {
	const kept = (list ?? []).filter((text) => !isPlaceholderCriterion(text, goal));
	return kept.length ? kept : undefined;
}
