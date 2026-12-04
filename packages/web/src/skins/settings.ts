/**
 * Skin settings shared by the page (skins/index.ts) and the build (vite-skins.ts, which writes the
 * skins into index.html). No imports, so the Vite config can load this file as it is.
 */

/** The skin shown when none is chosen (or the chosen one no longer exists). */
export const DEFAULT_SKIN = "vaporwave";

/** localStorage key of the chosen skin. */
export const SKIN_KEY = "vcm-skin";

/**
 * A skin's colours for the start screen's mini preview, as hex (`#rgb` or `#rrggbb`), from its own
 * tokens: the page (`--bg`), a card (`--card`), text (`--fg`), its accent (`--act` or its signature
 * accent) and a second signature colour.
 */
export type SkinPalette = [bg: string, card: string, ink: string, accent: string, accent2: string];

/** What a skin's `skin.json` holds (its id is the folder's name). */
export interface SkinMeta {
	/** Name on the skin switch and the start screen's chooser. */
	label: string;
	/** One short line under the name on the start screen's chooser (BLURB_MAX characters at most). */
	blurb?: string;
	/** The chooser's mini preview in each theme (only the chosen skin's CSS applies, so it cannot use the tokens). */
	preview?: { dark: SkinPalette; light: SkinPalette };
	/** What the preview draws in its sky, after the skin's hero (one of MOTIFS; the plain sun without one). */
	motif?: SkinMotif;
	/** Place in the list, lowest first (then by label). */
	order?: number;
	/** Stylesheet URL of the skin's web fonts (e.g. Google Fonts), if it uses any. */
	fonts?: string;
}

/**
 * The pictures a preview can draw in its sky, in its palette (styles/base.css draws each): `grid` a
 * sun setting behind a neon floor, `hills` rolling hills under a sun, `nodes` a field of linked points
 * around a glowing hub, `window` an app window with a progress stepper, `wash` soft pigment blooms.
 */
export const MOTIFS = ["grid", "hills", "nodes", "window", "wash"] as const;

/** One of MOTIFS. */
export type SkinMotif = (typeof MOTIFS)[number];

/** A skin id is its folder's name: lowercase letters, digits and dashes. */
export const SKIN_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The longest `blurb` (it sits under the name on a tile 130 to 180px wide, where 40 characters take two or three lines). */
export const BLURB_MAX = 48;

/** A preview colour: `#rgb` or `#rrggbb` (no alpha: the preview is drawn opaque). */
export const HEX_COLOUR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
