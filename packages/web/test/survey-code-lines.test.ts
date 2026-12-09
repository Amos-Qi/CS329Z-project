// @vitest-environment happy-dom
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { describe, expect, it } from "vitest";
import { type CodeLine, newFileLines, outputLines } from "../src/model/format.ts";
import { CodeBlock } from "../src/ui/primitives.tsx";
import { NumberedCode, SurveyCodeProvider, surveyMarkdownComponents } from "../survey/NumberedCode.tsx";

function render(element: ReactElement) {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(element);
	return container;
}

function surveyBlock(lines: CodeLine[], diff = false) {
	return render(h(SurveyCodeProvider, null, h(CodeBlock, { lines, diff })));
}

function numbers(container: Element) {
	return Array.from(container.querySelectorAll(".numbered-code > div"), (row) =>
		Array.from(row.querySelectorAll(".line-gutter"), (gutter) => gutter.getAttribute("data-number")),
	);
}

function source(container: Element) {
	return Array.from(container.querySelectorAll(".line-text"), (line) => line.textContent);
}

describe("survey code line numbers", () => {
	it("uses old and new file offsets independently across unified diff hunks", () => {
		const block = surveyBlock(
			[
				["h", "--- a/foo.py"],
				["h", "+++ b/foo.py"],
				["h", "@@ -2,3 +7,3 @@ function"],
				["c", " first"],
				["d", "-old"],
				["a", "+new"],
				["h", "\\ No newline at end of file"],
				["c", " last"],
				["h", "@@ -18 +42,2 @@"],
				["c", " keep"],
				["a", "+insert"],
				["h", "@@ -30,1 +58,0 @@"],
				["d", "-remove"],
				["h", "  … 5 more lines"],
			],
			true,
		);
		expect(numbers(block)).toEqual([
			[null, null],
			[null, null],
			[null, null],
			["2", "7"],
			["3", null],
			[null, "8"],
			[null, null],
			["4", "9"],
			[null, null],
			["18", "42"],
			[null, "43"],
			[null, null],
			["30", null],
			[null, null],
		]);
		expect(source(block).slice(3, 6)).toEqual([" first", "-old", "+new"]);
	});

	it("numbers the added lines of a recorded new file", () => {
		const block = surveyBlock(newFileLines("first\r\n\r\nlast\r\n"), true);
		expect(numbers(block)).toEqual([
			[null, null],
			[null, "1"],
			[null, "2"],
			[null, "3"],
		]);
	});

	it("numbers every physical line of a multiline shell command and its output", () => {
		const block = surveyBlock(outputLines("0\n", 'python -c "x = 0\nprint(x)"'));
		expect(numbers(block)).toEqual([["1"], ["2"], ["3"]]);
		expect(source(block)).toEqual(['$ python -c "x = 0', 'print(x)"', "0"]);
	});

	it("retains indentation and blank lines and keeps gutter numbers out of the source text", () => {
		const block = render(h(NumberedCode, { text: "fn()\r\n\treturn '<T>'  \r\n\r\n", label: "demo.py" }));
		expect(numbers(block)).toEqual([["1"], ["2"], ["3"]]);
		expect(source(block)).toEqual(["fn()", "\treturn '<T>'  ", ""]);
		expect([...block.querySelectorAll(".line-gutter")].every((gutter) => gutter.textContent === "")).toBe(true);
		expect(block.querySelector<HTMLElement>('section[aria-label="demo.py"]')?.tabIndex).toBe(0);
	});

	it("numbers Markdown code blocks while retaining inline code", () => {
		const block = render(
			h(Markdown, { components: surveyMarkdownComponents }, "Use `fmt`.\n\n    if x:\n        fmt(x)\n"),
		);
		expect(block.querySelector("p code")?.textContent).toBe("fmt");
		expect(source(block)).toEqual(["if x:", "    fmt(x)"]);
		expect(numbers(block)).toEqual([["1"], ["2"]]);
	});

	it("uses the original code block outside the survey", () => {
		const block = render(h(CodeBlock, { lines: [["a", "+example"]], diff: true }));
		expect(block.querySelector(".numbered-code")).toBeNull();
		expect(block.querySelector(".code .a")?.textContent).toBe("+example");
	});
});
