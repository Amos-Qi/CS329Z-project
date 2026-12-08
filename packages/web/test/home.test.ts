import { readFileSync } from "node:fs";
import type { RunSummary } from "@vcm/protocol";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Home, RunLists, verifierTag } from "../src/components/Home.tsx";
import { blurbId, nameId, previewStyle, SkinPicker } from "../src/components/SkinPicker.tsx";
import { applySkin, SKINS, type Skin } from "../src/skins/index.ts";

// the skin on screen is the test's to set, and a pick is recorded instead of switching styles
const screen = vi.hoisted(() => ({ skin: "ghibli" }));
vi.mock("../src/skins/index.ts", async (load) => ({
	...(await load<typeof import("../src/skins/index.ts")>()),
	useSkin: () => screen.skin,
	applySkin: vi.fn(() => Promise.resolve()),
}));

beforeEach(() => {
	screen.skin = "ghibli";
	vi.mocked(applySkin).mockClear();
});

const render = (props: Parameters<typeof SkinPicker>[0] = {}) => renderToStaticMarkup(createElement(SkinPicker, props));
/** The attributes of every radio in the markup, in order. */
const radios = (html: string) =>
	[...html.matchAll(/<input([^>]*)>/g)].map((m) =>
		Object.fromEntries([...(m[1] as string).matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((a) => [a[1], a[2] ?? ""])),
	);
/** The text of the element with this id. */
const textOf = (html: string, id: string) => html.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`))?.[1];

/** Every element in a rendered tree (SkinPicker called as a plain function), depth first. */
function elements(node: ReactNode): { type: unknown; props: Record<string, unknown> }[] {
	if (Array.isArray(node)) return node.flatMap(elements);
	if (!isValidElement(node)) return [];
	const props = node.props as Record<string, unknown>;
	return [{ type: node.type, props }, ...elements(props.children as ReactNode)];
}

describe("the start screen's skin chooser", () => {
	it("offers every skin as a radio in one group, named by its label and described by its blurb", () => {
		const html = render();
		expect(html).toMatch(/<section class="hcard hlook"><h2 id="hLook">(<svg.*?<\/svg>)?Skin<\/h2>/);
		expect(html).toMatch(/role="radiogroup" aria-labelledby="hLook" style="--sk-n:5"/);
		const list = radios(html);
		expect(list.map((r) => r.value)).toEqual(SKINS.map((s) => s.id));
		for (const [i, r] of list.entries()) {
			const skin = SKINS[i] as Skin;
			expect(r).toMatchObject({ type: "radio", name: "skin" });
			expect(textOf(html, r["aria-labelledby"] as string)).toBe(skin.label);
			expect(textOf(html, r["aria-describedby"] as string)).toBe(skin.blurb);
		}
	});

	it("never gives two skins' names and blurbs the same id", () => {
		// `x-d` and `x`, both valid ids, once made the same id
		const ids = ["x", "x-d", "x-name", "x-desc"].flatMap((id) => [nameId(id), blurbId(id)]);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("draws each preview in that skin's own colours, for both themes, with its motif", () => {
		const html = render();
		for (const skin of SKINS) {
			const tile = html.slice(html.indexOf(`data-k="look-${skin.id}"`));
			const pv = tile.match(/<span class="sk-pv"[^>]*>/)?.[0] ?? "";
			expect(pv).toContain(`--pv-d-bg:${skin.preview?.dark[0]}`);
			expect(pv).toContain(`--pv-l-accent2:${skin.preview?.light[4]}`);
			expect(pv).toContain(skin.motif ? `data-motif="${skin.motif}"` : 'aria-hidden="true" style');
		}
	});

	it("checks the skin on screen, and only that one", () => {
		expect(
			radios(render())
				.filter((r) => "checked" in r)
				.map((r) => r.value),
		).toEqual(["ghibli"]);
		screen.skin = "particles";
		expect(
			radios(render())
				.filter((r) => "checked" in r)
				.map((r) => r.value),
		).toEqual(["particles"]);
		// none before a skin is shown
		screen.skin = "";
		expect(radios(render()).filter((r) => "checked" in r)).toEqual([]);
	});

	it("shows and remembers the skin you choose", () => {
		const inputs = elements(SkinPicker({})).filter((e) => e.type === "input");
		expect(inputs.map((e) => e.props.value)).toEqual(SKINS.map((s) => s.id));
		const pickParticles = inputs.find((e) => e.props.value === "particles")?.props.onChange as () => void;
		pickParticles();
		expect(vi.mocked(applySkin).mock.calls).toEqual([["particles", true]]);
	});

	it("is left out when there is only one skin", () => {
		expect(render({ skins: SKINS.slice(0, 1) })).toBe("");
	});

	it("gives a skin without a preview or blurb the neutral preview and no description", () => {
		const bare: Skin = { id: "plain", label: "Plain" };
		expect(previewStyle(bare)).toEqual({});
		const html = render({ skins: [SKINS[0] as Skin, bare] });
		const plain = radios(html).find((r) => r.value === "plain");
		expect(plain?.["aria-describedby"]).toBeUndefined();
		expect(html).toMatch(/data-k="look-plain"><span class="sk-pv" aria-hidden="true">/);
		// the neutral palette is the CSS fallback of every preview colour, in both themes
		const base = readFileSync(new URL("../src/styles/base.css", import.meta.url), "utf8");
		for (const theme of ["d", "l"])
			for (const slot of ["bg", "card", "ink", "accent", "accent2"])
				expect(base).toMatch(new RegExp(`var\\(--pv-${theme}-${slot}, #[0-9a-f]{3,6}\\)`));
	});
});

describe("Home", () => {
	const home = () => renderToStaticMarkup(createElement(Home, { onOpen: () => {} }));

	it("puts Start a run first, then the runs, and the skin chooser last", () => {
		const headings = [...home().matchAll(/<h2 id="(\w+)">/g)].map((m) => m[1]);
		expect(headings).toEqual(["hStart", "hRuns", "hBench", "hLook"]);
	});

	it("opens with the skin's entrances (it settles only once the skin changes while it is open)", () => {
		expect(home()).toMatch(/<main id="main" class="home">/);
		// what .settled stops: every card's and run row's entrance
		const base = readFileSync(new URL("../src/styles/base.css", import.meta.url), "utf8");
		expect(base).toMatch(/\.home\.settled > \*,\s*\.home\.settled \.rl > li \{\s*animation: none;/);
	});
});

describe("Home's SWE-bench section (Harbor trials the server lists)", () => {
	const app: RunSummary = {
		runId: "20261106-210005-toy-tree",
		taskId: "toy-tree",
		model: "faux/scripted-demo",
		startedAt: 2,
		live: false,
		status: "completed",
	};
	const trial = (trialId: string, reward: number | null, status = "completed"): RunSummary => ({
		runId: `harbor.job1.${trialId}`,
		taskId: "harbor-task",
		model: "openrouter/m",
		startedAt: 1,
		live: false,
		status,
		title: trialId.replace(/__\w+$/, ""),
		benchmark: {
			dataset: "swebench",
			job: "job1",
			trial: trialId,
			instance: trialId.replace(/__\w+$/, ""),
			reward,
		},
	});
	const lists = (runs: RunSummary[] | undefined) =>
		renderToStaticMarkup(
			createElement(RunLists, {
				runs,
				benchmarkOpen: true,
				tasks: [{ id: "toy-tree", title: "Toy tree", split: "dev", variants: [], scripted: true }],
				onOpen: () => {},
			}),
		);

	it("lists benchmark trials in their own section after the app's runs, by instance, with the verifier's result", () => {
		const html = lists([app, trial("astropy__astropy-12907__a1b2", 0)]);
		expect([...html.matchAll(/<h2 id="(\w+)">/g)].map((m) => m[1])).toEqual(["hRuns", "hBench"]);
		expect(html).toMatch(/<h2 id="hBench">(<svg.*?<\/svg>)?SWE-bench<\/h2>/);
		const [runs, bench] = html.split('<details class="hcard" aria-labelledby="hBench" open="">');
		expect(runs).toContain("Toy tree");
		expect(runs).not.toContain("astropy");
		expect(bench).toContain("astropy__astropy-12907");
		expect(bench).toMatch(/<span class="tag"[^>]*>not resolved<\/span>/);
		expect(bench).toContain('data-tip="Finished · verifier: not resolved · harbor.job1.astropy__astropy-12907__a1b2"');
	});

	it("tags resolved, not resolved and no verifier result; names a trial without a title by its instance", () => {
		const untitled = { ...trial("django__django-1__x", null, "aborted"), title: undefined };
		const html = lists([trial("a__a-1__x", 1), trial("b__b-2__x", 0.5), untitled]);
		expect([...html.matchAll(/<span class="tag"[^>]*>([^<]*)<\/span>/g)].map((m) => m[1])).toEqual([
			"resolved",
			"not resolved",
			"no verifier result",
		]);
		expect(html).toContain("django__django-1");
		expect(html).toContain('data-tip="Stopped · verifier: no verifier result · harbor.job1.django__django-1__x"');
		// only trials: the app's list says it has none
		expect(html).toContain('<div class="empty">No runs yet</div>');
	});

	it("keeps a trial's tag whole on a narrow row (it wraps under the instance); an app run's row is as before", () => {
		const html = lists([app, { ...app, runId: "r2", variant: "misleading-doc" }, trial("b__b-2__x", 0)]);
		const [runs, bench] = html.split('<details class="hcard" aria-labelledby="hBench" open="">');
		// the wrap rules live in styles/base.css (.rlb .nm.trial); the markup only names them
		expect(bench).toContain('<span class="nm trial">');
		expect(bench).toContain('<span class="inst">b__b-2</span>');
		expect(bench).toContain('<span class="tag">not resolved</span>');
		expect(bench).not.toContain("style=");
		expect(runs).not.toContain("style=");
		expect(runs).not.toContain("nm trial");
		expect(runs).toContain('<span class="tag">misleading-doc</span>');
	});

	it("has no SWE-bench section without trials, and no list before the runs arrive", () => {
		expect(lists([app])).not.toContain("hBench");
		expect(lists([])).toContain("No runs yet");
		const loading = lists(undefined);
		expect(loading).not.toContain("No runs yet");
		expect(loading).not.toContain("hBench");
	});

	it("reads resolved from a reward of at least 1", () => {
		expect([1, 0, 0.5, null].map(verifierTag)).toEqual([
			"resolved",
			"not resolved",
			"not resolved",
			"no verifier result",
		]);
	});
});
