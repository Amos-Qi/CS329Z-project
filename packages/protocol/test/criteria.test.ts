import { describe, expect, it } from "vitest";
import {
	isPlaceholderCriterion,
	isPlaceholderEvidence,
	matchCriteria,
	REQUEST_OUTPUT,
	realCriteria,
	type ValidationResult,
} from "../src/index.ts";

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

describe("isPlaceholderCriterion", () => {
	it.each(["", "  ", "TBD", "todo", "N/A", "na", "None", "-", "…", "...", " tbd "])("%j is a placeholder", (text) => {
		expect(isPlaceholderCriterion(text, "Apply codes")).toBe(true);
	});

	it("treats the goal itself and the old auto-text as placeholders (trimmed, spacing collapsed, case ignored)", () => {
		expect(isPlaceholderCriterion("Apply codes", "Apply codes")).toBe(true);
		expect(isPlaceholderCriterion("  apply   CODES ", "Apply codes")).toBe(true);
		expect(isPlaceholderCriterion("Verify Apply codes", "Apply codes")).toBe(true);
		expect(isPlaceholderCriterion("verify  apply codes", "Apply  codes")).toBe(true);
		expect(isPlaceholderCriterion(REQUEST_OUTPUT, "Build the shop")).toBe(true);
		expect(REQUEST_OUTPUT).toBe("Fulfill the user's request");
	});

	it("keeps anything checkable, however short", () => {
		for (const text of [
			"Tests pass",
			"apply_code raises ValueError on BOGUS",
			"Verify the totals",
			"x",
			"Apply codes twice",
		])
			expect(isPlaceholderCriterion(text, "Apply codes")).toBe(false);
	});
});

describe("isPlaceholderEvidence", () => {
	it.each([undefined, "", "   ", "done", "Yes", "OK", "true", "n/a", "NA", "none", "-", " Done "])(
		"%j is not evidence",
		(text) => {
			expect(isPlaceholderEvidence(text)).toBe(true);
		},
	);

	it("accepts any other text: an exact stoplist, no length or format rule", () => {
		for (const text of ["python -m pytest -q: 4 passed", "read cart.py", "ok, 3 passed", "done: tests pass", "y"])
			expect(isPlaceholderEvidence(text)).toBe(false);
	});
});

describe("realCriteria", () => {
	it("removes placeholders and gives undefined when nothing is left", () => {
		expect(realCriteria(["TBD", "Verify Apply", "Codes apply", "Apply"], "Apply")).toEqual(["Codes apply"]);
		expect(realCriteria(["TBD", "Apply"], "Apply")).toBeUndefined();
		expect(realCriteria([], "Apply")).toBeUndefined();
		expect(realCriteria(undefined, "Apply")).toBeUndefined();
	});
});
