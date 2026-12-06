import { describe, expect, it } from "vitest";
import { matchCriteria, type ValidationResult } from "../src/index.ts";

const r = (criterion: string, met: boolean | null = true): ValidationResult => ({ criterion, met });

describe("matchCriteria", () => {
	const texts = ["Percent discounts round correctly", "BIG20 stops applying below $50"];

	it("matches by text, trimmed and case-insensitive, in any order", () => {
		const a = r("  big20 STOPS applying below $50 ", false);
		const b = r("percent discounts round correctly");
		expect(matchCriteria(texts, [a, b])).toEqual([b, a]);
	});

	it("falls back to the position only when there is one result per criterion", () => {
		const one = r("Rounding works");
		const two = r("BIG20 minimum", false);
		expect(matchCriteria(texts, [one, two])).toEqual([one, two]);
		// fewer results than criteria: no positional match
		expect(matchCriteria(texts, [r("BIG20 minimum is re-checked after removal", false)])).toEqual([
			undefined,
			undefined,
		]);
	});

	it("never matches by position a result that names another criterion", () => {
		const named = r("BIG20 stops applying below $50");
		const other = r("Something else");
		// `named` matches the second criterion by text; `other` sits at index 1 but the first criterion has no
		// text match, and position 0 holds `named`, which names the second criterion
		expect(matchCriteria(texts, [named, other])).toEqual([undefined, named]);
	});

	it("handles empty lists", () => {
		expect(matchCriteria([], [r("x")])).toEqual([]);
		expect(matchCriteria(["a"], [])).toEqual([undefined]);
	});
});
