import type { ModuleId } from "@vcm/protocol";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { mapModel, SummaryMap } from "../src/components/SummaryMap.tsx";
import { PRE, type SummaryModule, type SummaryView } from "../src/model/panel.ts";

// the map's hooks hold only the measured width and the module you point at: as plain values here, so
// the component can also be called as a function and its buttons pressed (there is no DOM)
vi.mock("react", async (load) => {
	const react = await load<typeof import("react")>();
	return {
		...react,
		useRef: <T>(v: T) => ({ current: v }),
		useState: <T>(v: T) => [v, () => {}],
		useLayoutEffect: () => {},
	};
});

function mod(id: ModuleId, title: string, over: Partial<SummaryModule> = {}): SummaryModule {
	return {
		id,
		title,
		status: "verified",
		outcome: "verified",
		cell: "verified by tests",
		open: [],
		words: "verified by tests",
		dropped: false,
		criteria: { verified: 1, claimed: 0, failed: 0, unreported: 0, total: 1 },
		tests: { pass: 1, fail: 0 },
		attempts: 1,
		interventions: 0,
		flag: false,
		label: `${id} ${title}, verified by tests`,
		desc: "",
		...over,
	};
}

function summary(over: Partial<SummaryView>): SummaryView {
	return {
		status: "completed",
		runClock: "1:00",
		outcome: "",
		outcomeParts: [],
		counts: {} as SummaryView["counts"],
		modules: [],
		interventions: [],
		dependencies: [],
		declared: [],
		flags: [],
		files: [],
		total: { files: 0, add: 0, del: 0 },
		...over,
	};
}

const file = (path: string, by: string[]) => ({ path, add: 1, del: 0, by });

/**
 * Five modules: M1 → M2 → M3 and M1 → M4 declared; M3 read a file M1 wrote (the chain implies it); M4
 * read one M2 wrote and one M5 wrote (M5 a re-plan dropped after it ran), neither ordered by the plan;
 * M3 and M4 both changed src/c.py (not ordered either), M2 and M3 both changed d.py (declared).
 */
const five = summary({
	modules: [
		mod("M1", "Registry"),
		mod("M2", "Cart"),
		mod("M3", "Rounding"),
		mod("M4", "Tests"),
		mod("M5", "Docs", { dropped: true, label: "M5 Docs, verified by tests, dropped from the plan" }),
	],
	declared: [
		["M1", "M2"],
		["M2", "M3"],
		["M1", "M4"],
	],
	dependencies: [
		{ from: "M1", to: "M3", via: "src/a.py", implied: ["M1", "M2", "M3"] },
		{ from: "M2", to: "M4", via: "src/b.py" },
		{ from: "M5", to: "M4", via: "docs/e.md" },
	],
	files: [
		file("src/a.py", ["M1"]),
		file("src/b.py", ["M2", "M4"]),
		file("src/c.py", [PRE, "M4", "M3"]),
		file("d.py", ["M2", "M3"]),
		file("docs/e.md", ["M5"]),
		file("setup.cfg", [PRE]),
	],
});

const render = (s: SummaryView, onOpen: (id: ModuleId) => void = () => {}) =>
	renderToStaticMarkup(createElement(SummaryMap, { summary: s, onOpen }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

/** Every element in a rendered tree, depth first, rendering function components as it goes. */
function elements(node: ReactNode): { type: unknown; props: Record<string, unknown> }[] {
	if (Array.isArray(node)) return node.flatMap(elements);
	if (!isValidElement(node)) return [];
	const props = node.props as Record<string, unknown>;
	if (typeof node.type === "function") return elements((node.type as (p: unknown) => ReactNode)(props));
	return [{ type: node.type, props }, ...elements(props.children as ReactNode)];
}

describe("the summary's module map: the model", () => {
	const model = mapModel(five);

	it("the final plan's modules in order, then the dropped one, each with the files it changed", () => {
		expect(model.nodes.map((n) => [n.id, n.dropped, n.files])).toEqual([
			["M1", false, ["src/a.py"]],
			["M2", false, ["src/b.py", "d.py"]],
			["M3", false, ["src/c.py", "d.py"]],
			["M4", false, ["src/b.py", "src/c.py"]],
			["M5", true, ["docs/e.md"]],
		]);
	});

	it("the declared dependencies, and one link per pair the files show, marked by how the plan stands", () => {
		expect(model.plan.map((l) => [l.from, l.to, l.kind])).toEqual([
			["M1", "M2", "declared"],
			["M2", "M3", "declared"],
			["M1", "M4", "declared"],
		]);
		expect(model.files.map((l) => [l.from, l.to, l.kind, l.files])).toEqual([
			// recorded: the chain implies one, the plan orders neither of the others
			["M1", "M3", "ordered", ["src/a.py"]],
			// (both changed src/b.py too: the same link)
			["M2", "M4", "undeclared", ["src/b.py"]],
			["M5", "M4", "undeclared", ["docs/e.md"]],
			// both changed a file: in plan order, the plan neither declares nor orders M3 and M4
			["M3", "M4", "undeclared", ["src/c.py"]],
			// the plan declares M2 → M3
			["M2", "M3", "ordered", ["d.py"]],
		]);
	});
});

describe("SummaryMap (server render)", () => {
	it("a labelled section whose only focus stops are the modules' buttons, named as the Modules list's rows", () => {
		const out = render(five);
		expect(out).toMatch(
			/^<section class="sum-sec smap-sec" aria-labelledby="sumMapH"><h3 class="lab" id="sumMapH">Module map<\/h3>/,
		);
		const buttons = [
			...out.matchAll(
				/<button type="button" class="smap-n" data-k="map-(M\d)" aria-label="([^"]*)" aria-describedby="([^"]*)"/g,
			),
		];
		expect(buttons.map((b) => b[1])).toEqual(["M1", "M2", "M3", "M4", "M5"]);
		expect(buttons[4]?.[2]).toBe("M5 Docs, verified by tests, dropped from the plan");
		// each described by the files it changed, in words
		expect(out).toContain(`<span class="sr-only" id="${buttons[3]?.[3]}">Changed src/b.py and src/c.py</span>`);
		// (the same in the tooltip, shown above the module: under it run its links' labels)
		expect(out).toContain('data-tip="Changed src/b.py and src/c.py" data-tip-above=""');
		expect(out).toMatch(/<li class="dropped"><button[^>]*data-k="map-M5"/);
		// nothing else takes focus, and the lines and labels are hidden from screen readers
		expect(out).not.toContain("tabindex");
		for (const svg of out.match(/<svg[^>]*>/g) ?? []) expect(svg).toContain('aria-hidden="true"');
		const bands = out.match(/<div class="smap-band"[^>]*>/g) ?? [];
		expect(bands).toHaveLength(1);
		expect(bands[0]).toContain('aria-hidden="true"');
	});

	it("wide: a column per module, declared links over them (neighbours an arrow between), file links under them", () => {
		const out = render(five);
		expect(out).toContain('class="smap wide"');
		expect(out).toContain("--smap-n:5");
		const links = [...out.matchAll(/<g class="smap-e (\w+)" data-link="([^"]+)"/g)].map((m) => [m[1], m[2]]);
		expect(links).toEqual([
			// over the modules, the declared link that skips one; then the arrows between neighbours
			["declared", "declared:M1:M4"],
			["declared", "declared:M1:M2"],
			["declared", "declared:M2:M3"],
			// under them, the files' links (the shortest first take the lanes nearest the modules)
			["ordered", "ordered:M1:M3"],
			["undeclared", "undeclared:M2:M4"],
			["undeclared", "undeclared:M5:M4"],
			["undeclared", "undeclared:M3:M4"],
			["ordered", "ordered:M2:M3"],
		]);
		// every line ends in an arrow into the module that touched the file after the other (or depends)
		expect(out.match(/class="smap-a"/g)).toHaveLength(8);
		// labelled with the file's name, its path in the tooltip; one the plan does not order outlined
		const labels = [
			...out.matchAll(/<span class="smap-lb (\w+)"[^>]*><span class="fn mono" data-tip="([^"]+)">([^<]+)</g),
		];
		expect(labels.map((m) => [m[1], m[2], m[3]])).toEqual([
			["ordered", "src/a.py", "a.py"],
			["undeclared", "src/b.py", "b.py"],
			["undeclared", "docs/e.md", "e.md"],
			["undeclared", "src/c.py", "c.py"],
			["ordered", "d.py", "d.py"],
		]);
		// a module's files, a line each, by name
		expect(out).toMatch(
			/data-k="map-M4".*?<span class="smap-f fn mono">b\.py<\/span><span class="smap-f fn mono">c\.py<\/span>/,
		);
		// the key names the three kinds, for the eye only
		expect(out).toMatch(/<ul class="smap-key" aria-hidden="true">/);
		expect(text(out)).toContain("declared in the plan touched the same file touched the same file, not in the plan");
	});

	it("stacked when a module would be too narrow: rows, each file link's label in the row it points into", () => {
		const ids = ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8"];
		const eight = summary({
			modules: ids.map((id) => mod(id, `Module ${id}`)),
			declared: [
				["M1", "M2"],
				["M2", "M3"],
			],
			dependencies: [
				{ from: "M1", to: "M7", via: "src/a.py" },
				{ from: "M1", to: "M3", via: "src/b.py", implied: ["M1", "M2", "M3"] },
			],
			files: [file("src/a.py", ["M1"]), file("src/b.py", ["M1"]), file("README.md", ["M2", "M8"])],
		});
		const out = render(eight);
		expect(out).toContain('class="smap rows"');
		expect(out.match(/<g class="smap-e/g)).toHaveLength(5);
		// no wider than ROWS_MAX, so the gutters and labels stay near the titles on a desktop column
		expect(out).toMatch(/<div class="smap-rows" style="[^"]*max-width:560px"><svg class="smap-band" width="560"/);
		// the labels, in the row of the module each link points into, the file's path in the tooltip: one
		// the plan does not order outlined, one it orders quiet (M3 only read b.py: its own list lacks it)
		const row = (id: string) =>
			out.slice(out.indexOf(`data-k="map-${id}"`), out.indexOf("</button>", out.indexOf(`data-k="map-${id}"`)));
		expect(row("M7")).toContain(
			'<span class="smap-in"><span class="smap-lb undeclared"><span class="fn mono" data-tip="src/a.py">a.py</span></span></span>',
		);
		expect(row("M3")).toContain(
			'<span class="smap-in"><span class="smap-lb ordered"><span class="fn mono" data-tip="src/b.py">b.py</span></span></span>',
		);
		expect(row("M3")).toContain('<span class="smap-more">no files changed</span>');
		expect(row("M1")).not.toContain("smap-in");
		// a module's files on one line
		expect(row("M8")).toContain('<span class="smap-f fn mono">README.md</span>');
		expect(out).not.toContain("+1 more");
	});

	it("wide: a file link's label sits where no other link's line drops through it", () => {
		// M1 → M3 and M2 → M4 interleave: the longer-lived M2 → M4 runs a lane deeper, and its line
		// leaves M2 between M1 → M3's ends
		const cross = summary({
			modules: [mod("M1", "Lexer"), mod("M2", "Parser"), mod("M3", "Checker"), mod("M4", "Emitter")],
			dependencies: [
				{ from: "M1", to: "M3", via: "tokens.py" },
				{ from: "M2", to: "M4", via: "ast_nodes.py" },
			],
			files: [file("tokens.py", ["M1"]), file("ast_nodes.py", ["M2"])],
		});
		const out = render(cross);
		expect(out).toContain('class="smap wide"');
		const lines = new Map(
			[...out.matchAll(/data-link="undeclared:(M\d:M\d)"><path d="([^"]+)"/g)].map((m) => {
				const nums = (m[2] as string).match(/-?[\d.]+/g)?.map(Number) ?? [];
				return [m[1], { x1: nums[0] as number, x2: nums[nums.length - 2] as number }];
			}),
		);
		const labels = new Map(
			[
				...out.matchAll(
					/<span class="smap-lb undeclared" style="left:([\d.]+)px;width:([\d.]+)px;top:(\d+)px"><span class="fn mono" data-tip="[^"]+">([^<]+)</g,
				),
			].map((m) => [m[4], { left: Number(m[1]), right: Number(m[1]) + Number(m[2]), top: Number(m[3]) }]),
		);
		const tokens = labels.get("tokens.py");
		const ast = labels.get("ast_nodes.py");
		const deep = lines.get("M2:M4");
		const shallow = lines.get("M1:M3");
		if (!tokens || !ast || !deep || !shallow) throw new Error(`missing: ${out}`);
		// tokens.py's label is in its own link's span, clear of both of M2 → M4's lines
		expect(tokens.top).toBeLessThan(ast.top);
		expect(tokens.left).toBeGreaterThanOrEqual(Math.min(shallow.x1, shallow.x2));
		expect(tokens.right).toBeLessThanOrEqual(Math.max(shallow.x1, shallow.x2));
		for (const x of [deep.x1, deep.x2]) expect(x <= tokens.left - 6 || x >= tokens.right + 6).toBe(true);
		// the deepest label has nothing under it to dodge: centred on its whole span, 6px in from each end
		expect(ast.left).toBe(Math.min(deep.x1, deep.x2) + 6);
		expect(ast.right).toBe(Math.max(deep.x1, deep.x2) - 6);
	});

	it("says so when nothing links the modules; nothing for a single module", () => {
		const apart = summary({
			modules: [mod("M1", "Game"), mod("M2", "Server")],
			files: [
				file("game.js", ["M1"]),
				file("server.js", ["M2"]),
				file("a", ["M2"]),
				file("b", ["M2"]),
				file("c", ["M2"]),
			],
		});
		const out = render(apart);
		expect(out).not.toContain("smap-band");
		expect(out).not.toContain("smap-e");
		expect(out).not.toContain("smap-key");
		expect(out).toContain(
			'<p class="smap-none">The plan declared no dependencies, and no module touched a file another one had changed</p>',
		);
		// three files a module at most, then how many more
		expect(text(out)).toContain("server.js a b +1 more");
		expect(render(summary({ modules: [mod("M1", "Only")] }))).toBe("");
	});

	it("a module's button opens its card", () => {
		const onOpen = vi.fn();
		const buttons = elements(SummaryMap({ summary: five, onOpen })).filter((e) => e.type === "button");
		expect(buttons.map((b) => b.props["data-k"])).toEqual(["map-M1", "map-M2", "map-M3", "map-M4", "map-M5"]);
		for (const i of [2, 4]) (buttons[i]!.props.onClick as () => void)();
		expect(onOpen.mock.calls).toEqual([["M3"], ["M5"]]);
	});
});
