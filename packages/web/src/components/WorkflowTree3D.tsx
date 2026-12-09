/**
 * The optional 3D view of the whole plan tree. WorkflowSplitView mounts it while its pane is open, and
 * only then are three.js and 3d-force-graph fetched, so Home and the closed pane never load them.
 *
 * What it draws, and why:
 * - a top-down tidy tree: every leaf has its own column and each parent sits over its children, so no
 *   two goals overlap from the default camera and the pointer picks the node it aims at; each level
 *   sits a step nearer the camera than its parent, so rows stay level from the front and turning the
 *   view shows the third dimension;
 * - each node is the panel's status glyph (the shapes of <Glyph>, in the skin's status tokens, unlit, so
 *   status is shape plus colour) with its short id beside it (under it when the neighbours are too close
 *   for an id between them), as a camera-facing sprite of a constant size on screen; the selected node
 *   keeps its status and gains a focus ring;
 * - parent to subgoal links are solid lines of a constant width on screen; the optional prerequisite to
 *   dependent links are dashed curves with an arrow, in another token;
 * - the hovered or selected node's goal is in a themed tooltip and in a caption under the canvas (for
 *   touch and keyboard users), and a key lists the statuses on screen.
 * Nothing animates under reduced motion or with the Motion switch off (positions are final before the
 * first paint, the camera jumps), and the render loop only runs while something moves, the scene is
 * catching up with a change or you interact: it sleeps when idle, off screen and in a hidden tab.
 */
import type { PlanGoalNode } from "@vcm/protocol";
import type { ConfigOptions, ForceGraph3DInstance, LinkObject, NodeObject } from "3d-force-graph";
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import type * as Three from "three";
import { goalRow } from "../model/goal-navigation.ts";
import { type OverviewRow, STATUS_PHRASE, type StationStatus } from "../model/panel.ts";
import { useSkinEpoch } from "../skins/index.ts";
import type { PanelProps } from "../state/ui.ts";
import { announce } from "../ui/announce.tsx";
import { Icon } from "../ui/icons.tsx";
import { reducedMotion, useMotionOff } from "../ui/motion.ts";
import { Glyph } from "../ui/primitives.tsx";

export interface WorkflowNode3D extends NodeObject {
	id: string;
	/** The short id drawn beside the node: a module's id for a module's goal, else the goal id. */
	label: string;
	goal: string;
	description: string;
	/** What ui.s.sel holds when this node is selected (the module id for a module's goal). */
	selectionId: string;
	depth: number;
	status: StationStatus;
	parent?: string;
	/** Where the tidy tree puts the node. */
	tx: number;
	ty: number;
	tz: number;
	/** Where a layout change starts from (renderer-owned). */
	sx?: number;
	sy?: number;
	sz?: number;
}
export interface WorkflowLink3D extends LinkObject<WorkflowNode3D> {
	id: string;
	kind: "tree" | "dependency";
	/** The library has placed the link's object at least once (renderer-owned). */
	placed?: boolean;
}
export interface WorkflowGraph3D {
	nodes: WorkflowNode3D[];
	links: WorkflowLink3D[];
}
type Graph = ForceGraph3DInstance<WorkflowNode3D, WorkflowLink3D>;
interface Coords {
	x: number;
	y: number;
	z: number;
}

/** World units between neighbouring leaves, and between depths. */
const SPACING = 64;
const LEVEL = 80;
/** Each level sits this much nearer the camera than the one above it. */
const STEP = 24;
/** Sprite cell (CSS px): the glyph is drawn centred in a square this tall, its id to the right or under it. */
const CELL = 38;
const GLYPH = 20;
const GLYPH_SELECTED = 26;
/** Half the width of a selected glyph with its focus ring (CSS px). */
const RING = GLYPH_SELECTED / 2 + 3.6 + 1.25;
/** Height of an id's plate (CSS px). */
const PLATE = 18;
/** Width of a subgoal link on screen (CSS px). */
const LINK_PX = 1.5;
/** Bend of a dependency link, as 3d-force-graph's linkCurvature. */
const DEP_CURVE = 0.3;
/** Length of a layout change and of a camera move when motion is on (ms). */
const MOVE_MS = 450;
/** A wide, short canvas brings the levels closer, down to this share of LEVEL. */
const MIN_SQUEEZE = 0.4;
/** The longest the render loop waits for the library to draw a change before it sleeps anyway (ms). */
const CATCH_UP_MS = 4000;

/** The token each status shape is drawn in, as in <Glyph>. */
export const STATUS_TOKEN: Record<StationStatus, string> = {
	pre: "--pend",
	pending: "--pend",
	working: "--act",
	verified: "--ok",
	unverified: "--warn",
	failed: "--bad",
	stopped: "--bad",
	replaced: "--pend",
};
/** Order of the statuses in the key and in the canvas description. */
export const STATUS_ORDER: StationStatus[] = [
	"working",
	"verified",
	"unverified",
	"failed",
	"stopped",
	"pending",
	"replaced",
	"pre",
];

/**
 * The plan tree as fresh renderer-owned objects (three-forcegraph mutates nodes and link ends), laid
 * out as a tidy top-down tree: leaves take one column each in depth-first order, a parent sits midway
 * over its first and last child, depth goes down and a step towards the camera, and the tree is centred
 * on x = 0. Every node starts settled at its place (x = fx = tx ...).
 */
export function buildWorkflowGraph3D(
	root: PlanGoalNode,
	rows: OverviewRow[],
	edges: readonly (readonly [string, string])[],
	dependencies = false,
	ended = false,
): WorkflowGraph3D {
	const nodes: WorkflowNode3D[] = [];
	const links: WorkflowLink3D[] = [];
	const modules = new Map<string, string>();
	const byId = new Map(rows.map((row) => [row.id, row]));
	let column = 0;
	function visit(goal: PlanGoalNode, depth: number, parent?: string): number {
		const node: WorkflowNode3D = {
			id: goal.id,
			label: goal.moduleId ?? goal.id,
			goal: goal.goal,
			description: goal.description,
			selectionId: goal.moduleId ?? goal.id,
			depth,
			status: goalRow(goal, byId, ended).status,
			...(parent ? { parent } : {}),
			tx: 0,
			ty: 0 - depth * LEVEL, // (0, not -0, at the root)
			tz: depth * STEP,
		};
		nodes.push(node);
		if (goal.moduleId) modules.set(goal.moduleId, goal.id);
		if (parent) links.push({ id: `tree:${parent}:${goal.id}`, source: parent, target: goal.id, kind: "tree" });
		const xs = goal.children.map((child) => visit(child, depth + 1, goal.id));
		node.tx = xs.length ? (xs[0]! + xs.at(-1)!) / 2 : column++ * SPACING;
		return node.tx;
	}
	visit(root, 0);
	const middle = (column - 1) * (SPACING / 2);
	for (const node of nodes) {
		node.tx -= middle;
		Object.assign(node, { x: node.tx, y: node.ty, z: node.tz, fx: node.tx, fy: node.ty, fz: node.tz });
	}
	const seen = new Set<string>();
	if (dependencies)
		for (const [from, to] of edges) {
			const source = modules.get(from);
			const target = modules.get(to);
			const id = `dependency:${source}:${target}`;
			if (!source || !target || source === target || seen.has(id)) continue;
			seen.add(id);
			links.push({ id, source, target, kind: "dependency" });
		}
	return { nodes, links };
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** Text for the tooltip's HTML (the library sanitises HTML strings, but goals are model-written text, not markup). */
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

/** One line of at most `max` characters, ending in an ellipsis when cut. */
export function clampText(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

const capital = (text: string) => `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`;
/** A status in the pane's words (the key's, the caption's and the tooltip's): "Done, tests pass". */
export const statusWords = (status: StationStatus) => capital(STATUS_PHRASE[status]);

/** A node's title: the goal, or for the root (a flat run's whole request) its first line only. */
export function nodeTitle(node: Pick<WorkflowNode3D, "goal" | "depth">): string {
	const goal = node.depth === 0 ? (node.goal.split(/\r?\n/).find((line) => line.trim()) ?? "") : node.goal;
	return clampText(goal, 120);
}

/** The node's tooltip as escaped HTML (id, title, status, description cut to about 160 characters). */
export function tooltipHtml(node: WorkflowNode3D): string {
	const description = clampText(node.description, 160);
	return (
		`<div class="w3d-tip"><div class="w3d-tip-t"><b>${escapeHtml(node.label)}</b> ${escapeHtml(nodeTitle(node))}</div>` +
		`<div class="w3d-tip-s">${escapeHtml(statusWords(node.status))}</div>` +
		(description ? `<div class="w3d-tip-d">${escapeHtml(description)}</div>` : "") +
		"</div>"
	);
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** What the canvas shows, for its role="img" label: counts, statuses and the selected node. */
export function describeTree(graph: WorkflowGraph3D, selected?: WorkflowNode3D): string {
	const { nodes, links } = graph;
	if (!nodes.length) return "3D workflow tree, empty.";
	const levels = Math.max(...nodes.map((node) => node.depth)) + 1;
	const counts = STATUS_ORDER.flatMap((status) => {
		const count = nodes.filter((node) => node.status === status).length;
		return count ? [`${count} ${STATUS_PHRASE[status]}`] : [];
	});
	const deps = links.filter((link) => link.kind === "dependency").length;
	return `${[
		`3D workflow tree of ${plural(nodes.length, "goal")} on ${plural(levels, "level")}`,
		counts.join("; "),
		deps ? `${plural(deps, "dependency link")} shown` : "",
		selected
			? `Selected: ${selected.label}, ${nodeTitle(selected)}, ${STATUS_PHRASE[selected.status]}`
			: "No goal selected",
	]
		.filter(Boolean)
		.join(". ")}.`;
}

/**
 * Where the camera goes so every point fits the canvas, looking straight down -z (the front view, where
 * the tidy tree has no overlaps): `pad` keeps room in CSS px for the glyphs and the labels to their right.
 */
export function fitCamera(
	points: Coords[],
	width: number,
	height: number,
	fov: number,
	pad = { top: 26, right: 26, bottom: 26, left: 26 },
): { position: Coords; lookAt: Coords; distance: number } {
	const xs = points.map((p) => p.x);
	const ys = points.map((p) => p.y);
	const zs = points.map((p) => p.z);
	const center = {
		x: (Math.min(...xs) + Math.max(...xs)) / 2,
		y: (Math.min(...ys) + Math.max(...ys)) / 2,
		z: (Math.min(...zs) + Math.max(...zs)) / 2,
	};
	// screen offset (px) of a point dx world units from the centre at camera distance d: dx * focal / d
	const focal = height / 2 / Math.tan((fov * Math.PI) / 360);
	const room = (half: number, a: number, b: number) => Math.max(12, half - Math.max(a, b));
	const across = room(width / 2, pad.left, pad.right);
	const down = room(height / 2, pad.top, pad.bottom);
	let z = Math.max(...zs) + 1;
	for (const p of points) {
		z = Math.max(z, p.z + (Math.abs(p.x - center.x) * focal) / across, p.z + (Math.abs(p.y - center.y) * focal) / down);
	}
	if (points.length < 2 || z - center.z < 50) z = center.z + 300;
	return { position: { x: center.x, y: center.y, z }, lookAt: center, distance: z - center.z };
}

/** WCAG contrast of two #rrggbb colours. */
export function contrast(a: string, b: string): number {
	const lum = (hex: string) => {
		const v = [1, 3, 5].map((i) => {
			const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
			return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!;
	};
	const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
	return (hi + 0.05) / (lo + 0.05);
}

/** The colours and font the canvas draws with, read from the pane (system colours under forced colours). */
export interface Palette {
	key: string;
	font: string;
	/** The canvas's ground (the pane card): glyph backing and the contrast check. */
	ground: string;
	text: string;
	plate: string;
	focus: string;
	selectedText: string;
	selectedPlate: string;
	tree: string;
	dependency: string;
	/** Drawn round a status shape whose colour has under 3:1 against the ground. */
	edge: string;
	status: Record<"ok" | "onOk" | "warn" | "act" | "pendLine" | "pend" | "bad" | "onBad", string>;
}

const FALLBACK: Omit<Palette, "key" | "font"> = {
	ground: "#ffffff",
	text: "#111111",
	plate: "#ffffff",
	focus: "#2563eb",
	selectedText: "#111111",
	selectedPlate: "#ffffff",
	tree: "#5f6e84",
	dependency: "#334155",
	edge: "#111111",
	status: {
		ok: "#059669",
		onOk: "#ffffff",
		warn: "#c2650a",
		act: "#3b82f6",
		pendLine: "#7d8aa0",
		pend: "#74839a",
		bad: "#b91c1c",
		onBad: "#ffffff",
	},
};

let fontEpoch = 0;

function readPalette(element: HTMLElement): Palette {
	const forced = typeof matchMedia === "function" && matchMedia("(forced-colors: active)").matches;
	const styles = getComputedStyle(element);
	const font = styles.fontFamily || "sans-serif";
	const probe = document.createElement("span");
	probe.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;forced-color-adjust:none";
	element.append(probe);
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = 1;
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	// any CSS colour (a token, color-mix(), a system colour) as opaque #rrggbb over `under`
	const hex = (value: string, fallback: string, under = "#ffffff"): string => {
		if (!ctx) return fallback;
		probe.style.color = "";
		probe.style.color = value;
		const computed = getComputedStyle(probe).color;
		if (!computed) return fallback;
		ctx.fillStyle = under;
		ctx.fillRect(0, 0, 1, 1);
		ctx.fillStyle = computed;
		ctx.fillRect(0, 0, 1, 1);
		const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
		return `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
	};
	const token = (name: string, fallback: string, under?: string) =>
		styles.getPropertyValue(name).trim() ? hex(`var(${name})`, fallback, under) : fallback;
	let colours: Omit<Palette, "key" | "font">;
	if (forced) {
		const canvasColour = hex("Canvas", "#000000");
		const text = hex("CanvasText", "#ffffff", canvasColour);
		const gray = hex("GrayText", text, canvasColour);
		colours = {
			ground: canvasColour,
			text,
			plate: canvasColour,
			focus: hex("Highlight", text, canvasColour),
			selectedText: hex("HighlightText", canvasColour, canvasColour),
			selectedPlate: hex("Highlight", text, canvasColour),
			tree: gray,
			dependency: text,
			edge: text,
			status: {
				ok: text,
				onOk: canvasColour,
				warn: text,
				act: text,
				pendLine: gray,
				pend: text,
				bad: text,
				onBad: canvasColour,
			},
		};
	} else {
		const bg = token("--bg", "#ffffff");
		const ground = token("--card", FALLBACK.ground, bg);
		const text = token("--fg", FALLBACK.text, ground);
		const read = (name: string, fallback: string) => token(name, fallback, ground);
		colours = {
			ground,
			text,
			plate: ground,
			focus: read("--focus", FALLBACK.focus),
			selectedText: text,
			selectedPlate: ground,
			tree: read("--muted-fg", FALLBACK.tree),
			dependency: read("--fg-2", FALLBACK.dependency),
			edge: text,
			status: {
				ok: read("--ok", FALLBACK.status.ok),
				onOk: read("--on-ok", FALLBACK.status.onOk),
				warn: read("--warn", FALLBACK.status.warn),
				act: read("--act", FALLBACK.status.act),
				pendLine: read("--pend-line", FALLBACK.status.pendLine),
				pend: read("--pend", FALLBACK.status.pend),
				bad: read("--bad", FALLBACK.status.bad),
				onBad: read("--on-bad", FALLBACK.status.onBad),
			},
		};
	}
	probe.remove();
	return { ...colours, font, key: `${forced}|${font}|${fontEpoch}|${JSON.stringify(colours)}` };
}

/** The colour a status shape is drawn in (the one checked against the ground). */
function statusColour(status: StationStatus, palette: Palette): string {
	const s = palette.status;
	return (
		{ "--ok": s.ok, "--warn": s.warn, "--act": s.act, "--pend": s.pend, "--bad": s.bad }[STATUS_TOKEN[status]] ?? s.pend
	);
}

/** The ring radius of each hollow shape (the filled ones cover a link by themselves). */
const HOLLOW: Partial<Record<StationStatus, number>> = { pending: 7.4, working: 7.4, unverified: 7.6, replaced: 7.4 };

/** <Glyph>'s shapes on a 2D canvas, in its 20-unit box (keep in step with ui/primitives.tsx). */
function drawGlyph(ctx: CanvasRenderingContext2D, status: StationStatus, palette: Palette) {
	const c = palette.status;
	const circle = (r: number) => {
		ctx.beginPath();
		ctx.arc(10, 10, r, 0, Math.PI * 2);
	};
	const stroke = (colour: string, width: number, path?: Path2D) => {
		ctx.strokeStyle = colour;
		ctx.lineWidth = width;
		if (path) ctx.stroke(path);
		else ctx.stroke();
	};
	const fill = (colour: string, path?: Path2D) => {
		ctx.fillStyle = colour;
		if (path) ctx.fill(path);
		else ctx.fill();
	};
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	// a hollow shape is filled to its ring's middle with the ground colour, so a link never runs through
	// it; no wider, as a textured or glass card is not quite that colour and a wider disc would show
	const hollow = HOLLOW[status];
	if (hollow) {
		circle(hollow);
		fill(palette.ground);
	}
	if (contrast(statusColour(status, palette), palette.ground) < 3) {
		if (status === "stopped") {
			ctx.beginPath();
			ctx.roundRect(2.6, 2.6, 14.8, 14.8, 3.2);
		} else circle(status === "pre" ? 6 : 9.4);
		stroke(palette.edge, 1.3);
	}
	switch (status) {
		case "verified":
			circle(8.5);
			fill(c.ok);
			stroke(c.onOk, 1.9, new Path2D("M6 10.4l2.7 2.7 5.3-5.6"));
			break;
		case "unverified":
			circle(7.6);
			stroke(c.warn, 1.8);
			fill(c.warn, new Path2D("M10 2.4A7.6 7.6 0 0 0 10 17.6Z"));
			break;
		case "working":
			circle(7.4);
			stroke(c.pendLine, 2);
			stroke(c.act, 2.4, new Path2D("M10 2.6A7.4 7.4 0 0 1 17.4 10"));
			circle(2.6);
			fill(c.act);
			break;
		case "pending":
			circle(7.4);
			stroke(c.pend, 1.8);
			break;
		case "failed":
			circle(8.5);
			fill(c.bad);
			stroke(c.onBad, 1.9, new Path2D("M7 7l6 6M13 7l-6 6"));
			break;
		case "stopped":
			ctx.beginPath();
			ctx.roundRect(3.6, 3.6, 12.8, 12.8, 2.4);
			fill(c.bad);
			break;
		case "replaced":
			ctx.setLineDash([3, 2.2]);
			circle(7.4);
			stroke(c.pend, 1.8);
			ctx.setLineDash([]);
			stroke(c.bad, 1.9, new Path2D("M4.6 15.4L15.4 4.6"));
			break;
		default:
			circle(5);
			fill(c.pend);
	}
}

/** A node sprite's layout in CSS px: its size, the glyph's centre and the id's plate. */
export interface SpriteBox {
	width: number;
	height: number;
	cx: number;
	cy: number;
	plateX: number;
	plateY: number;
	plateWidth: number;
}
/**
 * Where a node's glyph and id go in its sprite, for an id `text` px wide: the id to the right of the glyph,
 * or centred under it (`below`, when the neighbours in a row are too close for an id between them).
 */
export function spriteBox(text: number, selected: boolean, below: boolean): SpriteBox {
	const plateWidth = text + 10;
	if (below) {
		const width = Math.ceil(Math.max(CELL, plateWidth + 4));
		return {
			width,
			height: CELL + PLATE,
			cx: width / 2,
			cy: CELL / 2,
			plateX: (width - plateWidth) / 2,
			plateY: CELL - 2,
			plateWidth,
		};
	}
	const plateX = CELL / 2 + (selected ? GLYPH_SELECTED / 2 + 6.5 : GLYPH / 2 + 2);
	return {
		width: Math.ceil(plateX + plateWidth + 2),
		height: CELL,
		cx: CELL / 2,
		cy: CELL / 2,
		plateX,
		plateY: (CELL - PLATE) / 2,
		plateWidth,
	};
}
let measurer: CanvasRenderingContext2D | null | undefined;
/** Width of an id label in the label font (an estimate where there is no 2D canvas). */
function labelWidth(label: string, font: string): number {
	measurer ??= typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
	if (!measurer) return label.length * 8;
	measurer.font = `600 12px ${font}`;
	return Math.ceil(measurer.measureText(label).width);
}

/** A node's sprite picture: the glyph, and its id to the right or under it (see spriteBox). */
function drawNode(
	label: string,
	status: StationStatus,
	selected: boolean,
	below: boolean,
	palette: Palette,
): { canvas: HTMLCanvasElement; box: SpriteBox } | null {
	const canvas = document.createElement("canvas");
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	const scale = Math.min(3, Math.max(2, globalThis.devicePixelRatio || 1));
	const size = selected ? GLYPH_SELECTED : GLYPH;
	const box = spriteBox(labelWidth(label, palette.font), selected, below);
	canvas.width = Math.ceil(box.width * scale);
	canvas.height = Math.ceil(box.height * scale);
	ctx.scale(scale, scale);
	// the selected id sits on an opaque plate with a focus border; the others have a halo of the ground
	// colour, so a link behind never cuts through the text (a plate would show as a chip on a textured
	// or glass card, which is not quite the ground colour)
	if (selected) {
		ctx.beginPath();
		ctx.roundRect(box.plateX, box.plateY, box.plateWidth, PLATE, 4);
		ctx.fillStyle = palette.selectedPlate;
		ctx.fill();
		ctx.strokeStyle = palette.focus;
		ctx.lineWidth = 1.5;
		ctx.stroke();
	}
	ctx.font = `600 12px ${palette.font}`;
	ctx.textBaseline = "middle";
	ctx.textAlign = "center";
	const textX = box.plateX + box.plateWidth / 2;
	const textY = box.plateY + PLATE / 2 + 0.5;
	if (!selected) {
		ctx.lineJoin = "round";
		ctx.lineWidth = 3.5;
		ctx.strokeStyle = palette.plate;
		ctx.globalAlpha = 0.9;
		ctx.strokeText(label, textX, textY);
		ctx.globalAlpha = 1;
	}
	ctx.fillStyle = selected ? palette.selectedText : palette.text;
	ctx.fillText(label, textX, textY);
	if (selected) {
		ctx.beginPath();
		ctx.arc(box.cx, box.cy, size / 2 + 3.6, 0, Math.PI * 2);
		ctx.strokeStyle = palette.focus;
		ctx.lineWidth = 2.5;
		ctx.stroke();
	}
	ctx.save();
	ctx.translate(box.cx - size / 2, box.cy - size / 2);
	ctx.scale(size / 20, size / 20);
	drawGlyph(ctx, status, palette);
	ctx.restore();
	return { canvas, box };
}

/**
 * Whether every id fits to the right of its node, seen from a camera at `cameraZ` looking down -z, before
 * the next node in its row (rows are the tidy tree's levels, so only neighbours in a row can meet). Sized
 * as if each node were selected, so selecting one never makes the ids collide.
 */
export function idsFitBeside(
	nodes: Iterable<Pick<WorkflowNode3D, "depth" | "tx" | "tz" | "label">>,
	cameraZ: number,
	focal: number,
	width: (label: string) => number,
): boolean {
	const rows = new Map<number, Pick<WorkflowNode3D, "depth" | "tx" | "tz" | "label">[]>();
	for (const node of nodes) {
		const row = rows.get(node.depth);
		if (row) row.push(node);
		else rows.set(node.depth, [node]);
	}
	for (const row of rows.values()) {
		row.sort((a, b) => a.tx - b.tx);
		for (let i = 1; i < row.length; i++) {
			const a = row[i - 1]!;
			const b = row[i]!;
			const gap = ((b.tx - a.tx) * focal) / Math.max(1, cameraZ - a.tz);
			const box = spriteBox(width(a.label), true, false);
			if (gap < box.width - box.cx + RING + 4) return false;
		}
	}
	return true;
}

/** The point halfway along a dependency link's curve (as three-forcegraph bends it), for fitting. */
function curveMiddle(a: Coords, b: Coords): Coords {
	const v = { x: b.x - a.x, y: b.y - a.y };
	return {
		x: (a.x + b.x) / 2 + 0.5 * DEP_CURVE * v.y,
		y: (a.y + b.y) / 2 - 0.5 * DEP_CURVE * v.x,
		z: (a.z + b.z) / 2,
	};
}

interface Lib {
	ForceGraph3D: new (element: HTMLElement, options?: ConfigOptions) => Graph;
	THREE: typeof Three;
}
interface OrbitLike {
	enabled: boolean;
	minDistance: number;
	maxDistance: number;
	touches: { ONE: number; TWO: number };
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
}
interface NodeSprite {
	sprite: Three.Sprite;
	key: string;
	width: number;
	height: number;
}
/** What three-forcegraph binds to a node or a link datum: its scene object. */
interface Bound {
	__threeObj?: Three.Object3D;
	__lineObj?: Three.Object3D;
}
interface TreeEvents {
	select(id: string): void;
	hover(id: string | null): void;
	lost(): void;
}
/** A mounted renderer (what the component keeps while the pane is open). */
export interface Tree {
	graph: Graph;
	update(graph: WorkflowGraph3D, options: { frozen: boolean; motion: boolean }): void;
	restyle(selected: string | null): void;
	fit(duration: number): void;
	dispose(lost?: boolean): void;
}

/**
 * Builds the renderer in `element`. Throws when the browser cannot create a WebGL context. The caller
 * passes graph data with update() and the selection with restyle(), and must call dispose().
 */
function mountTree(lib: Lib, element: HTMLElement, on: TreeEvents): Tree {
	const { THREE } = lib;
	const size = { width: Math.max(1, element.clientWidth), height: Math.max(1, element.clientHeight || 360) };
	const instance = new lib.ForceGraph3D(element, {
		controlType: "orbit",
		rendererConfig: { antialias: true, alpha: true },
	});
	const renderer = instance.renderer();
	const camera = instance.camera() as Three.PerspectiveCamera;
	const controls = instance.controls() as OrbitLike;
	const nodes = new Map<string, WorkflowNode3D>();
	const sprites = new Map<string, NodeSprite>();
	let links: WorkflowLink3D[] = [];
	let palette = readPalette(element);
	let selected: string | null = null;
	let topology = "";
	let tween: { start: number; duration: number } | null = null;
	// the last graph and options, to lay the tree out again when the canvas changes shape
	let last: { next: WorkflowGraph3D; frozen: boolean; motion: boolean } | null = null;
	let squeeze = 1;
	// ids go under the nodes when the last fit left too little room between neighbours for them
	let below = false;
	// the camera still shows the last fit (no drag, zoom or pan since): resizes and new goals refit it
	let fitted = false;
	let engaged = false;
	let disposed = false;

	// --- the render loop: runs while something moves, the scene catches up or the pointer is busy, then sleeps
	const now = () => performance.now();
	let running = true;
	let awakeUntil = 0;
	let timer = 0;
	let onScreen = true;
	let pressed = false;
	// a change (new data, textures, the camera) is drawn only once the library has caught up: its update
	// is debounced and it places new objects on its next tick, which a busy page can push past any fixed
	// wait, so the loop stays awake until the scene matches the layout and a frame has been drawn since
	let catchUpBy = 0;
	let drawn = 0;
	const frame = () => renderer.info?.render.frame ?? Number.POSITIVE_INFINITY;
	const changed = () => {
		catchUpBy = now() + CATCH_UP_MS;
		drawn = frame() + 1;
	};
	const caughtUp = () => {
		if (frame() < drawn) return false;
		for (const node of nodes.values()) {
			const at = (node as Bound).__threeObj?.position;
			if (!at || Math.abs(at.x - node.tx) + Math.abs(at.y - node.ty) + Math.abs(at.z - node.tz) > 0.01) return false;
		}
		return links.every((link) => link.placed);
	};
	const check = () => {
		timer = 0;
		if (disposed || !running) return;
		const left = awakeUntil - now();
		if (pressed || tween || left > 0 || (now() < catchUpBy && !caughtUp())) {
			timer = window.setTimeout(check, Math.max(32, Math.min(left, 200)));
			return;
		}
		instance.pauseAnimation();
		running = false;
	};
	const wake = (ms = 300) => {
		if (disposed) return;
		awakeUntil = Math.max(awakeUntil, now() + ms);
		if (!onScreen || document.hidden) return;
		if (!running) {
			running = true;
			instance.resumeAnimation();
		}
		if (!timer) timer = window.setTimeout(check, Math.max(32, awakeUntil - now()));
	};
	const sleep = () => {
		if (!running) return;
		instance.pauseAnimation();
		running = false;
	};

	// --- sprites: constant size on screen (sizeAttenuation off scales them by the camera distance)
	const perPx = () => (2 * Math.tan((camera.fov * Math.PI) / 360)) / size.height;
	const scaleSprite = (entry: NodeSprite) => {
		entry.sprite.scale.set(entry.width * perPx(), entry.height * perPx(), 1);
	};
	const paint = (node: WorkflowNode3D) => {
		const entry = sprites.get(node.id);
		if (!entry) return;
		const isSelected = node.selectionId === selected;
		const key = `${palette.key}|${node.label}|${node.status}|${isSelected}|${below}`;
		if (entry.key === key) return;
		entry.key = key;
		const art = drawNode(node.label, node.status, isSelected, below, palette);
		if (!art) return;
		const texture = new THREE.CanvasTexture(art.canvas);
		texture.colorSpace = THREE.SRGBColorSpace;
		entry.sprite.material.map?.dispose();
		entry.sprite.material.map = texture;
		entry.sprite.material.needsUpdate = true;
		entry.width = art.box.width;
		entry.height = art.box.height;
		entry.sprite.center.set(art.box.cx / art.box.width, 1 - art.box.cy / art.box.height);
		entry.sprite.renderOrder = isSelected ? 30 : 20;
		scaleSprite(entry);
		changed();
	};
	const makeSprite = (node: WorkflowNode3D) => {
		const material = new THREE.SpriteMaterial({
			transparent: true,
			depthTest: false,
			depthWrite: false,
			sizeAttenuation: false,
			toneMapped: false,
		});
		const entry: NodeSprite = { sprite: new THREE.Sprite(material), key: "", width: CELL, height: CELL };
		sprites.set(node.id, entry);
		paint(node);
		return entry.sprite;
	};

	// --- links: tree links solid (unlit), dependencies dashed curves with an arrow
	const treeMaterial = new THREE.MeshBasicMaterial({ color: palette.tree, toneMapped: false });
	const depMaterial = new THREE.LineDashedMaterial({ color: palette.dependency, dashSize: 5, gapSize: 4 });
	const none = undefined as unknown as Three.Object3D;
	const end = (value: WorkflowLink3D["source"]) =>
		typeof value === "object" ? value.label : (nodes.get(String(value))?.label ?? String(value));
	/**
	 * A subgoal link is a tube one world unit across (linkWidth 1), which would thicken as the camera comes
	 * closer while the glyphs keep their size: its cross-section is scaled to LINK_PX on screen instead
	 * (the library only sets its length, scale.z).
	 */
	const thinLinks = () => {
		const position = camera.position;
		if (!position) return;
		const unit = perPx();
		for (const link of links) {
			const tube = link.kind === "tree" ? (link as Bound).__lineObj : undefined;
			if (!tube) continue;
			const across = LINK_PX * unit * Math.max(1, position.distanceTo(tube.position));
			tube.scale.x = across;
			tube.scale.y = across;
		}
	};

	// --- the camera
	/** Room (CSS px) round the tree for the glyphs and the ids (the sprites may not exist yet). */
	const pads = (under: boolean) => {
		const pad = { top: 0, right: 0, bottom: 0, left: 0 };
		for (const node of nodes.values()) {
			const box = spriteBox(labelWidth(node.label, palette.font), node.selectionId === selected, under);
			pad.top = Math.max(pad.top, box.cy);
			pad.bottom = Math.max(pad.bottom, box.height - box.cy);
			pad.left = Math.max(pad.left, box.cx);
			pad.right = Math.max(pad.right, box.width - box.cx);
		}
		return { top: pad.top + 6, right: pad.right + 6, bottom: pad.bottom + 6, left: pad.left + 6 };
	};
	/**
	 * How far to bring the levels together (1 = LEVEL apart): on a wide, short canvas the height would set
	 * the fit and crowd the leaves, so the levels close up until the width sets it.
	 */
	const squeezeFor = (graph: WorkflowGraph3D) => {
		const xs = graph.nodes.map((node) => node.tx);
		const ys = graph.nodes.map((node) => node.ty);
		const wide = Math.max(...xs) - Math.min(...xs);
		const tall = Math.max(...ys) - Math.min(...ys);
		if (!(wide > 0 && tall > 0)) return 1;
		const pad = pads(below);
		const across = (size.width - pad.left - pad.right) / wide;
		const down = (size.height - pad.top - pad.bottom) / tall;
		return Math.min(1, Math.max(MIN_SQUEEZE, down / across));
	};
	const fit = (duration: number) => {
		const points: Coords[] = [...nodes.values()].map((node) => ({ x: node.tx, y: node.ty, z: node.tz }));
		for (const link of links) {
			const a = nodes.get(typeof link.source === "object" ? link.source.id : String(link.source));
			const b = nodes.get(typeof link.target === "object" ? link.target.id : String(link.target));
			if (link.kind === "dependency" && a && b)
				points.push(curveMiddle({ x: a.tx, y: a.ty, z: a.tz }, { x: b.tx, y: b.ty, z: b.tz }));
		}
		if (!points.length) return;
		// ids beside the nodes when they fit between neighbours at this fit, else under them
		const focal = size.height / 2 / Math.tan((camera.fov * Math.PI) / 360);
		const measure = (label: string) => labelWidth(label, palette.font);
		let view = fitCamera(points, size.width, size.height, camera.fov, pads(false));
		const under = !idsFitBeside(nodes.values(), view.position.z, focal, measure);
		if (under) view = fitCamera(points, size.width, size.height, camera.fov, pads(true));
		if (under !== below) {
			below = under;
			for (const node of nodes.values()) paint(node);
		}
		instance.cameraPosition(view.position, view.lookAt, duration);
		controls.minDistance = view.distance * 0.1;
		controls.maxDistance = view.distance * 8;
		fitted = true;
		thinLinks();
		changed();
		wake(duration + 250);
	};

	// --- layout changes: every node is pinned (fx/fy/fz); the engine only carries them to their place
	const place = (node: WorkflowNode3D, t: number) => {
		const sx = node.sx ?? node.tx;
		const sy = node.sy ?? node.ty;
		const sz = node.sz ?? node.tz;
		node.x = node.fx = sx + (node.tx - sx) * t;
		node.y = node.fy = sy + (node.ty - sy) * t;
		node.z = node.fz = sz + (node.tz - sz) * t;
	};

	// --- the hover tooltip (WCAG 1.4.13): Escape over the canvas hides it until another node or link is
	// pointed at, and only then does the next Escape reach the panel (or close the pane)
	let over = false;
	const tipShown = () => {
		const tip = element.querySelector<HTMLElement>(".float-tooltip-kap");
		// (computed: after a touch, CSS hides the tooltip the library still shows)
		return !!tip?.textContent && element.dataset.tip !== "off" && getComputedStyle(tip).display !== "none";
	};
	const onKey = (event: KeyboardEvent) => {
		if (event.key !== "Escape" || !over || !tipShown()) return;
		element.dataset.tip = "off";
		event.preventDefault();
		event.stopPropagation();
	};
	const tipBack = () => {
		delete element.dataset.tip;
	};

	instance
		.showNavInfo(false)
		.backgroundColor("rgba(0,0,0,0)")
		.lights([new THREE.AmbientLight(0xffffff, Math.PI)])
		.enableNodeDrag(false)
		.nodeId("id")
		.nodeRelSize(1)
		.nodeVal(1)
		.nodeThreeObject(makeSprite)
		.nodeLabel(tooltipHtml)
		.linkLabel(
			(link) =>
				`<div class="w3d-tip">${escapeHtml(
					link.kind === "tree"
						? `${end(link.source)} has subgoal ${end(link.target)}`
						: `${end(link.target)} needs ${end(link.source)} first`,
				)}</div>`,
		)
		.linkOpacity(1)
		.linkWidth((link) => (link.kind === "tree" ? 1 : 0))
		.linkMaterial((link) => (link.kind === "tree" ? treeMaterial : null))
		.linkThreeObject((link) =>
			link.kind === "dependency" ? new THREE.Line(new THREE.BufferGeometry(), depMaterial) : none,
		)
		.linkPositionUpdate((obj, ends, link) => {
			// called for every link on every tick, just before the library places it (a tree link, after this)
			link.placed = true;
			if (link.kind !== "dependency") return false;
			const line = obj as Three.Line;
			const curve = (link as { __curve?: { getPoints(divisions: number): Coords[] } }).__curve;
			line.geometry.setFromPoints(curve ? curve.getPoints(24) : [ends.start, ends.end]);
			line.computeLineDistances();
			return true;
		})
		.linkCurvature((link) => (link.kind === "dependency" ? DEP_CURVE : 0))
		.linkDirectionalArrowLength((link) => (link.kind === "dependency" ? 7 : 0))
		.linkDirectionalArrowRelPos(0.55)
		.linkDirectionalArrowColor(() => palette.dependency)
		.d3Force("link", null)
		.d3Force("charge", null)
		.d3Force("center", null)
		.cooldownTicks(Number.POSITIVE_INFINITY)
		.cooldownTime(0)
		.onEngineTick(() => {
			const t = tween?.duration ? Math.min(1, (now() - tween.start) / tween.duration) : 1;
			const eased = 1 - (1 - t) ** 3;
			for (const node of nodes.values()) place(node, eased);
			thinLinks();
		})
		// runs before the library applies this tick's positions, so the final ones are what gets drawn
		.onEngineStop(() => {
			for (const node of nodes.values()) place(node, 1);
			tween = null;
			thinLinks();
		})
		.onNodeHover((node) => {
			tipBack();
			on.hover(node?.id ?? null);
			wake();
		})
		.onLinkHover(() => {
			tipBack();
			wake();
		})
		.onNodeClick((node) => on.select(node.id))
		.width(size.width)
		.height(size.height);

	// one finger scrolls the page over the canvas; two fingers rotate and pinch zooms
	controls.touches = { ONE: -1, TWO: THREE.TOUCH.DOLLY_ROTATE };
	renderer.domElement.style.touchAction = "pan-y";

	// --- what wakes the loop, what puts it to sleep
	// a touch shows the goal in the caption; the hover tooltip would stay up and cover the tree
	const pointer = (event: PointerEvent) => {
		element.dataset.pointer = event.pointerType === "touch" ? "touch" : "mouse";
	};
	const onPointerDown = (event: PointerEvent) => {
		pointer(event);
		pressed = true;
		wake(600);
	};
	const onPointerUp = () => {
		pressed = false;
		wake(600);
	};
	const onPointerMove = (event: PointerEvent) => {
		pointer(event);
		over = true;
		wake(400);
	};
	const onWheel = () => wake(400);
	const onPointerLeave = () => {
		over = false;
		tipBack();
		on.hover(null);
		wake(200);
	};
	const onControlsStart = () => {
		engaged = true;
		wake(600);
	};
	const onControlsChange = () => {
		if (engaged) fitted = false;
		thinLinks();
		wake(300);
	};
	const onControlsEnd = () => {
		engaged = false;
		wake(400);
	};
	const onVisibility = () => {
		if (document.hidden) sleep();
		else {
			changed();
			wake(300);
		}
	};
	const onLost = () => on.lost();
	const restyleSoon = () => restyle(selected);
	const onFonts = () => {
		fontEpoch++;
		restyle(selected);
	};
	element.addEventListener("pointerdown", onPointerDown);
	element.addEventListener("pointerup", onPointerUp);
	element.addEventListener("pointercancel", onPointerUp);
	element.addEventListener("pointermove", onPointerMove, { passive: true });
	element.addEventListener("pointerleave", onPointerLeave);
	element.addEventListener("wheel", onWheel, { passive: true });
	document.addEventListener("keydown", onKey, true);
	controls.addEventListener("start", onControlsStart);
	controls.addEventListener("change", onControlsChange);
	controls.addEventListener("end", onControlsEnd);
	document.addEventListener("visibilitychange", onVisibility);
	renderer.domElement.addEventListener("webglcontextlost", onLost);
	document.fonts?.addEventListener?.("loadingdone", onFonts);
	const forcedColours = typeof matchMedia === "function" ? matchMedia("(forced-colors: active)") : null;
	forcedColours?.addEventListener?.("change", restyleSoon);
	// the theme and the skin change as attributes on <html>, after this component's effects have run
	const attributes = typeof MutationObserver === "undefined" ? null : new MutationObserver(restyleSoon);
	attributes?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-skin"] });
	const resize = () => {
		const width = Math.max(1, Math.round(element.clientWidth));
		const height = Math.max(1, Math.round(element.clientHeight));
		if (width === size.width && height === size.height) return;
		size.width = width;
		size.height = height;
		instance.width(width).height(height);
		for (const entry of sprites.values()) scaleSprite(entry);
		if (last && !last.frozen && Math.abs(squeezeFor(last.next) - squeeze) > 0.01)
			update(last.next, { frozen: false, motion: false });
		else if (fitted) fit(0);
		thinLinks();
		changed();
		wake(200);
	};
	const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
	sized?.observe(element);
	const seen =
		typeof IntersectionObserver === "undefined"
			? null
			: new IntersectionObserver((entries) => {
					onScreen = entries.at(-1)?.isIntersecting ?? true;
					if (!onScreen) sleep();
					else {
						// a change made while off screen is drawn now
						changed();
						wake(300);
					}
				});
	seen?.observe(element);
	changed();
	wake(800);

	function restyle(next: string | null) {
		if (disposed) return;
		selected = next;
		const before = palette;
		palette = readPalette(element);
		if (palette.tree !== before.tree) treeMaterial.color.set(palette.tree);
		if (palette.dependency !== before.dependency) {
			depMaterial.color.set(palette.dependency);
			instance.linkDirectionalArrowColor(() => palette.dependency);
		}
		for (const node of nodes.values()) paint(node);
		changed();
		wake(200);
	}

	function update(next: WorkflowGraph3D, { frozen, motion }: { frozen: boolean; motion: boolean }) {
		if (disposed) return;
		last = { next, frozen, motion };
		const animate = motion && !frozen;
		const first = topology === "";
		const ids = new Set(next.nodes.map((node) => node.id));
		for (const id of nodes.keys())
			if (!ids.has(id)) {
				nodes.delete(id);
				sprites.delete(id);
			}
		if (!frozen) squeeze = squeezeFor(next);
		const list = next.nodes.map((fresh) => {
			const old = nodes.get(fresh.id);
			const ty = fresh.ty * squeeze;
			if (old) {
				const { label, goal, description, selectionId, depth, status, parent, tx, tz } = fresh;
				Object.assign(old, { label, goal, description, selectionId, depth, status, parent, tx, ty, tz });
				// frozen: goals already on screen stay where they are
				if (frozen) Object.assign(old, { tx: old.x ?? tx, ty: old.y ?? ty, tz: old.z ?? tz });
				return old;
			}
			// a new goal grows out of its parent when motion is on, else it appears in its place
			const parent = fresh.parent ? nodes.get(fresh.parent) : undefined;
			const from =
				animate && parent
					? { x: parent.x ?? parent.tx, y: parent.y ?? parent.ty, z: parent.z ?? parent.tz }
					: { x: fresh.tx, y: ty, z: fresh.tz };
			// a copy: `next` stays as given, so the tree can be laid out again from it
			const node = { ...fresh, ty, x: from.x, y: from.y, z: from.z, fx: from.x, fy: from.y, fz: from.z };
			nodes.set(node.id, node);
			return node;
		});
		let moving = false;
		for (const node of list) {
			node.sx = node.x ?? node.tx;
			node.sy = node.y ?? node.ty;
			node.sz = node.z ?? node.tz;
			moving ||= node.sx !== node.tx || node.sy !== node.ty || node.sz !== node.tz;
		}
		const duration = animate && moving ? MOVE_MS : 0;
		if (moving) tween = { start: now(), duration };
		else if (tween && !motion) tween = { start: tween.start, duration: 0 };
		instance.cooldownTime(duration);
		const key = JSON.stringify([list.map((node) => node.id), next.links.map((link) => link.id)]);
		const topologyChanged = key !== topology;
		if (topologyChanged) {
			topology = key;
			// with no link force, nothing turns the ids into nodes: the library draws a link between node
			// objects (the same objects until the topology changes, so the library's bindings stay)
			links = next.links.flatMap((link) => {
				const source = nodes.get(String(link.source));
				const target = nodes.get(String(link.target));
				return source && target ? [{ ...link, source, target }] : [];
			});
			instance.graphData({ nodes: list, links });
		} else if (moving || tween) instance.d3ReheatSimulation();
		for (const node of list) paint(node);
		// the camera is placed from the layout's targets, never from meshes that may not have moved yet
		if (first || (fitted && (topologyChanged || moving))) fit(first ? 0 : duration);
		changed();
		wake(duration + 300);
	}

	function dispose(lost = false) {
		if (disposed) return;
		disposed = true;
		clearTimeout(timer);
		sized?.disconnect();
		seen?.disconnect();
		attributes?.disconnect();
		forcedColours?.removeEventListener?.("change", restyleSoon);
		document.fonts?.removeEventListener?.("loadingdone", onFonts);
		document.removeEventListener("visibilitychange", onVisibility);
		document.removeEventListener("keydown", onKey, true);
		element.removeEventListener("pointerdown", onPointerDown);
		element.removeEventListener("pointerup", onPointerUp);
		element.removeEventListener("pointercancel", onPointerUp);
		element.removeEventListener("pointermove", onPointerMove);
		element.removeEventListener("pointerleave", onPointerLeave);
		element.removeEventListener("wheel", onWheel);
		controls.removeEventListener("start", onControlsStart);
		controls.removeEventListener("change", onControlsChange);
		controls.removeEventListener("end", onControlsEnd);
		renderer.domElement.removeEventListener("webglcontextlost", onLost);
		const scene = instance.scene();
		instance._destructor();
		for (const entry of sprites.values()) {
			entry.sprite.material.map?.dispose();
			entry.sprite.material.dispose();
		}
		treeMaterial.dispose();
		depMaterial.dispose();
		// free the GPU context now rather than at garbage collection (browsers cap live contexts)
		if (!lost) renderer.forceContextLoss();
		// three-render-objects leaves its scene on window
		const global = window as Window & { scene?: unknown };
		if (global.scene === scene) delete global.scene;
		nodes.clear();
		sprites.clear();
		element.replaceChildren();
	}

	return { graph: instance, update, restyle, fit, dispose };
}

type Failure = "import" | "webgl" | "lost";

/** Where the plan overview is from the pane, for the fallback messages ("on the left", "below", "above"). */
function planSide(pane: HTMLElement | null): string {
	const plan = document.getElementById("planOv") ?? document.getElementById("workflow-primary");
	if (!pane || !plan) return "";
	const a = pane.getBoundingClientRect();
	const b = plan.getBoundingClientRect();
	if (b.right <= a.left + 1) return " on the left";
	if (b.top >= a.bottom - 1) return " below";
	return " above";
}

/** The message shown (and announced) when the 3D view cannot run. */
export function failureText(kind: Failure, side = ""): string {
	const plan = `the plan overview${side} lists every goal`;
	switch (kind) {
		case "import":
			return `The 3D view could not load. Close it and open it again to retry; ${plan}.`;
		case "webgl":
			return `This browser cannot draw the 3D view (WebGL is off or not supported). ${plan[0]!.toUpperCase()}${plan.slice(1)}.`;
		default:
			return `The 3D view stopped because the browser reset its graphics. Close it and open it again to restart it; ${plan}.`;
	}
}

interface Problem {
	kind: Failure;
	text: string;
}

/**
 * Shows and announces why the 3D view cannot run. The control that had focus may be gone or disabled
 * now, so focus then goes to the pane's toggle (`refocus`), the way to close the pane and retry.
 */
function report(
	kind: Failure,
	pane: HTMLElement | null,
	set: Dispatch<SetStateAction<Problem | null>>,
	refocus: () => void,
) {
	const inside = !!pane?.contains(document.activeElement);
	const text = failureText(kind, planSide(pane));
	set({ kind, text });
	announce(text);
	if (inside) refocus();
}

/** The two libraries, fetched once per page; a failed fetch is tried again the next time the pane opens. */
let loading: Promise<[typeof import("3d-force-graph"), typeof Three]> | null = null;
function loadLibraries() {
	loading ??= Promise.all([import("3d-force-graph"), import("three")]).catch((error: unknown) => {
		loading = null;
		throw error;
	});
	return loading;
}

export function WorkflowTree3D({ panel, ui, onOpenGoal }: PanelProps & { onOpenGoal?: (id: string) => void }) {
	const [lib, setLib] = useState<Lib | null>(null);
	const [failure, setFailure] = useState<Problem | null>(null);
	const [tree, setTree] = useState<Tree | null>(null);
	const [dependencies, setDependencies] = useState(false);
	const [frozen, setFrozen] = useState(false);
	const [hovered, setHovered] = useState<string | null>(null);
	const motionOff = useMotionOff();
	const skinEpoch = useSkinEpoch();
	const section = useRef<HTMLElement>(null);
	const host = useRef<HTMLDivElement>(null);
	// selecting a node keeps focus where it is: the canvas is not focusable, and in the flow (a phone) the
	// card that would take focus is below the pane, so the page would jump away from the tree
	const open = onOpenGoal ?? ((id: string) => ui.openGoal(id, { focus: false }));
	const select = useRef(open);
	select.current = open;
	const refocus = useRef(() => ui.focus?.("w3d-toggle"));
	refocus.current = () => ui.focus?.("w3d-toggle");
	const root = panel.overview?.tree;
	const data = root
		? buildWorkflowGraph3D(root, panel.overview?.rows ?? [], panel.edges, dependencies, !!panel.summary)
		: { nodes: [], links: [] };
	// the panel changes often (timestamps); the renderer only hears about changes to the graph itself
	const serialized = JSON.stringify(data);

	useEffect(() => {
		let live = true;
		loadLibraries()
			.then(
				([graphModule, THREE]): Lib => ({ ForceGraph3D: graphModule.default as unknown as Lib["ForceGraph3D"], THREE }),
			)
			.then(
				(loaded) => {
					if (live) setLib(loaded);
				},
				() => {
					if (live) report("import", section.current, setFailure, () => refocus.current());
				},
			);
		return () => {
			live = false;
		};
	}, []);

	useEffect(() => {
		const element = host.current;
		if (!lib || !element) return;
		let mounted: Tree;
		try {
			mounted = mountTree(lib, element, {
				select: (id) => select.current(id),
				hover: setHovered,
				lost: () => {
					mounted.dispose(true);
					setTree(null);
					report("lost", section.current, setFailure, () => refocus.current());
				},
			});
		} catch {
			element.replaceChildren();
			report("webgl", section.current, setFailure, () => refocus.current());
			return;
		}
		setTree(mounted);
		return () => {
			mounted.dispose();
			setTree(null);
		};
	}, [lib]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: motionOff re-runs the update so a move in progress ends at once.
	useEffect(() => {
		tree?.update(JSON.parse(serialized) as WorkflowGraph3D, { frozen, motion: !reducedMotion() });
	}, [tree, serialized, frozen, motionOff]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the theme and skinEpoch signal token changes applied outside React.
	useEffect(() => {
		tree?.restyle(ui.s.sel ?? null);
	}, [tree, ui.s.sel, ui.s.theme, skinEpoch]);

	if (!root) return null;
	const selected = data.nodes.find((node) => node.selectionId === ui.s.sel);
	const shown = data.nodes.find((node) => node.id === hovered) ?? selected;
	const present = STATUS_ORDER.filter((status) => data.nodes.some((node) => node.status === status));
	const shownDescription = shown ? clampText(shown.description, 160) : "";
	// a lost graphics context keeps the tools in place, disabled (the view ran, and comes back on reopening);
	// a view that never started shows only its message
	const tools = !!lib && (!failure || failure.kind === "lost");
	return (
		<section className="workflow-3d" aria-labelledby="w3dH" ref={section} data-state={failure ? "failed" : undefined}>
			<h2 id="w3dH" className="workflow-3d-h">
				3D workflow tree
			</h2>
			{tools ? (
				<div className="workflow-3d-tools">
					<button
						type="button"
						className="btn"
						data-k="w3d-fit"
						disabled={!tree}
						onClick={() => tree?.fit(reducedMotion() ? 0 : MOVE_MS)}
					>
						Fit tree
					</button>
					<button
						type="button"
						className="btn"
						data-k="w3d-freeze"
						aria-pressed={frozen}
						disabled={!tree}
						onClick={() => setFrozen(!frozen)}
					>
						{frozen ? <Icon name="check" size={14} /> : null}
						Freeze layout
					</button>
					<label className="check">
						<input
							type="checkbox"
							data-k="w3d-deps"
							checked={dependencies}
							disabled={!tree}
							onChange={(event) => setDependencies(event.target.checked)}
						/>
						Show dependencies
					</label>
				</div>
			) : null}
			{failure ? (
				<p className="w3d-msg">{failure.text}</p>
			) : !lib ? (
				<p className="w3d-msg">Loading the 3D view…</p>
			) : (
				<>
					<p className="workflow-3d-help">Turn and zoom the view, or select a goal to open it.</p>
					<div className="workflow-3d-canvas" ref={host} role="img" aria-label={describeTree(data, selected)} />
					<div className="w3d-legend">
						<ul aria-label="Key">
							{present.map((status) => (
								<li key={status}>
									<Glyph status={status} size={14} />
									{statusWords(status)}
								</li>
							))}
							{selected ? (
								<li>
									<span className="w3d-key-sel" aria-hidden="true" />
									Selected
								</li>
							) : null}
							{data.links.some((link) => link.kind === "tree") ? (
								<li>
									<span className="w3d-key-line" aria-hidden="true" />
									Subgoal
								</li>
							) : null}
							{data.links.some((link) => link.kind === "dependency") ? (
								<li>
									<span className="w3d-key-line w3d-key-dep" aria-hidden="true" />
									Needed first
								</li>
							) : null}
						</ul>
					</div>
					<p className="w3d-caption">
						{shown ? (
							<>
								<Glyph status={shown.status} size={14} />
								<b className="w3d-cap-id">{shown.label}</b> {nodeTitle(shown)}
								<span className="w3d-cap-st"> · {statusWords(shown.status)}</span>
								{shownDescription ? <span className="w3d-cap-d"> · {shownDescription}</span> : null}
							</>
						) : (
							"Select a goal to see it here."
						)}
					</p>
				</>
			)}
		</section>
	);
}
