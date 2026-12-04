import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_SKIN, SKINS, useSkin, useSkinEpoch } from "../src/skins/index.ts";
import { BLURB_MAX, MOTIFS, type SkinMeta, type SkinPalette } from "../src/skins/settings.ts";
import { headTags, readSkins, rebase } from "../vite-skins.ts";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const read = (path: string) => readFileSync(src + path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const SHARED = ["styles/base.css", "styles/motion.css", "styles/final.css"];
/** Skin folders (one with neither file is a leftover the build skips too). */
const SKIN_IDS = readdirSync(`${src}skins`, { withFileTypes: true })
	.filter((d) => d.isDirectory() && ["skin.json", "skin.css"].some((f) => existsSync(`${src}skins/${d.name}/${f}`)))
	.map((d) => d.name)
	.sort();
/** Custom properties the page sets from script (always read with a fallback). */
const SET_BY_SCRIPT = new Set(["--i", "--now-h", "--harness-h"]);

/** Every .ts/.tsx file under src outside skins/. */
function sources(dir = src): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
		const path = `${dir}${d.name}`;
		if (d.isDirectory()) return d.name === "skins" ? [] : sources(`${path}/`);
		return /\.tsx?$/.test(d.name) ? [path] : [];
	});
}

/**
 * Tokens the shared CSS and the components read without a fallback and do not set themselves: every
 * skin defines them.
 */
function requiredTokens(): string[] {
	const text = [...SHARED.map(read), ...sources().map((f) => readFileSync(f, "utf8"))].join("\n");
	const shared = SHARED.map(read).join("\n");
	const set = new Set([...shared.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
	const used = new Set([...text.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map((m) => m[1] as string));
	return [...used].filter((t) => !set.has(t) && !SET_BY_SCRIPT.has(t)).sort();
}

/** The declarations of a skin's first top-level rule for `selector` (tokens live in flat blocks). */
function block(css: string, selector: string): string {
	const at = css.indexOf(`\n${selector} {`);
	const start = at < 0 && css.startsWith(`${selector} {`) ? 0 : at;
	if (start < 0) return "";
	const open = css.indexOf("{", start);
	return css.slice(open + 1, css.indexOf("\n}", open));
}

const defines = (decls: string, token: string) => new RegExp(`(^|[;{\\s])${token}\\s*:`, "m").test(decls);

/** A token's value in a block of declarations ("" when it is not there). */
const tokenValue = (decls: string, token: string) =>
	decls.match(new RegExp(`(?:^|[;{\\s])${token}\\s*:\\s*([^;]+);`, "m"))?.[1]?.trim() ?? "";

/** A colour as compared: lowercase, and `#rgb` written out as `#rrggbb`. */
const colour = (c: string) =>
	c
		.trim()
		.toLowerCase()
		.replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/, "#$1$1$2$2$3$3");

/**
 * Where a skin's preview page, card and text differ from its --bg, --card and --fg, theme by theme
 * (none when they match, or when it has no preview). The light block holds only the tokens that
 * change, so one it leaves out keeps its :root value.
 */
function previewMismatch(css: string, preview: SkinMeta["preview"]): string[] {
	if (!preview) return [];
	const root = block(css, ":root");
	const light = block(css, '[data-theme="light"]');
	return (["--bg", "--card", "--fg"] as const).flatMap((token, i) =>
		(["dark", "light"] as const).flatMap((theme) => {
			const value = (theme === "light" && tokenValue(light, token)) || tokenValue(root, token);
			const drawn = preview[theme][i] as string;
			return colour(drawn) === colour(value)
				? []
				: [`${theme} ${token}: preview ${drawn}, skin.css ${value || "none"}`];
		}),
	);
}

/** `#rgb`, `#rrggbb` or `rgb()`/`rgba()` with commas as [r, g, b, alpha]; undefined for anything else. */
function rgba(c: string): [number, number, number, number] | undefined {
	const hex = colour(c).match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/);
	if (hex) return [...hex.slice(1).map((h) => Number.parseInt(h, 16)), 1] as [number, number, number, number];
	const fn = c.trim().match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
	return fn ? [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] === undefined ? 1 : Number(fn[4])] : undefined;
}

/** WCAG contrast of `fg` drawn over the opaque `bg`. */
function contrast(fg: [number, number, number, number], bg: [number, number, number, number]): number {
	const lum = (c: number[]) =>
		c
			.slice(0, 3)
			.map((v) => v / 255)
			.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
			.reduce((sum, v, i) => sum + v * ([0.2126, 0.7152, 0.0722][i] as number), 0);
	const a = fg[3];
	const over = [0, 1, 2].map((i) => (fg[i] as number) * a + (bg[i] as number) * (1 - a));
	const [hi, lo] = [lum(over), lum(bg)].sort((x, y) => y - x) as [number, number];
	return (hi + 0.05) / (lo + 0.05);
}

/**
 * A secondary button's own edge (`--btn2-border`, a skin's own token) on its card, theme by theme, where
 * it is under 3:1 (the light block's value, or the :root one it keeps).
 */
function faintButtonEdges(css: string): string[] {
	const root = block(css, ":root");
	const light = block(css, '[data-theme="light"]');
	return (["dark", "light"] as const).flatMap((theme) => {
		const value = (token: string) => (theme === "light" && tokenValue(light, token)) || tokenValue(root, token);
		const edge = rgba(value("--btn2-border"));
		const card = rgba(value("--card"));
		if (!edge || !card) return [];
		const ratio = contrast(edge, card);
		return ratio >= 3 ? [] : [`${theme}: ${value("--btn2-border")} on ${value("--card")} is ${ratio.toFixed(2)}:1`];
	});
}

/** Reads both skin hooks, for rendering on the server. */
const SkinProbe = () => createElement("i", null, `${useSkin()}:${useSkinEpoch()}`);

describe("skins", () => {
	it("the default skin exists, and the registry has every folder", () => {
		expect(SKIN_IDS).toContain(DEFAULT_SKIN);
		expect(SKINS.map((s) => s.id).sort()).toEqual(SKIN_IDS);
	});

	it("components that read the skin can be rendered on the server", () => {
		expect(renderToStaticMarkup(createElement(SkinProbe))).toBe("<i>:0</i>");
	});

	it("the shared CSS and components read the documented tokens, and no skin's own palette", () => {
		const tokens = requiredTokens();
		for (const t of ["--bg", "--ring", "--on-ok", "--ease"]) expect(tokens).toContain(t);
		expect(tokens.filter((t) => /pink|cyan|purple|neon|^--glow-|^--grad|^--grid|^--scan/.test(t))).toEqual([]);
	});

	it("index.html gets the layers in cascade order, the default skin applying and the others off", () => {
		const tags = headTags(src);
		const styles = tags.filter((t) => t.tag === "style").map((t) => t.attrs ?? {});
		const order = styles.map((a) => (a["data-vcm"] === "skin" ? `skin:${a["data-skin"]}` : a["data-vcm"]));
		expect(order).toEqual(["base", ...readSkins(src).map((s) => `skin:${s.id}`), "motion", "final"]);
		for (const a of styles.filter((x) => x["data-vcm"] === "skin"))
			expect(a.media).toBe(a["data-skin"] === DEFAULT_SKIN ? undefined : "not all");
		expect(tags.map((t) => t.tag).slice(-2)).toEqual(["script", "noscript"]);
		// the chooser comes before any font stylesheet, so first paint waits only for the chosen skin's fonts
		expect(tags.filter((t) => t.tag === "link" && t.attrs?.rel === "stylesheet")).toEqual([]);
	});

	describe("the build's checks (on a scratch skins folder)", () => {
		function scratch(skins: Record<string, Record<string, string>>): string {
			const dir = mkdtempSync(join(tmpdir(), "vcm-skins-"));
			mkdirSync(join(dir, "styles"));
			for (const f of ["base", "motion", "final"]) writeFileSync(join(dir, "styles", `${f}.css`), `/* ${f} */`);
			for (const [id, files] of Object.entries(skins)) {
				mkdirSync(join(dir, "skins", id), { recursive: true });
				for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "skins", id, name), text);
			}
			return dir;
		}
		const ok = { "skin.json": '{ "label": "V" }', "skin.css": ":root { --bg: #000; }" };

		it("nothing in a skin's CSS can close its <style> early", () => {
			const dir = scratch({
				[DEFAULT_SKIN]: { ...ok, "skin.css": '/* lives in a <style>…</style> */ a { content: "</STYLE>"; }' },
			});
			const css = headTags(dir).find((t) => t.attrs?.["data-skin"] === DEFAULT_SKIN)?.children as string;
			expect(css).not.toMatch(/<\/style/i);
			expect(css).toContain("<\\/STYLE>");
		});

		it("a skin's relative url() and @import point into its folder", () => {
			expect(
				rebase(`a { b: url(./n.png), url("i/x.svg"), url(/abs.png), url(data:x), url(#f); } @import "m.css";`, "paper"),
			).toBe(
				`a { b: url(/src/skins/paper/n.png), url("/src/skins/paper/i/x.svg"), url(/abs.png), url(data:x), url(#f); } @import "/src/skins/paper/m.css";`,
			);
		});

		it("takes a blurb and a preview, and leaves both out of a skin without them", () => {
			const preview = {
				dark: ["#000", "#111111", "#eee", "#0af", "#f0a"],
				light: ["#fff", "#fff", "#111", "#05a", "#a05"],
			};
			const json = JSON.stringify({ label: "V", blurb: "One short line", preview });
			const [skin] = readSkins(scratch({ [DEFAULT_SKIN]: { ...ok, "skin.json": json } }));
			expect(skin?.blurb).toBe("One short line");
			expect(skin?.preview).toEqual(preview);
			const [plain] = readSkins(scratch({ [DEFAULT_SKIN]: ok }));
			expect(plain?.blurb).toBeUndefined();
			expect(plain?.preview).toBeUndefined();
		});

		it("rejects a malformed blurb or preview", () => {
			const meta = (extra: Record<string, unknown>) => ({
				[DEFAULT_SKIN]: { ...ok, "skin.json": JSON.stringify({ label: "V", ...extra }) },
			});
			const five = ["#000", "#111", "#222", "#333", "#444"];
			for (const blurb of ["", "  ", 7, "two\nlines", "x".repeat(BLURB_MAX + 1)])
				expect(() => readSkins(scratch(meta({ blurb })))).toThrow(/"blurb" is one short line/);
			expect(readSkins(scratch(meta({ blurb: "x".repeat(BLURB_MAX) })))[0]?.blurb).toHaveLength(BLURB_MAX);
			for (const preview of [null, "#000", five, { dark: five }, { dark: five, light: five.slice(1) }])
				expect(() => readSkins(scratch(meta({ preview })))).toThrow(/"preview"/);
			for (const bad of ["#12345", "000000", "#00000080", "red", "#ggg", 0])
				expect(() => readSkins(scratch(meta({ preview: { dark: five, light: [...five.slice(1), bad] } })))).toThrow(
					/"light" is 5 hex colours/,
				);
			expect(() => readSkins(scratch(meta({ preview: { dark: five, light: five, dim: five } })))).toThrow(
				/"preview" has an unknown key dim/,
			);
		});

		it("takes a motif, one of the shared ones", () => {
			const meta = (motif: unknown) => ({
				[DEFAULT_SKIN]: { ...ok, "skin.json": JSON.stringify({ label: "V", motif }) },
			});
			for (const motif of MOTIFS) expect(readSkins(scratch(meta(motif)))[0]?.motif).toBe(motif);
			expect(readSkins(scratch({ [DEFAULT_SKIN]: ok }))[0]?.motif).toBeUndefined();
			for (const motif of ["", "Grid", "stars", 1, null])
				expect(() => readSkins(scratch(meta(motif)))).toThrow(/"motif" is one of grid, hills/);
		});

		it("compares a preview with the tokens as the README says (shorthand, case, light falls back to :root)", () => {
			const css =
				':root {\n\t--bg: #000;\n\t--card: #FFFFFF;\n\t--fg: #abc;\n}\n[data-theme="light"] {\n\t--bg: #fff;\n}\n';
			const five = (bg: string, card: string, fg: string) => [bg, card, fg, "#000", "#000"] as SkinPalette;
			expect(
				previewMismatch(css, { dark: five("#000000", "#fff", "#AABBCC"), light: five("#FFF", "#ffffff", "#abc") }),
			).toEqual([]);
			expect(previewMismatch(css, { dark: five("#000", "#fff", "#abc"), light: five("#fff", "#eee", "#abc") })).toEqual(
				["light --card: preview #eee, skin.css #FFFFFF"],
			);
			expect(previewMismatch(css, undefined)).toEqual([]);
		});

		it("measures a secondary button's edge on the card as drawn (its alpha over the card; light falls back to :root)", () => {
			const css = (light: string) =>
				`:root {\n\t--card: #22093d;\n\t--btn2-border: rgba(1, 205, 254, 0.55);\n}\n[data-theme="light"] {\n\t--card: #fff4fc;\n${light}}\n`;
			expect(faintButtonEdges(css("\t--btn2-border: rgba(0, 136, 184, 0.55);\n"))).toEqual([
				"light: rgba(0, 136, 184, 0.55) on #fff4fc is 2.04:1",
			]);
			expect(faintButtonEdges(css("\t--btn2-border: rgba(0, 136, 184, 0.9);\n"))).toEqual([]);
			expect(faintButtonEdges(css(""))).toEqual(["light: rgba(1, 205, 254, 0.55) on #fff4fc is 1.43:1"]);
			expect(faintButtonEdges(":root {\n\t--card: #fff;\n}\n")).toEqual([]);
		});

		it("rejects a malformed skin and skips a leftover folder", () => {
			expect(() =>
				readSkins(scratch({ [DEFAULT_SKIN]: { ...ok, "skin.json": '{ "label": "V", "font": "x" }' } })),
			).toThrow(/unknown key font/);
			expect(() => readSkins(scratch({ [DEFAULT_SKIN]: ok, Paper: ok }))).toThrow(/folder name is its id/);
			expect(() => readSkins(scratch({ [DEFAULT_SKIN]: ok, paper: { "skin.css": "" } }))).toThrow(/both skin.json/);
			expect(readSkins(scratch({ [DEFAULT_SKIN]: ok, gone: { ".DS_Store": "" } })).map((s) => s.id)).toEqual([
				DEFAULT_SKIN,
			]);
			expect(() => readSkins(scratch({ paper: ok }))).toThrow(/DEFAULT_SKIN/);
		});
	});

	for (const id of SKIN_IDS) {
		describe(id, () => {
			it("has a valid skin.json and a skin.css (the build reads both)", () => {
				const skin = readSkins(src).find((s) => s.id === id);
				expect(skin?.label).toBeTruthy();
				expect(skin?.css.length).toBeGreaterThan(0);
			});

			// blurb, preview and motif are optional (the build checks their form): a skin with them keeps
			// to what the chooser draws
			it("writes its blurb, if any, as one line in sentence case with no full stop", () => {
				const blurb = readSkins(src).find((s) => s.id === id)?.blurb;
				if (blurb !== undefined) expect(blurb).toMatch(/^[A-Z][^\n]*[^.\s]$/);
			});

			it("draws its preview, if any, in its own --bg, --card and --fg", () => {
				const skin = readSkins(src).find((s) => s.id === id);
				expect(previewMismatch(read(`skins/${id}/skin.css`), skin?.preview)).toEqual([]);
			});

			it("draws a secondary button's own edge, if any, at 3:1 or more on its card in both themes", () => {
				expect(faintButtonEdges(read(`skins/${id}/skin.css`))).toEqual([]);
			});

			it("defines every token on :root and sets both colour schemes", () => {
				const css = read(`skins/${id}/skin.css`);
				const root = block(css, ":root");
				expect(requiredTokens().filter((t) => !defines(root, t))).toEqual([]);
				expect(root).toMatch(/color-scheme:\s*dark/);
				expect(block(css, '[data-theme="light"]')).toMatch(/color-scheme:\s*light/);
			});

			it("keeps the shared keyframe names free", () => {
				const shared = new Set(SHARED.flatMap((f) => [...read(f).matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1])));
				const own = [...read(`skins/${id}/skin.css`).matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]);
				expect(own.filter((k) => shared.has(k))).toEqual([]);
			});
		});
	}
});
