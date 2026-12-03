/**
 * The address the app reads (App.tsx writes `view` and `t` back):
 *
 *   ?run=<id>&view=modules|log|raw&t=<seq>
 *   &study=1&probe=<seq>&pid=P03&trace=T2&skin=<id>&theme=light|dark
 *
 * `t` is the replay position (seq of the last event shown; absent = the live end). `study=1` is study
 * mode: the condition (view) is fixed by the address and the Raw view is not offered (`view=raw` opens
 * Modules); `probe` clamps the replay at that event (`t` past it opens at the probe); `pid` and `trace`
 * name the participant and the trace in the study log; `skin` and `theme` pin the look (skins/index.ts
 * and main.tsx read those two). Outside study mode, the study parameters mean nothing.
 */

import type { Theme, View } from "./state/ui.ts";

/** What the address asks for. */
export interface Route {
	runId?: string;
	view: View;
	/** Replay position (seq), if any; in study mode never past `probe`. */
	t?: number;
	/** Study mode (`study=1`). */
	study: boolean;
	/** Study mode: the probe point (seq of the last event the participant may see). */
	probe?: number;
	/** Study mode: participant and trace ids, as given (study.ts checks their form before logging). */
	pid?: string;
	trace?: string;
	/** Study mode: the pinned theme (`theme=light|dark`, else dark). */
	theme?: Theme;
}

/** A whole number >= 0 written as digits only, else undefined. */
function seqParam(value: string | null): number | undefined {
	if (value === null || !/^\d{1,9}$/.test(value.trim())) return undefined;
	return Number(value.trim());
}

/** The route in `search` (location.search). */
export function parseRoute(search: string): Route {
	const p = new URLSearchParams(search);
	const study = p.get("study") === "1";
	const view = p.get("view");
	const route: Route = {
		runId: p.get("run") || undefined,
		view: view === "log" || (view === "raw" && !study) ? view : "modules",
		t: seqParam(p.get("t")),
		study,
	};
	if (!study) return route;
	route.probe = seqParam(p.get("probe"));
	route.pid = p.get("pid") ?? undefined;
	route.trace = p.get("trace") ?? undefined;
	route.theme = p.get("theme") === "light" ? "light" : "dark";
	if (route.probe !== undefined && route.t !== undefined && route.t > route.probe) route.t = route.probe;
	return route;
}
