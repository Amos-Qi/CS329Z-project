/**
 * The run summary's module map: the run's high-level design at one glance. The final plan's modules in
 * plan order, or goal by goal in tree order for a hierarchical plan (summaryRows, with each top-level goal's
 * name over its modules), then any a re-plan dropped after they ran, each a button that opens its card and lists
 * the files it changed, and what links them. Over the modules run the dependencies the plan declared
 * (solid, an arrow into the module that depends); under them run the links the files show (labelled
 * with the file): a module touched a file another one wrote (SummaryView's recorded dependencies), or
 * both changed it. A link the plan neither declares nor orders is dashed in the warning colour; one the
 * plan declares or implies is dotted and quiet. Recorded links say "touched", never "depends on": the
 * trace shows the file, not why.
 *
 * Wide, the modules sit side by side and the links run in lanes over and under them, a file link's
 * label under its lane where no other line crosses it. Where a module would get under MIN_COL px (a
 * phone, a long plan), they stack as rows (ROWS_MAX px wide at most) and the links run in the gutters:
 * the plan's on the left, the files' on the right, a file link's label in the row it points into.
 * Only the column's width is measured; everything else is drawn from fixed sizes. A goal's name is a button
 * opening its detail over its modules' columns, wide, and a group tag before each module's id, stacked.
 *
 * For screen readers the map is a list of buttons, named as the Modules list's rows and described by
 * the files they changed: the only focus stops. The lines and labels are hidden, since the Dependencies
 * list says the dependencies in words and the whole-run files say who changed each file.
 */

import type { ModuleId } from "@vcm/protocol";
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { joinAnd } from "../model/format.ts";
import { type StationStatus, type SummaryView, summaryRows } from "../model/panel.ts";
import { Glyph } from "../ui/primitives.tsx";

// ---- the model -----------------------------------------------------------------------------------

/**
 * How a link stands with the plan: `declared` (the plan says the second depends on the first), or a
 * file link the plan `ordered` (declares it, or its declared chain implies it) or did not (`undeclared`).
 */
export type MapLinkKind = "declared" | "ordered" | "undeclared";

/** One module on the map. */
export interface MapNode {
	id: ModuleId;
	title: string;
	status: StationStatus;
	/** Accessible name: the Modules list's row label (`M2 Apply codes in the cart, verified by tests`). */
	label: string;
	/** A re-plan dropped it after it ran (its changes stay): after the plan's modules, marked. */
	dropped: boolean;
	/** The files it changed (the whole-run files, in their order). */
	files: string[];
	/** The top-level goal it is under, in a hierarchical plan (none for a top-level leaf, or a dropped module). */
	group?: { id: string; title: string };
}

/** One line between two modules. */
export interface MapLink {
	from: ModuleId;
	to: ModuleId;
	kind: MapLinkKind;
	/** The files that link them (none for a declared dependency). */
	files: string[];
}

/** What the map draws. */
export interface MapModel {
	nodes: MapNode[];
	/** The plan's declared dependencies, prerequisite → module. */
	plan: MapLink[];
	/**
	 * The links the files show, one per pair of modules: a recorded dependency (writer → the module that
	 * touched the file after it), then each file two modules changed (the earlier → the next one that
	 * changed it), unless a recorded one already joins that pair (its file is added there).
	 */
	files: MapLink[];
}

/** Whether the declared dependencies order `a` and `b` (either way round), directly or through a chain. */
function planOrders(declared: readonly [ModuleId, ModuleId][], a: ModuleId, b: ModuleId): boolean {
	const reach = (from: ModuleId, to: ModuleId) => {
		const seen = new Set([from]);
		const queue = [from];
		while (queue.length) {
			const at = queue.shift() as ModuleId;
			if (at === to) return true;
			for (const [p, m] of declared) {
				if (p === at && !seen.has(m)) {
					seen.add(m);
					queue.push(m);
				}
			}
		}
		return false;
	};
	return reach(a, b) || reach(b, a);
}

/**
 * The map of a run summary: its modules (goal by goal in a hierarchical plan, each with its goal), the declared
 * dependencies and the links the files show.
 */
export function mapModel(summary: SummaryView): MapModel {
	const nodes = summaryRows(summary).flatMap((r): MapNode[] => {
		if (r.kind !== "module") return [];
		const m = r.module;
		const group = r.goal && !r.goal.leaf ? { id: r.goal.id, title: r.goal.title } : undefined;
		return [
			{
				id: m.id,
				title: m.title,
				status: m.status,
				label: m.label,
				dropped: m.dropped,
				files: summary.files.filter((f) => f.by.includes(m.id)).map((f) => f.path),
				...(group ? { group } : {}),
			},
		];
	});
	const at = new Map(nodes.map((n, i) => [n.id, i]));
	const on = (id: string) => at.has(id);
	const plan: MapLink[] = summary.declared
		.filter(([a, b]) => on(a) && on(b))
		.map(([from, to]) => ({ from, to, kind: "declared", files: [] }));
	const links = new Map<string, MapLink>();
	const pair = (a: ModuleId, b: ModuleId) => ((at.get(a) ?? 0) < (at.get(b) ?? 0) ? `${a} ${b}` : `${b} ${a}`);
	for (const d of summary.dependencies) {
		if (!on(d.from) || !on(d.to)) continue;
		const kind: MapLinkKind = d.implied ? "ordered" : "undeclared";
		const files = d.via ? [d.via] : [];
		const had = links.get(pair(d.from, d.to));
		if (!had) links.set(pair(d.from, d.to), { from: d.from, to: d.to, kind, files });
		else {
			// (both ways round: one link, marked if either is)
			if (kind === "undeclared") had.kind = kind;
			for (const f of files) if (!had.files.includes(f)) had.files.push(f);
		}
	}
	for (const f of summary.files) {
		const by = f.by.filter(on).sort((a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0));
		for (let i = 0; i + 1 < by.length; i++) {
			const a = by[i] as ModuleId;
			const b = by[i + 1] as ModuleId;
			const had = links.get(pair(a, b));
			if (had) {
				if (!had.files.includes(f.path)) had.files.push(f.path);
				continue;
			}
			const kind: MapLinkKind = planOrders(summary.declared, a, b) ? "ordered" : "undeclared";
			links.set(pair(a, b), { from: a, to: b, kind, files: [f.path] });
		}
	}
	return { nodes, plan, files: [...links.values()] };
}

// ---- the layout ----------------------------------------------------------------------------------

/** Below this many px per module the modules stack as rows. */
const MIN_COL = 120;
/** The width drawn before the column is measured (and in a server render). */
const DEFAULT_W = 800;
/**
 * Wide: the gap between modules (a declared link between neighbours is an arrow in it, at HEAD_Y from
 * the modules' top: the id line's middle); a plan lane's step; a file lane's step (its label under it).
 */
const GAP = 22;
const HEAD_Y = 18;
const PLAN_STEP = 10;
const FILE_STEP = 26;
/**
 * Stacked: a row's height and the gap between rows (styles/base.css reads both from the element; a
 * declared link between neighbours is an arrow in the gap, under the glyph at GLYPH_X; with no such
 * arrow the rows sit closer), a gutter lane's step.
 */
const ROW = 46;
const ROW_GAP = 16;
const ROW_GAP_BARE = 8;
const GLYPH_X = 19;
const GUTTER_STEP = 9;
/** The stacked map's widest (on a desktop column its gutters and labels stay near the titles). */
const ROWS_MAX = 560;
/** A line's corner radius, px. */
const R = 6;
/** A wide file label's clearance from the lines on either side of it, px. */
const LABEL_GAP = 6;

/** A link placed on its lane, between modules `lo` < `hi` by position. */
interface Placed {
	link: MapLink;
	lo: number;
	hi: number;
	lane: number;
	/** The link's ends' offsets from their modules' centres (see ports). */
	dFrom: number;
	dTo: number;
}

/**
 * Lanes for links (shortest first, each in the lowest lane where it overlaps no other: two links that
 * only share a module may share a lane), then ports: where each meets its module. A module's links
 * leave and arrive on the side they head to, spread from the centre out, the higher lane nearest the
 * centre, so lines nested over one module never cross.
 */
function place(links: MapLink[], index: Map<ModuleId, number>, step: number, first: number, half: number): Placed[] {
	const placed: Placed[] = links.flatMap((link) => {
		const a = index.get(link.from);
		const b = index.get(link.to);
		if (a === undefined || b === undefined || a === b) return [];
		return [{ link, lo: Math.min(a, b), hi: Math.max(a, b), lane: 0, dFrom: 0, dTo: 0 }];
	});
	const byLen = [...placed].sort((p, q) => p.hi - p.lo - (q.hi - q.lo) || p.lo - q.lo);
	const lanes: Placed[][] = [];
	for (const p of byLen) {
		let lane = 0;
		while (lanes[lane]?.some((q) => Math.max(p.lo, q.lo) < Math.min(p.hi, q.hi))) lane++;
		p.lane = lane;
		const list = lanes[lane] ?? [];
		list.push(p);
		lanes[lane] = list;
	}
	/* each module's two sides: the links heading toward lower positions, and toward higher ones */
	const sides = new Map<string, { p: Placed; end: "from" | "to" }[]>();
	for (const p of placed) {
		const a = index.get(p.link.from) as number;
		const b = index.get(p.link.to) as number;
		const add = (at: number, side: string, end: "from" | "to") => {
			const k = `${at}${side}`;
			const list = sides.get(k) ?? [];
			list.push({ p, end });
			sides.set(k, list);
		};
		add(a, a < b ? "+" : "-", "from");
		add(b, b < a ? "+" : "-", "to");
	}
	for (const list of sides.values()) {
		list.sort((x, y) => y.p.lane - x.p.lane);
		list.forEach(({ p, end }, k) => {
			const d = Math.min(first + step * k, half);
			if (end === "from") p.dFrom = d;
			else p.dTo = d;
		});
	}
	return placed;
}

/** A top-level goal over the map, wide: the run of neighbouring modules under it (`first`, `count` along the modules). */
interface GroupSpan {
	id: string;
	title: string;
	first: number;
	count: number;
}

/** The goals over the modules: each run of neighbouring nodes under the same goal (nodes come goal by goal). */
function groupSpans(nodes: readonly MapNode[]): GroupSpan[] {
	const spans: GroupSpan[] = [];
	nodes.forEach((n, i) => {
		const last = spans.at(-1);
		if (!n.group) return;
		if (last && last.id === n.group.id && last.first + last.count === i) last.count++;
		else spans.push({ ...n.group, first: i, count: 1 });
	});
	return spans;
}

/** The number of lanes the placed links use. */
const laneCount = (placed: Placed[]) => placed.reduce((n, p) => Math.max(n, p.lane + 1), 0);

/**
 * Where a wide file link's label goes under its lane: the widest stretch between its ends that no line
 * of a deeper lane drops through (one that interleaves with it starts or ends in between; nested ones
 * meet their modules outside it), as [from, to] along the modules.
 */
function labelSlot(p: Placed, placed: Placed[], ends: (q: Placed) => readonly [number, number]): [number, number] {
	const [a, b] = ends(p);
	const lo = Math.min(a, b);
	const hi = Math.max(a, b);
	const cuts = placed
		.filter((q) => q.lane > p.lane)
		.flatMap((q) => ends(q))
		.filter((u) => u > lo && u < hi)
		.sort((u, v) => u - v);
	const stops = [lo, ...cuts, hi];
	let slot: [number, number] = [lo, hi];
	for (let i = 1; i < stops.length; i++) {
		const s0 = stops[i - 1] as number;
		const s1 = stops[i] as number;
		if (i === 1 || s1 - s0 > slot[1] - slot[0]) slot = [s0, s1];
	}
	return slot;
}

/** A point, with the axes swapped when the map is stacked (`u` runs along the modules, `w` across). */
const point = (u: number, w: number, vertical: boolean) => (vertical ? `${w} ${u}` : `${u} ${w}`);

/**
 * A line from (u1, base) to (u2, base) along the lane at `v` (`dir` -1: the lane is before `base`, +1:
 * after it), with rounded corners.
 */
function bracket(u1: number, u2: number, base: number, v: number, dir: -1 | 1, vertical: boolean): string {
	const s = Math.sign(u2 - u1) || 1;
	const r = Math.min(R, Math.abs(u2 - u1) / 2, Math.abs(v - base));
	const pt = (u: number, w: number) => point(u, w, vertical);
	return [
		`M${pt(u1, base)}`,
		`L${pt(u1, v - dir * r)}`,
		`Q${pt(u1, v)} ${pt(u1 + s * r, v)}`,
		`L${pt(u2 - s * r, v)}`,
		`Q${pt(u2, v)} ${pt(u2, v - dir * r)}`,
		`L${pt(u2, base)}`,
	].join(" ");
}

/** An arrowhead with its tip at (u, w), pointing along u (`alongU`) or along w, the way `dir` says. */
function head(u: number, w: number, dir: -1 | 1, alongU: boolean, vertical: boolean): string {
	const pt = (a: number, b: number) =>
		alongU ? point(u + a * dir, w + b, vertical) : point(u + b, w + a * dir, vertical);
	return `M${pt(-5.5, -4)} L${pt(0, 0)} L${pt(-5.5, 4)}`;
}

/** A file's name without its folders (the full path is in the tooltip and the description). */
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** A link's label: its first file, and how many more (`cart.py +1`). */
const fileLabel = (files: string[]) =>
	files.length ? `${base(files[0] as string)}${files.length > 1 ? ` +${files.length - 1}` : ""}` : "";

// ---- the component -------------------------------------------------------------------------------

/** Props of SummaryMap. */
export interface SummaryMapProps {
	summary: SummaryView;
	/** Let stacked rows span a dedicated map viewer. */
	fullWidthRows?: boolean;
	/** Opens a module's card (ui.selectMod). */
	onOpen: (id: ModuleId) => void;
	/** Opens a parent goal's detail card. */
	onOpenGoal?: (id: string) => void;
}

/** `<section class="sum-sec smap-sec">`: the module map, between the outcome line and the Modules list; none for fewer than two modules. */
export function SummaryMap({ summary, onOpen, onOpenGoal = onOpen, fullWidthRows = false }: SummaryMapProps) {
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(DEFAULT_W);
	const [hot, setHot] = useState<ModuleId | null>(null);
	const shown = summary.modules.length >= 2;
	useLayoutEffect(() => {
		const el = box.current;
		if (!shown || !el) return;
		const read = () => setWidth(el.clientWidth || DEFAULT_W);
		read();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(read);
		observer.observe(el);
		return () => observer.disconnect();
	}, [shown]);
	const model = mapModel(summary);
	const { nodes } = model;
	if (nodes.length < 2) return null;
	const n = nodes.length;
	const index = new Map(nodes.map((m, i) => [m.id, i]));
	const pos = (id: ModuleId) => index.get(id) as number;
	const col = (width - GAP * (n - 1)) / n;
	const wide = col >= MIN_COL;
	const vertical = !wide;
	/* a declared link between neighbours is an arrow in the gap between them; the others take lanes */
	const near = model.plan.filter((l) => Math.abs(pos(l.from) - pos(l.to)) === 1);
	const far = model.plan.filter((l) => !near.includes(l));
	/* (stacked rows sit closer when no arrow runs between them) */
	const rowGap = near.length ? ROW_GAP : ROW_GAP_BARE;
	/* a module's lines brighten while you point at it or focus it; the others step back */
	const state = (l: MapLink) => (hot ? (l.from === hot || l.to === hot ? " on" : " off") : "");
	const key = (l: MapLink) => `${l.kind}:${l.from}:${l.to}`;
	const sign = (l: MapLink): -1 | 1 => (pos(l.to) > pos(l.from) ? 1 : -1);
	/** Where a placed link leaves `from` and arrives at `to`, along the modules (`at`: a module's centre). */
	const ends = (p: Placed, at: (i: number) => number) => {
		const s = sign(p.link);
		return [at(pos(p.link.from)) + s * p.dFrom, at(pos(p.link.to)) - s * p.dTo] as const;
	};
	/** A link along its lane, from the module `from` to `to` at `base` (their edge), its arrow into `to`. */
	const draw = (p: Placed, at: (i: number) => number, baseAt: number, v: number, dir: -1 | 1) => {
		const [u1, u2] = ends(p, at);
		return (
			<g key={key(p.link)} className={`smap-e ${p.link.kind}${state(p.link)}`} data-link={key(p.link)}>
				<path d={bracket(u1, u2, baseAt, v, dir, vertical)} />
				<path className="smap-a" d={head(u2, baseAt, -dir as -1 | 1, false, vertical)} />
			</g>
		);
	};
	/** A declared link between neighbours: from the edge of one to the edge of the next, at `w` across. */
	const step = (l: MapLink, edge: (i: number, side: -1 | 1) => number, w: number) => {
		const s = sign(l);
		const u1 = edge(pos(l.from), s) + s * 3;
		const u2 = edge(pos(l.to), -s as -1 | 1) - s * 3;
		return (
			<g key={key(l)} className={`smap-e declared${state(l)}`} data-link={key(l)}>
				<path d={`M${point(u1, w, vertical)} L${point(u2, w, vertical)}`} />
				<path className="smap-a" d={head(u2, w, s, true, vertical)} />
			</g>
		);
	};
	let figure: ReactNode;
	if (wide) {
		const cx = (i: number) => i * (col + GAP) + col / 2;
		const half = col / 2 - 6;
		const plan = place(far, index, 10, 8, half);
		const files = place(model.files, index, 10, 8, half);
		const lp = laneCount(plan);
		const lf = laneCount(files);
		const topH = lp ? 16 + PLAN_STEP * (lp - 1) : 0;
		const botH = lf ? 34 + FILE_STEP * (lf - 1) : 0;
		/* each top-level goal's name over its modules' columns (fixed geometry: nothing new is measured) */
		const spans = groupSpans(nodes);
		figure = (
			<>
				{spans.length ? (
					<div className="smap-goals">
						{spans.map((g) => (
							<button
								type="button"
								key={`${g.id}:${g.first}`}
								className="smap-g"
								onClick={() => onOpenGoal(g.id)}
								data-tip={`${g.id} ${g.title}`}
								style={{ left: g.first * (col + GAP), width: g.count * col + (g.count - 1) * GAP }}
							>
								<span className="smap-gi">{g.id}</span> {g.title}
							</button>
						))}
					</div>
				) : null}
				{topH ? (
					<svg className="smap-band" width={width} height={topH} aria-hidden="true">
						{plan.map((p) => draw(p, cx, topH, topH - 12 - PLAN_STEP * p.lane, -1))}
					</svg>
				) : null}
				<div className="smap-mid">
					{near.length ? (
						<svg className="smap-band" width={width} height={1} aria-hidden="true">
							{near.map((l) => step(l, (i, side) => cx(i) + (side * col) / 2, HEAD_Y))}
						</svg>
					) : null}
					<Nodes nodes={nodes} model={model} wide onOpen={onOpen} setHot={setHot} />
				</div>
				{botH ? (
					<div className="smap-band" style={{ height: botH }} aria-hidden="true">
						<svg width={width} height={botH} aria-hidden="true">
							{files.map((p) => draw(p, cx, 0, 10 + FILE_STEP * p.lane, 1))}
						</svg>
						{files.map((p) => {
							const label = fileLabel(p.link.files);
							const [s0, s1] = labelSlot(p, files, (q) => ends(q, cx));
							return label ? (
								<span
									key={key(p.link)}
									className={`smap-lb ${p.link.kind}`}
									style={{
										left: s0 + LABEL_GAP,
										width: Math.max(0, s1 - s0 - 2 * LABEL_GAP),
										top: 14 + FILE_STEP * p.lane,
									}}
								>
									<span className="fn mono" data-tip={p.link.files.join(", ")}>
										{label}
									</span>
								</span>
							) : null;
						})}
					</div>
				) : null}
			</>
		);
	} else {
		const cy = (i: number) => i * (ROW + rowGap) + ROW / 2;
		const half = ROW / 2 - 3;
		const plan = place(far, index, 8, 4, half);
		const files = place(model.files, index, 8, 4, half);
		const lp = laneCount(plan);
		const lf = laneCount(files);
		const left = lp ? 13 + GUTTER_STEP * (lp - 1) : 0;
		const right = lf ? 13 + GUTTER_STEP * (lf - 1) : 0;
		const height = n * ROW + (n - 1) * rowGap;
		const w = fullWidthRows ? width : Math.min(width, ROWS_MAX);
		figure = (
			<div
				className="smap-rows"
				style={{ paddingLeft: left, paddingRight: right, maxWidth: fullWidthRows ? undefined : ROWS_MAX }}
			>
				{near.length + far.length + model.files.length ? (
					<svg className="smap-band" width={w} height={height} aria-hidden="true">
						{near.map((l) => step(l, (i, side) => cy(i) + (side * ROW) / 2, left + GLYPH_X))}
						{plan.map((p) => draw(p, cy, left, left - 10 - GUTTER_STEP * p.lane, -1))}
						{files.map((p) => draw(p, cy, w - right, w - right + 10 + GUTTER_STEP * p.lane, 1))}
					</svg>
				) : null}
				<Nodes nodes={nodes} model={model} wide={false} onOpen={onOpen} setHot={setHot} />
			</div>
		);
	}
	const kinds = new Set([...model.plan, ...model.files].map((l) => l.kind));
	return (
		<section className="sum-sec smap-sec" aria-labelledby="sumMapH">
			<h3 className="lab" id="sumMapH">
				Module map
			</h3>
			<div
				ref={box}
				className={`smap ${wide ? "wide" : "rows"}`}
				style={
					{
						"--smap-n": n,
						"--smap-gap": `${GAP}px`,
						"--smap-row": `${ROW}px`,
						"--smap-row-gap": `${rowGap}px`,
					} as CSSProperties
				}
			>
				{figure}
			</div>
			{kinds.size ? (
				<ul className="smap-key" aria-hidden="true">
					{(["declared", "ordered", "undeclared"] as const).flatMap((k) =>
						kinds.has(k) ? [<Key key={k} kind={k} />] : [],
					)}
				</ul>
			) : (
				<p className="smap-none">
					The plan declared no dependencies, and no module touched a file another one had changed
				</p>
			)}
		</section>
	);
}

const KEY_TEXT: Record<MapLinkKind, string> = {
	declared: "declared in the plan",
	ordered: "touched the same file",
	undeclared: "touched the same file, not in the plan",
};

function Key({ kind }: { kind: MapLinkKind }) {
	return (
		<li>
			<svg width="26" height="10" className={`smap-e ${kind}`} aria-hidden="true">
				<path d="M2 5 L24 5" />
			</svg>
			{KEY_TEXT[kind]}
		</li>
	);
}

interface NodesProps {
	nodes: MapNode[];
	model: MapModel;
	wide: boolean;
	onOpen: (id: ModuleId) => void;
	setHot: (id: ModuleId | null) => void;
}

/** The modules as buttons: glyph, id and title, then the files each changed (and, stacked, the file links it receives). */
function Nodes({ nodes, model, wide, onOpen, setHot }: NodesProps) {
	return (
		<ol className="smap-l">
			{nodes.map((m) => {
				const k = `smap-${m.id}`;
				/* wide, a file a line (three at most); stacked, the names on one line */
				const shown: [string, string][] = wide
					? m.files.slice(0, 3).map((f) => [f, base(f)])
					: m.files.length
						? [["all", m.files.map(base).join(", ")]]
						: [];
				const more = wide ? m.files.length - shown.length : 0;
				const changed = m.files.length ? `Changed ${joinAnd(m.files)}` : "Changed no files";
				/* stacked, a file link's label sits in the row it points into, beside its arrow (the file may be
				   one this module only read, so its own list need not name it) */
				const into = wide ? [] : model.files.filter((l) => l.to === m.id && l.files.length);
				return (
					<li key={m.id} className={m.dropped ? "dropped" : undefined}>
						{/* (the tip goes above: under the module run its links' labels, wide, and the next row, stacked) */}
						<button
							type="button"
							className="smap-n"
							data-k={`map-${m.id}`}
							aria-label={m.label}
							aria-describedby={`${k}-d`}
							data-tip={changed}
							data-tip-above=""
							onClick={() => onOpen(m.id)}
							onPointerEnter={() => setHot(m.id)}
							onPointerLeave={() => setHot(null)}
							onFocus={() => setHot(m.id)}
							onBlur={() => setHot(null)}
						>
							<span className="smap-h">
								<Glyph status={m.status} size={16} />
								{/* stacked, the goal it is under (wide, the goal's name runs over its columns) */}
								{!wide && m.group ? <span className="tag">{m.group.id}</span> : null}
								<span className="cid">{m.id}</span>
								<span className="smap-t">{m.title}</span>
								{m.dropped ? <span className="smap-dr">dropped</span> : null}
							</span>
							<span className="smap-fs">
								{shown.map(([key, text]) => (
									<span key={key} className="smap-f fn mono">
										{text}
									</span>
								))}
								{more > 0 ? <span className="smap-more">+{more} more</span> : null}
								{!m.files.length ? <span className="smap-more">no files changed</span> : null}
								{into.length ? (
									<span className="smap-in">
										{into.map((l) => (
											<span key={`${l.from}:${l.to}`} className={`smap-lb ${l.kind}`}>
												<span className="fn mono" data-tip={l.files.join(", ")}>
													{fileLabel(l.files)}
												</span>
											</span>
										))}
									</span>
								) : null}
							</span>
						</button>
						<span className="sr-only" id={`${k}-d`}>
							{changed}
						</span>
					</li>
				);
			})}
		</ol>
	);
}
