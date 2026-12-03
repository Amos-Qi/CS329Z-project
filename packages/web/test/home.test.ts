import { readFileSync } from "node:fs";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Home } from "../src/components/Home.tsx";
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

	it("puts Start a run first and the skin chooser after it, before the runs", () => {
		const headings = [...home().matchAll(/<h2 id="(\w+)">/g)].map((m) => m[1]);
		expect(headings).toEqual(["hStart", "hLook", "hRuns"]);
	});

	it("opens with the skin's entrances (it settles only once the skin changes while it is open)", () => {
		expect(home()).toMatch(/<main id="main" class="home">/);
		// what .settled stops: every card's and run row's entrance
		const base = readFileSync(new URL("../src/styles/base.css", import.meta.url), "utf8");
		expect(base).toMatch(/\.home\.settled > \*,\s*\.home\.settled \.rl > li \{\s*animation: none;/);
	});
});
