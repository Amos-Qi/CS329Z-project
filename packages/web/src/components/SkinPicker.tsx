/**
 * The start screen's skin chooser (Home's "Skin" card): one native radio per skin, so arrow keys,
 * focus and screen readers work as for any radio group. Each option is a tile (`.skb`): a mini
 * preview, the skin's name and its blurb. Choosing one shows that skin at once and remembers it
 * (applySkin(id, true)); the checked tile follows the skin on screen (useSkin), so the harness bar's
 * switch moves it too. Hidden when there is only one skin.
 *
 * The tiles sit in one row, one column per skin (`--sk-n`). Where the row has too little room for
 * their names (a phone), styles/base.css folds them into a row of previews with the chosen skin's
 * name and blurb under it; the markup stays the same.
 *
 * Only the chosen skin's CSS applies, so a preview cannot use the tokens: it is drawn in the colours
 * of the skin's `preview` (skin.json), both themes passed as custom properties (`--pv-d-bg` …
 * `--pv-l-accent2`), with the skin's `motif` in its sky; styles/base.css picks the palette by the
 * page's theme and stands in a neutral one for a skin without a `preview`.
 */

import type { CSSProperties } from "react";
import { applySkin, SKINS, type Skin, useSkin } from "../skins/index.ts";
import { Icon } from "../ui/icons.tsx";

/** A preview's colours, in SkinPalette order (settings.ts), as named in the custom properties. */
const SLOTS = ["bg", "card", "ink", "accent", "accent2"] as const;

/** The skin's preview colours as custom properties for its tile; none without a `preview`. */
export function previewStyle(skin: Pick<Skin, "preview">): CSSProperties {
	const vars: Record<string, string> = {};
	const { dark, light } = skin.preview ?? {};
	SLOTS.forEach((slot, i) => {
		if (dark?.[i]) vars[`--pv-d-${slot}`] = dark[i];
		if (light?.[i]) vars[`--pv-l-${slot}`] = light[i];
	});
	return vars as CSSProperties;
}

/** The ids of a tile's name and blurb (suffixed both, so no skin id can make one equal another's). */
export const nameId = (id: string) => `look-${id}-name`;
export const blurbId = (id: string) => `look-${id}-desc`;

/** Props of SkinPicker. */
export interface SkinPickerProps {
	/** The skins to offer (all of them; a test passes its own). */
	skins?: readonly Skin[];
}

/**
 * `<section class="hcard hlook">`: the "Skin" card, or nothing with fewer than two skins. The group
 * takes its name from the heading; the section has none, so it is not a second landmark of that name.
 */
export function SkinPicker({ skins = SKINS }: SkinPickerProps) {
	const shown = useSkin();
	if (skins.length < 2) return null;
	return (
		<section className="hcard hlook">
			<h2 id="hLook">
				<Icon name="layers" size={16} />
				Skin
			</h2>
			<div
				className="sk-l"
				role="radiogroup"
				aria-labelledby="hLook"
				style={{ "--sk-n": skins.length } as CSSProperties}
			>
				{skins.map((s) => (
					// the whole tile is the radio's label, so a click anywhere on it chooses
					<label key={s.id} className="skb" data-k={`look-${s.id}`}>
						<span className="sk-pv" aria-hidden="true" data-motif={s.motif} style={previewStyle(s)}>
							<span className="sk-cd">
								<span className="sk-ln" />
							</span>
						</span>
						<span className="sk-t">
							<input
								type="radio"
								name="skin"
								value={s.id}
								checked={s.id === shown}
								aria-labelledby={nameId(s.id)}
								aria-describedby={s.blurb ? blurbId(s.id) : undefined}
								onChange={() => void applySkin(s.id, true)}
							/>
							<span id={nameId(s.id)}>{s.label}</span>
						</span>
						{s.blurb ? (
							<span className="sk-d" id={blurbId(s.id)}>
								{s.blurb}
							</span>
						) : null}
					</label>
				))}
			</div>
		</section>
	);
}
