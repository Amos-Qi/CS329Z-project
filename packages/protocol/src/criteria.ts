/** Done-when criteria and the agent's results for them, shared by derive.ts and the extension's finish check. */

import type { ValidationResult } from "./model.ts";

const key = (s: string) => s.trim().toLowerCase();

/**
 * The agent's result for each criterion: the one with the same text (trimmed, case-insensitive), else the one
 * at the same position when it reported one result per criterion and that result names no other criterion.
 */
export function matchCriteria(
	texts: readonly string[],
	results: readonly ValidationResult[],
): (ValidationResult | undefined)[] {
	return texts.map((text, i) => {
		const atIndex = results.length === texts.length ? results[i] : undefined;
		return (
			results.find((r) => key(r.criterion) === key(text)) ??
			(atIndex && !texts.some((other) => key(other) === key(atIndex.criterion)) ? atIndex : undefined)
		);
	});
}
