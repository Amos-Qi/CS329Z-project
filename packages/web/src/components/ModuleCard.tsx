/**
 * Levels 2 and 3, Modules view: the module card (goal, done-when criteria, facts, vchip, primary
 * button, inline Editor), the evidence column (Steps / Diff / Test output / Instruction versions
 * tabs) or the RedoPanel in its place, and the run summary (finished, nothing selected). Port of
 * renderWork(), moduleCard(), cardTools(), critHTML(), factsHTML(), primaryBtn(), evidenceHTML(),
 * tabBody(), stepsHTML(), stepRow(), stepDetail(), versionsHTML() and summaryCard(). The detail
 * pieces (StepDetail, VersionList, CriteriaList, TextDetail) are exported for LogView's row details.
 *
 * When the card changes station or a redo starts a new attempt (the selection follows the agent, or
 * you pick a station), the new card slides in from the side it comes from with a light sweep while a
 * copy of the old one fades out underneath (ui/motion.ts).
 */

import type { CriterionStatus, Flag, PlanGoalNode } from "@vcm/protocol";
import { type ReactNode, useContext, useLayoutEffect, useRef } from "react";
import { type CodeLine, joinAnd, oneLine, plural } from "../model/format.ts";
import { goalRow, goalTrail } from "../model/goal-navigation.ts";
import {
	ACT_ICON,
	type ActView,
	BLOCK_WORDS,
	BLOCKED_TIP,
	byIcon,
	byWords,
	type GlyphStatus,
	type ModView,
	type Panel,
	type PlanningView,
	PRE,
	REDO_PREVIEW_LABEL,
	STATUS_LABEL,
	type StepView,
	type SummaryView,
	shownStatus,
	startsLeafGoal,
	summaryRows,
	type TestsView,
} from "../model/panel.ts";
import { useSkinEpoch } from "../skins/index.ts";
import { type EvTab, type PanelProps, redoTarget, type Ui } from "../state/ui.ts";
import { EvidenceTabsContext } from "../ui/evidence-tabs.ts";
import { Icon, type IconName } from "../ui/icons.tsx";
import { EASE, EASE_TRAIN, ghostOf, play, reducedMotion } from "../ui/motion.ts";
import { CodeBlock, DiffBar, Glyph, Pips, Strip, tipImg } from "../ui/primitives.tsx";
import { Editor, RedoPanel } from "./Editors.tsx";
import { GoalDetails } from "./GoalDetails.tsx";

export interface WorkProps extends PanelProps {
	/** The enclosing view provides its own return navigation. */
	hideSummaryButton?: boolean;
}

/** What the work area shows, for the change transition: a station (and attempt), or the run summary. */
const SUMMARY = "summary";

/** The card being replaced, copied before React changes it, and where it sat in the work area. */
interface Snapshot {
	key: string;
	node: HTMLElement;
	top: number;
	left: number;
	width: number;
}

/** The copy of a card that only fades out (ghostOf), placed where the card sat. */
function ghostCard(s: Snapshot): HTMLElement {
	const g = s.node;
	g.classList.add("card-ghost");
	g.style.top = `${s.top}px`;
	g.style.left = `${s.left}px`;
	g.style.width = `${s.width}px`;
	return g;
}

/** `<div class="work">`: the run summary when the run ended and nothing is selected, else the selected card. */
export function Work({ panel, ui, hideSummaryButton }: WorkProps) {
	const root = panel.overview?.tree;
	const goal = root && ui.s.sel ? goalTrail(root, ui.s.sel)?.at(-1) : undefined;
	const parent = goal && !goal.moduleId ? goal : undefined;
	const mod = ui.s.sel ? panel.byId[ui.s.sel] : undefined;
	const card = mod ?? (panel.summary ? undefined : panel.pre);
	/* a redo's new attempt is a new card; a module's first attempt starting is the same card */
	const shown = parent ? parent.id : card ? `${card.id}:${Math.max(1, card.attemptN ?? 1)}` : SUMMARY;
	const shownId: string = parent?.id ?? card?.id ?? SUMMARY;
	const workRef = useRef<HTMLDivElement>(null);
	const last = useRef({ key: shown, id: shownId });
	const snap = useRef<Snapshot | null>(null);
	const cardH = useRef<number | null>(null);
	// a skin change re-renders, so the effects below keep the measured heights current
	useSkinEpoch();
	/* a card that gets much shorter while the page is scrolled (a redo panel closing) would make the page
	   snap up as the scroll clamps: hold the old height and let it go, so the page glides up instead */
	useLayoutEffect(() => {
		const work = workRef.current;
		const h = (work?.firstElementChild as HTMLElement | null)?.offsetHeight ?? null;
		const before = cardH.current;
		cardH.current = h;
		if (!work || h === null || before === null || before - h < 40 || window.scrollY <= 0) return;
		const now = work.offsetHeight;
		play(work, [{ minHeight: `${now + before - h}px` }, { minHeight: `${now}px` }], { duration: 700, easing: EASE });
	});
	/* copy the card about to be replaced now: rendering runs before React changes the DOM */
	if (last.current.key !== shown && !snap.current && !reducedMotion()) {
		const old = workRef.current?.firstElementChild;
		if (old instanceof HTMLElement) {
			const node = ghostOf(old);
			snap.current = { key: last.current.key, node, top: old.offsetTop, left: old.offsetLeft, width: old.offsetWidth };
		}
	}
	/* the new card slides in from its side of the line (later modules from the right; the summary comes
	   after the last) with a light sweep, while the old one fades out underneath toward the other side */
	useLayoutEffect(() => {
		const prev = last.current;
		if (prev.key === shown) return;
		last.current = { key: shown, id: shownId };
		const before = snap.current;
		snap.current = null;
		const order = (id: string) => (id === PRE ? -1 : id === SUMMARY ? panel.ids.length : panel.ids.indexOf(id));
		const dir = Math.sign(order(shownId) - order(prev.id)) || 1;
		const work = workRef.current;
		const now = work?.firstElementChild;
		play(
			now,
			[
				{ opacity: 0.3, translate: `${dir * 72}px 0` },
				{ opacity: 1, translate: "0 0" },
			],
			{ duration: 680, easing: EASE },
		);
		play(
			now,
			[
				{ opacity: 1, translate: dir > 0 ? "-100% 0" : "100% 0" },
				{ opacity: 0, translate: dir > 0 ? "100% 0" : "-100% 0" },
			],
			{ duration: 950, easing: EASE_TRAIN, pseudoElement: "::after" },
		);
		if (work && before?.key === prev.key) {
			const g = ghostCard(before);
			work.appendChild(g);
			const out = play(
				g,
				[
					{ opacity: 0.9, translate: "0 0" },
					{ opacity: 0, translate: `${-dir * 90}px 0` },
				],
				{ duration: 180, easing: EASE },
			);
			if (!out) g.remove();
			else {
				out.onfinish = () => g.remove();
				out.oncancel = () => g.remove();
			}
		}
	});
	return (
		<div className="work" ref={workRef}>
			{parent ? (
				<GoalCard key={parent.id} panel={panel} ui={ui} node={parent} hideSummaryButton={hideSummaryButton} />
			) : card ? (
				<ModuleCard panel={panel} ui={ui} mod={card} goal={goal} hideSummaryButton={hideSummaryButton} />
			) : panel.summary ? (
				<RunSummary panel={panel} ui={ui} summary={panel.summary} />
			) : null}
		</div>
	);
}

/** Grouping goals share the detail card's visual structure without pretending to be executable leaves. */
export function GoalCard({ panel, ui, node, hideSummaryButton }: WorkProps & { node: PlanGoalNode }) {
	const row = goalRow(node, new Map(panel.overview?.rows.map((row) => [row.id, row])), !!panel.summary);
	return (
		<article className="card noev" aria-labelledby="cardT">
			<div className="cm">
				{!hideSummaryButton && <SummaryButton panel={panel} ui={ui} placement="card" />}
				<header className="ch">
					<Glyph status={row.status} size={24} />
					<span className="cid">{node.id}</span>
					<h2 id="cardT" tabIndex={-1}>
						{node.goal}
					</h2>
				</header>
				<GoalDetails key={node.id} panel={panel} ui={ui} node={node} />
			</div>
		</article>
	);
}

/** Props of ModuleCard. */
export interface ModuleCardProps extends WorkProps {
	/** The station to show (a module, or `panel.pre`). */
	mod: ModView;
	goal?: PlanGoalNode;
}

/** `<article class="card">` for one station (with `#cardT` title, `prim` primary button, `#evCol`). */
export function ModuleCard({ panel, ui, mod: m, goal, hideSummaryButton }: ModuleCardProps) {
	const ed = ui.s.editor;
	const redoHere = ed?.kind === "redo" && ed.id === m.id;
	const edHere = !!ed && ed.kind !== "redo" && ed.id === m.id;
	const evOpen = ui.s.evOpen || redoHere;
	const cardRef = useRef<HTMLElement>(null);
	const ceRef = useRef<HTMLElement>(null);
	const shape = useRef({ ev: evOpen, redo: redoHere, h: 0 });
	// a skin change re-renders, so the effect below keeps the card's height current without animating
	useSkinEpoch();
	/* opening or closing the evidence column (or the redo panel in it) fades the column in and eases the
	   card's height, instead of reflowing the card in one frame */
	useLayoutEffect(() => {
		const card = cardRef.current;
		const h = card?.offsetHeight ?? 0;
		const prev = shape.current;
		shape.current = { ev: evOpen, redo: redoHere, h };
		if (prev.ev === evOpen && prev.redo === redoHere) return;
		play(
			ceRef.current,
			[
				{ opacity: 0.2, translate: "0 10px" },
				{ opacity: 1, translate: "0 0" },
			],
			{ duration: 480, easing: EASE },
		);
		if (card && prev.h && Math.abs(prev.h - h) > 12) {
			play(
				card,
				[
					{ height: `${prev.h}px`, overflow: "clip" },
					{ height: `${h}px`, overflow: "clip" },
				],
				{ duration: 480, easing: EASE },
			);
		}
	});
	const st = m.status;
	/* keep the real status shape; a small slashed chip says a pending redo will replace it */
	const replaced = st !== "replaced" && shownStatus(panel, redoTarget(ui.s), m.id) === "replaced";
	const showPurpose = !!m.goal && (!goal || goal.description.trim() !== m.goal.trim());
	const left = showPurpose || m.criteria.length || m.planning?.length;
	/* a call the module gate refused did nothing: on its own it is no fact (its step is in the Steps tab) */
	const hasFacts = !!(m.files.length || m.tests || m.looked.length || m.actions.some((a) => !a.blocked));
	return (
		<article ref={cardRef} className={evOpen ? "card" : "card noev"} aria-labelledby="cardT">
			<div className="cm">
				{!hideSummaryButton && <SummaryButton panel={panel} ui={ui} placement="card" />}
				<header className="ch">
					<Glyph status={st} size={24} />
					{replaced ? (
						<span className="rpl" {...tipImg(REDO_PREVIEW_LABEL)}>
							<Glyph status="replaced" size={16} />
						</span>
					) : null}
					{m.isPre ? null : <span className="cid">{m.id}</span>}
					<h2 id="cardT" tabIndex={-1}>
						{m.title}
					</h2>
					<span className="sr-only">
						, {m.statusLabel}
						{m.depsText ? `, ${m.depsText}` : ""}
					</span>
					<div className="tools">
						<CardTools ui={ui} mod={m} redoHere={redoHere} />
					</div>
				</header>
				{goal ? <GoalDetails key={goal.id} panel={panel} ui={ui} node={goal} /> : null}
				<div className={left && hasFacts ? "cbody" : "cbody solo"}>
					{left ? (
						<div className="cl">
							{showPurpose ? (
								<p className="goal">
									<Icon name="target" size={16} />
									<span>{m.goal}</span>
								</p>
							) : null}
							<CriteriaList criteria={m.criteria} tests={m.tests} />
							{m.planning ? <PlanningList lines={m.planning} /> : null}
						</div>
					) : null}
					{hasFacts ? <Facts ui={ui} mod={m} off={redoHere} /> : null}
				</div>
				{edHere ? <Editor panel={panel} ui={ui} mod={m} /> : null}
				{/* in a tree plan a leaf offers both: its instructions here, its goal (goal repair) in the details above */}
				{edHere || redoHere ? null : (
					<div className="cf">
						<PrimaryButton ui={ui} mod={m} />
					</div>
				)}
			</div>
			{evOpen ? (
				<aside className="ce" id="evCol" ref={ceRef} aria-label={redoHere ? "Redo" : "Evidence"}>
					{redoHere ? <RedoPanel panel={panel} ui={ui} mod={m} /> : <Evidence ui={ui} mod={m} />}
				</aside>
			) : null}
		</article>
	);
}

/** The show/hide evidence toggle; hidden while the redo panel occupies the second column. */
function EvToggle({ ui, redoHere }: { ui: Ui; redoHere: boolean }) {
	if (redoHere) return null;
	const o = ui.s.evOpen;
	const what = `${o ? "Hide" : "Show"} evidence`;
	return (
		<button
			type="button"
			className="ib"
			aria-expanded={o}
			aria-controls={o ? "evCol" : undefined}
			aria-label={what}
			data-tip={what}
			data-k="evtoggle"
			onClick={ui.toggleEv}
		>
			<Icon name="panel" size={18} />
		</button>
	);
}

/** An attempt's status in words: one closed without finish_module was stopped, or never finished when the agent left it open. */
function attemptWord(a: ModView["attempts"][number]): string {
	if (a.status !== "abandoned") return a.status;
	return a.closedBy === "unfinished" ? "never finished" : "stopped";
}

/**
 * Attempt chips, only when a module has more than one attempt: replaced ones slashed (by a redo, or set aside by
 * a goal change that re-runs the module), the shown one plain.
 */
function AttemptChips({ mod: m }: { mod: ModView }) {
	if (m.attempts.length < 2) return null;
	const say = (a: ModView["attempts"][number]) =>
		a.replaced
			? a.cause === "goal_edit"
				? "re-run after goal change"
				: "replaced by redo"
			: a.current
				? "shown"
				: attemptWord(a);
	const label = `Attempts: ${m.attempts.map((a) => `#${a.n} ${say(a)}`).join(", ")}`;
	return (
		<span className="chips" {...tipImg(label)}>
			{m.attempts.map((a) => (
				<span key={a.attemptId} className={a.replaced ? "chip struck mono" : "chip mono"} aria-hidden="true">
					{a.replaced ? <Glyph status="replaced" size={12} /> : null}#{a.n}
				</span>
			))}
		</span>
	);
}

/** Header tools: time pill, attempt chips, version chip, evidence toggle (the mockup's cardTools). */
function CardTools({ ui, mod: m, redoHere }: { ui: Ui; mod: ModView; redoHere: boolean }) {
	const showHistory = useContext(EvidenceTabsContext).some((tab) => tab.k === "versions");
	if (m.isPre) {
		return (
			<>
				{m.span ? (
					<span
						className="pill"
						{...tipImg(`Before the plan was made, ${m.span.replace("–", " to ")}`, "Before the plan was made")}
					>
						<Icon name="clock" size={14} />
						<span className="mono">{m.span}</span>
					</span>
				) : null}
				<EvToggle ui={ui} redoHere={redoHere} />
			</>
		);
	}
	const by = m.cur.by;
	const you = by === "you";
	return (
		<>
			{m.dur ? (
				<span className="pill" {...tipImg(`${m.status === "working" ? "Running for" : "Took"} ${m.dur}`)}>
					<Icon name="clock" size={14} />
					<span className="mono">{m.dur}</span>
				</span>
			) : null}
			<AttemptChips mod={m} />
			{showHistory && (
				<button
					type="button"
					className={you ? "vchip you" : "vchip"}
					aria-label={`Instructions v${m.cur.v}, written by ${you ? "you" : `the ${byWords(by)}`}. Show history`}
					data-tip={`Instructions v${m.cur.v} · by ${byWords(by)}`}
					data-k="vchip"
					aria-disabled={redoHere || undefined}
					onClick={() => {
						if (!redoHere) ui.openEv("versions", "vchip");
					}}
				>
					<Icon name={byIcon(by)} size={14} />v{m.cur.v}
				</button>
			)}
			<EvToggle ui={ui} redoHere={redoHere} />
		</>
	);
}

/** Props of CriteriaList. */
export interface CriteriaListProps {
	/** Done-when criteria with their status. */
	criteria: { text: string; st: CriterionStatus }[];
	/** The latest tests, for the "(N failing)" tooltip of agent-claimed criteria. */
	tests?: TestsView | null;
}

/** `<div><div class="lab">Done when</div><ul class="crit">` (the mockup's critHTML); nothing when empty. */
export function CriteriaList({ criteria, tests }: CriteriaListProps) {
	if (!criteria.length) return null;
	const failing = tests && tests.fail > 0 ? tests.fail : 0;
	return (
		<div>
			<div className="lab">Done when</div>
			<ul className="crit">
				{criteria.map((c, i) => {
					const g: GlyphStatus =
						c.st === "verified"
							? "verified"
							: c.st === "agent" || c.st === "unreported"
								? "unverified"
								: c.st === "failed"
									? "failed"
									: "pending";
					/* status shape + exactly ONE source icon (flask = tests show it, speech bubble = agent says); details in tooltip + name */
					const tip =
						c.st === "verified"
							? "Met · tests show it"
							: c.st === "agent"
								? `Agent says met · tests don’t show it${failing ? ` (${failing} failing)` : ""}`
								: c.st === "failed"
									? "Not met"
									: c.st === "unreported"
										? "No result from the agent"
										: "Not checked yet";
					const say =
						c.st === "verified"
							? "met, tests show it"
							: c.st === "agent"
								? `agent says met, tests do not show it${failing ? ` (${failing} failing)` : ""}`
								: c.st === "failed"
									? "not met"
									: c.st === "unreported"
										? "the agent reported no result"
										: "not checked yet";
					return (
						// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable so its tooltip shows on keyboard focus (mockup)
						// biome-ignore lint/suspicious/noArrayIndexKey: criteria texts may repeat; the list is positional
						<li key={i} tabIndex={0} data-tip={tip} aria-label={`${c.text}: ${say}`}>
							<Glyph status={g} size={16} />
							<span>{c.text}</span>
							<span className="src" aria-hidden="true">
								{c.st === "verified" ? (
									<span className="sx ok">
										<Icon name="flask" size={14} />
									</span>
								) : c.st === "agent" ? (
									<span className="sx say">
										<Icon name="say" size={14} />
									</span>
								) : null}
							</span>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

/**
 * The before-plan card's planner runs, one line each: the Log's planning rows (and a goal repair's revision, which
 * the Log puts in its goal-change row). Each one's answers, tokens and cost are its step's detail in the Steps tab.
 */
function PlanningList({ lines }: { lines: PlanningView[] }) {
	return (
		<div>
			<div className="lab">Planning</div>
			<ul className="crit">
				{lines.map((p) => (
					<li key={p.seq} data-tip={`Started at ${p.t} · its steps are in the Steps tab`}>
						{p.glyph ? (
							<Glyph status={p.glyph} size={16} animate={p.status === "running"} />
						) : (
							<Icon name={p.icon ?? "plan"} size={16} />
						)}
						<span>{p.text}</span>
					</li>
				))}
			</ul>
		</div>
	);
}

/** Each fact is identified by its leading icon + tooltip (no text labels); empty facts are not drawn. */
function Facts({ ui, mod: m, off }: { ui: Ui; mod: ModView; off: boolean }) {
	const dis = off || undefined;
	const groups: ReactNode[] = [];
	if (m.files.length) {
		groups.push(
			// biome-ignore lint/a11y/useSemanticElements: the mockup's role="group" (a fieldset would restyle it)
			<div key="files" role="group" aria-label="Changed files">
				{m.files.map((f) => (
					<button
						key={f.path}
						type="button"
						className="frow"
						data-k={`f-${f.path}`}
						aria-label={`Changed ${f.path}, +${f.add} −${f.del} lines. Open diff`}
						data-tip="Changed · open diff"
						aria-disabled={dis}
						onClick={() => {
							if (!off) ui.openEv("diff", `f-${f.path}`);
						}}
					>
						<Icon name="file" size={16} className="muted" />
						<span className="fn mono">{f.path}</span>
						<span className="spacer" />
						<DiffBar add={f.add} del={f.del} />
					</button>
				))}
			</div>,
		);
	}
	if (m.tests) {
		const t = m.tests;
		groups.push(
			// biome-ignore lint/a11y/useSemanticElements: the mockup's role="group" (a fieldset would restyle it)
			<div key="tests" role="group" aria-label="Latest tests">
				<button
					type="button"
					className="frow"
					data-k="f-tests"
					aria-label={`Latest tests: ${t.pass} passed, ${t.fail} failed${t.live ? ", still running" : t.stopped ? ", stopped" : ""}. Open output`}
					data-tip="Latest tests · open output"
					aria-disabled={dis}
					onClick={() => {
						if (!off) ui.openEv("tests", "f-tests");
					}}
				>
					<Icon name="flask" size={16} className="muted" />
					<Pips pass={t.pass} fail={t.fail} live={t.live} />
				</button>
			</div>,
		);
	}
	if (m.looked.length) {
		groups.push(
			// biome-ignore lint/a11y/useSemanticElements: the mockup's role="group" (a fieldset would restyle it)
			<div key="looked" role="group" aria-label="Looked at">
				<div className="chips">
					{m.looked.map((p) => (
						<button
							key={p}
							type="button"
							className="chip lnk mono"
							data-k={`lk-${p}`}
							aria-label={`Looked at ${p}. Open step`}
							data-tip="Looked at · open step"
							aria-disabled={dis}
							onClick={() => {
								if (!off) ui.goRead(p, `lk-${p}`);
							}}
						>
							<Icon name="eye" size={12} />
							{p}
						</button>
					))}
				</div>
			</div>,
		);
	}
	/* the calls that ran (a refused one did nothing; its step says so) */
	const ran = m.actions.filter((a) => !a.blocked);
	if (ran.length) {
		groups.push(
			// biome-ignore lint/a11y/useSemanticElements: the mockup's role="group" (a fieldset would restyle it)
			<div key="activity" role="group" aria-label="Activity">
				<div className="frow">
					<Icon name="activity" size={16} className="muted" />
					<Strip acts={ran} focusable />
				</div>
			</div>,
		);
	}
	return groups.length ? <div className="facts">{groups}</div> : null;
}

/** The card's one primary button by status: Change (not started), Correct (running), Redo from (started). */
function PrimaryButton({ ui, mod: m }: { ui: Ui; mod: ModView }) {
	if (m.isPre || !m.primary) return null;
	const open = (kind: "change" | "correct" | "redo") => () => ui.openEditor(kind, m.id, { opener: "prim" });
	/* (the card's title names the module; the words tell it from the goal's own "Change goal Mk…") */
	if (m.primary === "change") {
		return (
			<button type="button" className="btn primary" data-k="prim" onClick={open("change")}>
				<Icon name="edit" size={16} />
				Change instructions…
			</button>
		);
	}
	if (m.primary === "correct") {
		return (
			<button type="button" className="btn primary" data-k="prim" onClick={open("correct")}>
				<Icon name="note" size={16} />
				Correct {m.id}…
			</button>
		);
	}
	return (
		<button type="button" className="btn dghost" data-k="prim" onClick={open("redo")}>
			<Icon name="undo" size={16} />
			Redo from {m.id}…
		</button>
	);
}

// ---- evidence column ---------------------------------------------------------------------------

/** Tabs + tab panel. Icon-only tabs: the numbers already appear on the card (level 2), so they are not repeated. */
function Evidence({ ui, mod: m }: { ui: Ui; mod: ModView }) {
	const evidenceTabs = useContext(EvidenceTabsContext);
	/* the before-plan station has no instructions; it gets Diff / Test output only when it has them */
	const tabs = m.isPre
		? evidenceTabs.filter((x) => x.k === "steps" || (x.k === "diff" && m.files.length) || (x.k === "tests" && m.tests))
		: evidenceTabs;
	const t = tabs.some((x) => x.k === ui.s.evTab) ? ui.s.evTab : "steps";
	return (
		<>
			<div className="tabs" role="tablist" aria-label="Evidence">
				{tabs.map((x) => (
					<button
						key={x.k}
						type="button"
						className="tab"
						role="tab"
						id={`tab-${x.k}`}
						aria-selected={x.k === t}
						aria-controls="evp"
						tabIndex={x.k === t ? 0 : -1}
						data-k={`tab-${x.k}`}
						aria-label={x.lbl}
						data-tip={x.lbl}
						onClick={() => ui.openEv(x.k)}
					>
						<Icon name={x.icon} size={16} />
					</button>
				))}
			</div>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: the tab panel is a tab stop (it can scroll), as in the mockup */}
			<div className="evb" role="tabpanel" id="evp" tabIndex={0} aria-labelledby={`tab-${t}`}>
				<EvidenceBody ui={ui} mod={m} tab={t} />
			</div>
		</>
	);
}

/** Nothing to show: "Not started" before the module ran, else a dash. */
function Empty({ mod: m }: { mod: ModView }) {
	if (!m.isPre && !m.attemptId) {
		return (
			<div className="empty">
				<Glyph status="pending" size={14} />
				<span>Not started</span>
			</div>
		);
	}
	if (m.status === "working") {
		return (
			<div className="empty">
				<Glyph status="working" size={14} animate />
				<span>Starting</span>
			</div>
		);
	}
	return (
		<div className="empty">
			<span className="muted">—</span>
		</div>
	);
}

export function EvidenceBody({ ui, mod: m, tab }: { ui: Ui; mod: ModView; tab: EvTab }) {
	if (tab === "diff") {
		if (!m.files.length) return <Empty mod={m} />;
		return (
			<>
				{m.files.map((f, i) => (
					<div key={f.path} className="det" style={{ margin: i < m.files.length - 1 ? "0 0 8px" : 0 }}>
						<div className="dh">
							<Icon name="file" size={14} />
							<span>{f.path}</span>
							<span className="spacer" />
							<DiffBar add={f.add} del={f.del} />
						</div>
						{f.diff.length ? <CodeBlock lines={f.diff} label={`Diff ${f.path}`} diff /> : null}
					</div>
				))}
			</>
		);
	}
	if (tab === "tests") {
		const t = m.tests;
		if (!t) return <Empty mod={m} />;
		return (
			<div className="det" style={{ margin: 0 }}>
				<div className="dh">
					<Icon name="term" size={14} />
					<span>{t.act.target}</span>
					<span className="spacer" />
					<Pips pass={t.pass} fail={t.fail} live={t.live} />
				</div>
				<CodeBlock lines={t.act.out} label={`${t.act.target} output`} />
			</div>
		);
	}
	if (tab === "versions") return <VersionList mod={m} />;
	return <Steps ui={ui} mod={m} />;
}

/**
 * The station's steps (actions with folded reads), the agent's narration, and the notes and
 * corrections you sent that reached it, in trace order. They come from the same rows the Log
 * shows, so either view can review what you sent.
 */
function Steps({ ui, mod: m }: { ui: Ui; mod: ModView }) {
	if (!m.steps.length) return <Empty mod={m} />;
	return (
		<ul className="steps">
			{m.steps.map((st) => {
				const open = ui.s.exp === st.key;
				return (
					<li key={st.key}>
						<StepRow ui={ui} step={st} open={open} />
						{open ? <StepBody step={st} /> : null}
					</li>
				);
			})}
		</ul>
	);
}

/** Past-tense verb per action type (step labels). */
const PAST: Record<ActView["type"], string> = {
	read: "Read",
	write: "Wrote",
	edit: "Edited",
	bash: "Ran",
	test: "Ran",
};

/** What a call the module gate refused would have done (it never ran), for its step's label. */
const BLOCKED_VERB: Record<ActView["type"], string> = {
	read: "read",
	write: "write",
	edit: "edit",
	bash: "run",
	test: "run",
};

/** The tool call as a step: icon, target, result badge, time (the mockup's stepRow / userStepRow). */
function StepRow({ ui, step, open }: { ui: Ui; step: StepView; open: boolean }) {
	const key = step.key;
	const toggle = () => ui.toggleStep(key);
	if (step.kind === "you") {
		const what = step.what === "note" ? "Note · by you" : "Correction · by you";
		/* sent to an attempt a redo replaced (or a goal change set aside): it stays reviewable, marked with that attempt */
		const to = step.attemptN ? `#${step.attemptN}` : undefined;
		const aside = step.attemptCause === "goal_edit";
		const sentTo = to ? `Sent to attempt ${to}, ${aside ? "set aside by your goal change" : "replaced by a redo"}` : "";
		/* where it stands: queued (it may still reach the agent), carried into a later prompt, or never delivered */
		const fate = step.queued ? "Queued" : (step.delivery?.words ?? "");
		const dropped = step.delivery?.kind === "dropped";
		return (
			<button
				type="button"
				className="step you"
				data-k={`step-${key}`}
				aria-expanded={open}
				aria-label={`${what}${to ? `, to attempt ${to} (${aside ? "set aside by your goal change" : "replaced"})` : ""}: ${step.text}${fate ? `, ${fate.toLowerCase()}` : ""}`}
				data-tip={[fate, sentTo].filter(Boolean).join(" · ") || undefined}
				onClick={toggle}
			>
				<Icon name="note" size={16} className="ic" />
				<span className="tg">{what}</span>
				<span style={{ display: "flex", alignItems: "center", gap: 6 }}>
					{to ? (
						<span className="tag" aria-hidden="true">
							{to}
						</span>
					) : null}
					{step.queued ? <Icon name="clock" size={14} className="muted" /> : null}
					{dropped ? (
						<span className="sum-nd" aria-hidden="true">
							not delivered
						</span>
					) : null}
				</span>
				<span className="tm">{step.t}</span>
			</button>
		);
	}
	if (step.kind === "event") {
		/* a planner run or a module tool's rejection: the Log's row, worded the same */
		return (
			<button
				type="button"
				className={step.fail ? "step fail" : "step"}
				data-k={`step-${key}`}
				aria-expanded={open}
				aria-label={step.where ? `${step.text}, ${step.where}` : step.text}
				onClick={toggle}
			>
				{step.glyph ? (
					<span className="ic" aria-hidden="true">
						<Glyph status={step.glyph} size={16} animate={step.animate} />
					</span>
				) : (
					<Icon name={step.icon ?? "list"} size={16} className="ic" />
				)}
				{/* words, not a path or command: set like the agent's and your steps (`.step.say .tg`) */}
				<span className="tg" style={{ fontFamily: "var(--font-ui)", color: "var(--fg-2)" }}>
					{step.text}
				</span>
				<span style={{ display: "flex", alignItems: "center", gap: 6 }}>
					{step.where ? (
						<span className="tag" aria-hidden="true">
							{step.where}
						</span>
					) : null}
				</span>
				<span className="tm">{step.t}</span>
			</button>
		);
	}
	if (step.kind === "say") {
		return (
			<button
				type="button"
				className="step say"
				data-k={`step-${key}`}
				aria-expanded={open}
				aria-label={`Agent says: ${step.text}${step.where ? `, ${step.where}` : ""}`}
				onClick={toggle}
			>
				<Icon name="say" size={16} className="ic" />
				<span className="tg">{oneLine(step.text)}</span>
				{/* outside modules after the plan: where it was said (`after M2`) */}
				{step.where ? (
					<span style={{ display: "flex", alignItems: "center", gap: 6 }}>
						<span className="tag" aria-hidden="true">
							{step.where}
						</span>
					</span>
				) : (
					<span />
				)}
				<span className="tm">{step.t}</span>
			</button>
		);
	}
	/* result badges: diff bar for edits, pips for tests, a red x only when a command fails; successful reads and commands carry none */
	let tg: string;
	let badge: ReactNode = null;
	let lbl: string;
	let icon: IconName;
	let fail = false;
	let tip: string | undefined;
	/* outside modules after the plan: where it happened (`after M2`) */
	const where = (step.kind === "fold" ? step.items[0] : step.act)?.where;
	if (step.kind === "fold") {
		tg = `explored ${step.items.length} files`;
		badge = <Strip acts={step.items} />;
		lbl = `Explored ${step.items.length} files: ${step.items.map((x) => x.target).join(", ")}`;
		icon = ACT_ICON.fold;
	} else {
		const a = step.act;
		const state = a.live ? ", still running" : a.stopped ? ", stopped" : "";
		tg = a.target;
		icon = ACT_ICON[a.type];
		if (a.blocked) {
			/* the module gate refused it: it never ran (not a failure); the tooltip says why */
			badge = (
				<span className="tag" aria-hidden="true">
					not run
				</span>
			);
			tip = `Blocked by the module gate · ${BLOCK_WORDS[a.blocked]}`;
			lbl = `Blocked, ${BLOCKED_VERB[a.type]} ${a.target} (not run): ${BLOCK_WORDS[a.blocked]}`;
		} else if (a.exit) {
			badge = <Icon name="x" size={14} />;
			lbl = `${PAST[a.type]} ${a.target}, failed`;
			fail = true;
		} else if (a.type === "read") lbl = `Read ${a.target}${state}`;
		else if (a.type === "write" || a.type === "edit") {
			/* no result yet (running, or cut off): no diff to draw */
			if (!state) badge = <DiffBar add={a.add} del={a.del} />;
			lbl = `${PAST[a.type]} ${a.target}${state || `, +${a.add} −${a.del} lines`}`;
		} else if (a.type === "test") {
			badge = <Pips pass={a.pass} fail={a.fail} live={a.live} />;
			lbl = `Ran ${a.target}: ${a.pass} passed, ${a.fail} failed${state}`;
			fail = a.fail > 0;
		} else lbl = `Ran ${a.target}${state}`;
	}
	return (
		<button
			type="button"
			className={fail ? "step fail" : "step"}
			data-k={`step-${key}`}
			aria-expanded={open}
			aria-label={where ? `${lbl}, ${where}` : lbl}
			data-tip={tip}
			onClick={toggle}
		>
			<Icon name={icon} size={16} className="ic" />
			<span className="tg">{tg}</span>
			<span style={{ display: "flex", alignItems: "center", gap: 6 }}>
				{where ? (
					<span className="tag" aria-hidden="true">
						{where}
					</span>
				) : null}
				{badge}
			</span>
			<span className="tm">{step.t}</span>
		</button>
	);
}

/** What an expanded step shows. */
function StepBody({ step }: { step: StepView }) {
	if (step.kind === "act") return <StepDetail act={step.act} />;
	if (step.kind === "fold") {
		const lines = step.items.map(
			(x): CodeLine => [
				"c",
				`${x.t}  read ${x.target}${x.lines !== undefined ? `  · ${plural(x.lines, "line")}` : ""}`,
			],
		);
		const call = `read × ${step.items.length}`;
		return (
			<div className="det">
				<div className="dh">
					<Icon name="term" size={14} />
					<span>{call}</span>
				</div>
				<CodeBlock lines={lines} label={call} />
			</div>
		);
	}
	if (step.kind === "say") return <TextDetail icon="say" head="agent" text={step.text} />;
	if (step.kind === "event") return <TextDetail {...step.detail} />;
	/* the Log row's detail head: where it stands, when that is more than delivered as usual */
	const fate = step.queued ? "queued" : step.delivery?.words;
	return <TextDetail icon="user" head={fate ? `by you · ${fate}` : "by you"} text={step.text} />;
}

/** Props of StepDetail. */
export interface StepDetailProps {
	/** The action to expand (diff, output or excerpt under a `.dh` call header). */
	act: ActView;
}

/** `<div class="det">` under an expanded step or log row (the mockup's stepDetail). */
export function StepDetail({ act: a }: StepDetailProps) {
	let lines = a.out;
	let label = `${a.target} output`;
	if (a.blocked) label = `${a.target}, not run`;
	else if (a.type === "read") {
		label = `Excerpt ${a.target}`;
		if (!lines.length) lines = [["c", `${a.target}${a.lines !== undefined ? ` · ${plural(a.lines, "line")}` : ""}`]];
	} else if (a.type === "write" || a.type === "edit") {
		label = `Diff ${a.target}`;
		if (a.diff.length && !a.exit) lines = a.diff;
	}
	return (
		<div className="det">
			<div className="dh">
				<Icon name="term" size={14} />
				<span>{a.call}</span>
			</div>
			{lines.length ? <CodeBlock lines={lines} label={label} diff={lines === a.diff} /> : null}
		</div>
	);
}

/** Props of VersionList. */
export interface VersionListProps {
	/** The module whose instruction versions to list (newest first). */
	mod: ModView;
}

/** `<ol class="vers">` (the mockup's versionsHTML). */
export function VersionList({ mod }: VersionListProps) {
	return (
		<ol className="vers">
			{mod.versions
				.slice()
				.reverse()
				.map((v, i) => (
					<li key={v.v} className={i === 0 ? "cur" : ""}>
						<div className="vh2">
							<Icon name={byIcon(v.by)} size={14} />
							<span className="mono">v{v.v}</span>
							<span>· by {byWords(v.by)}</span>
							<span className="spacer" />
							<span className="mono">{v.t}</span>
						</div>
						<div style={{ whiteSpace: "pre-wrap" }}>{v.text}</div>
						{v.note ? <div className="muted">{v.note}</div> : null}
					</li>
				))}
		</ol>
	);
}

/** Props of TextDetail. */
export interface TextDetailProps {
	/** Header icon, or a status glyph instead. */
	icon?: IconName;
	glyph?: GlyphStatus;
	/** Header text (`by you`, `task`, `instructions v2 · by you`). */
	head: string;
	/** Body text. */
	text: string;
}

/** `<div class="det">` with a header and a text body (the mockup's userDetail and run/task details). */
export function TextDetail({ icon, glyph, head, text }: TextDetailProps) {
	return (
		<div className="det">
			<div className="dh">
				{glyph ? <Glyph status={glyph} size={14} /> : icon ? <Icon name={icon} size={14} /> : null}
				<span>{head}</span>
			</div>
			<div style={{ padding: "8px 10px", whiteSpace: "pre-wrap" }}>{text}</div>
		</div>
	);
}

// ---- run summary -------------------------------------------------------------------------------

/** Props of RunSummary. */
export interface RunSummaryProps extends PanelProps {
	summary: SummaryView;
}

/**
 * `<article class="card sum">`, finished and nothing selected: the run at one glance, to check the
 * design and then go into the detail. The outcome in one line of plain words; the final
 * plan's modules as the plan overview's rows (so every skin draws them), each with its outcome and the
 * facts behind it (criteria tests show vs ones only the agent claims, tests, attempts, your
 * interventions), and a row opens that module's card; every intervention you made; the file
 * dependencies the run recorded that the plan did not declare, and the declared ones (the map's lines
 * in words); then the flags and the audit, and the whole-run files beside it.
 */
export function RunSummary({ panel, ui, summary }: RunSummaryProps) {
	const { files, total } = summary;
	const end: GlyphStatus = summary.status === "aborted" ? "stopped" : summary.status === "error" ? "failed" : "end";
	return (
		<article className="card sum" aria-labelledby="cardT">
			<div className="cm">
				<header className="ch">
					<Glyph status={end} size={24} />
					<h2 id="cardT" tabIndex={-1}>
						Run summary
					</h2>
					{end === "end" ? null : <span className="sr-only">, {STATUS_LABEL[end]}</span>}
					<div className="tools">
						<span className="pill" {...tipImg(`Run time ${summary.runClock}`, "Run time")}>
							<Icon name="clock" size={14} />
							<span className="mono">{summary.runClock}</span>
						</span>
					</div>
				</header>
				<p className="sum-out">
					<OutcomeParts parts={summary.outcomeParts} />
				</p>
				<SumModules ui={ui} summary={summary} />
				<SumInterventions summary={summary} />
				<SumDependencies summary={summary} />
				<SummaryFoot panel={panel} ui={ui} summary={summary} />
			</div>
			<aside className="ce" aria-label="Whole-run files">
				<div className="tabs">
					<span
						className="fh"
						{...tipImg(
							`Whole run: ${plural(total.files, "file")} changed, +${total.add} −${total.del} lines`,
							`Whole run: ${plural(total.files, "file")} changed`,
						)}
					>
						<Icon name="filediff" size={16} />
						<span className="mono">{total.files}</span>
						<DiffBar add={total.add} del={total.del} />
					</span>
				</div>
				<div className="evb">
					{files.map((f) => (
						<button
							key={f.path}
							type="button"
							className="frow"
							data-k={`sf-${f.path}`}
							aria-label={`${f.path}, +${f.add} −${f.del} lines, changed by ${joinAnd(f.by.map((b) => stationName(panel, b)))}`}
							onClick={() => {
								const last = f.by.at(-1);
								if (last) ui.selectMod(last);
							}}
						>
							<Icon name="file" size={16} className="muted" />
							<span className="fn mono">{f.path}</span>
							<span className="spacer" />
							{f.by.map((b) => (
								<span key={b} className="tag">
									{b}
								</span>
							))}
							<DiffBar add={f.add} del={f.del} nums="align" />
						</button>
					))}
				</div>
			</aside>
		</article>
	);
}

/** A station as words: its id, or the before-plan station's title. */
function stationName(panel: Panel, id: string): string {
	return id === PRE ? panel.pre.title : id;
}

/** How many blocked calls the summary's pill names in its tooltip before `and N more`. */
const BLOCKED_NAMED = 5;

/** Flags (each opens its station) and the audit's findings (only the non-zero ones). */
function SummaryFoot({ panel, ui, summary }: RunSummaryProps) {
	const { flags, audit } = summary;
	const items: ReactNode[] = [];
	const target = (f: Flag) => f.moduleId ?? PRE;
	flags.forEach((f, i) => {
		const k = target(f);
		items.push(
			<button
				key={f.id}
				type="button"
				className="pill flag"
				data-k={i === 0 ? "sum-flag" : `sum-flag-${i}`}
				aria-label={`${flags.length === 1 ? "1 flag" : "Flag"}: ${f.text}. Open ${stationName(panel, k)}`}
				onClick={() => ui.selectMod(k)}
			>
				<Icon name="flag" size={14} />
				{flags.length === 1 ? <span className="mono">1</span> : null}
				<span>{f.text}</span>
			</button>,
		);
	});
	/* exploring before the plan is expected; only actions outside modules after the plan are a finding (a call the
	   module gate refused did not run: it is counted apart) */
	const outside = panel.pre.actions.filter((a) => a.where && a.where !== "before plan" && !a.blocked).length;
	if (outside) {
		items.push(
			<button
				key="unassigned"
				type="button"
				className="pill"
				data-k="sum-pre"
				aria-label={`${plural(outside, "action")} outside modules. Open ${panel.pre.title}`}
				data-tip="Audit · actions outside modules"
				onClick={() => ui.selectMod(PRE)}
			>
				<Glyph status="pre" size={14} />
				<span className="mono">{outside}</span>
				<span>outside modules</span>
			</button>,
		);
	}
	const blocked = summary.blocked ?? [];
	if (blocked.length) {
		const n = blocked.length;
		/* the first few by name (an agent may hammer the gate); the Log's audit row lists every one with why */
		const named = blocked.slice(0, BLOCKED_NAMED).map((b) => `${b.tool} ${b.target}`);
		const list = n > BLOCKED_NAMED ? `${named.join(", ")} and ${n - BLOCKED_NAMED} more` : named.join(", ");
		items.push(
			<span
				key="blocked"
				className="pill"
				{...tipImg(`${plural(n, "blocked call")} (not run): ${list}`, `${BLOCKED_TIP}: ${list}`)}
			>
				<Icon name="x" size={14} />
				<span className="mono">{n}</span>
				<span>{n === 1 ? "blocked call" : "blocked calls"}</span>
			</span>,
		);
	}
	if (audit?.unattributed.length) {
		const n = audit.unattributed.length;
		const paths = [...new Set(audit.unattributed.map((c) => c.path))];
		items.push(
			<span key="unattributed" className="pill" {...tipImg(`Audit · changed by a command: ${paths.join(", ")}`)}>
				<Icon name="term" size={14} />
				<span className="mono">{n}</span>
				<span>{n === 1 ? "unattributed change" : "unattributed changes"}</span>
			</span>,
		);
	}
	if (audit?.missing) {
		items.push(
			<span
				key="missing"
				className="pill"
				{...tipImg(`Audit · ${plural(audit.missing, "action")} missing from the trace`)}
			>
				<Icon name="x" size={14} />
				<span className="mono">{audit.missing}</span>
				<span>missing</span>
			</span>,
		);
	}
	if (!items.length) return null;
	/* labelled like the sections above it: flags first, then what the audit found */
	const audits = items.length - flags.length;
	const head = flags.length ? (audits ? "Flags and audit" : "Flags") : "Audit";
	return (
		<section className="sum-sec" aria-labelledby="sumFlagH">
			<h3 className="lab" id="sumFlagH">
				{head}
				{flags.length ? <span className="mono">{flags.length}</span> : null}
			</h3>
			<div className="sumfoot">{items}</div>
		</section>
	);
}

/** Heading ids of the summary card's sections (one summary on the page at a time). */
const SUM_H = { modules: "sumModsH", interventions: "sumIvH", dependencies: "sumDepH" } as const;

/** (named from SummaryView, so the card's imports above stay as they are) */
type SumModule = SummaryView["modules"][number];
type SumIntervention = SummaryView["interventions"][number];

/**
 * The outcome line's parts, one fact each: a part never breaks inside (`· 1` / `redo`), the line
 * breaks after a part's `·` (the card's line and the log's outcome row).
 */
export function OutcomeParts({ parts }: { parts: string[] }) {
	return (
		<>
			{parts.flatMap((p, i) => [
				...(i ? [" "] : []),
				<span key={p} className="sum-op">
					{p}
					{i < parts.length - 1 ? "\u00a0·" : ""}
				</span>,
			])}
		</>
	);
}

/**
 * The final plan's modules as the plan overview's rows (`ol.ov-l > li.ovr > button.ovb`, the same
 * cells, so every skin styles them): status on the rail, id, title, the outcome in plain words, then
 * the facts. A row opens that module's card, the way down to its steps and diffs. In a hierarchical
 * plan they go goal by goal in tree order (summaryRows), each top-level goal with goals under it led by
 * a header (`li.sum-goal`: its roll-up glyph, id, title and how many of its modules finished), and the
 * rail starts again at each goal. Modules a re-plan dropped after they ran come last, under their own
 * label and off the rail: they are not steps of the plan, but their changes stay.
 */
function SumModules({ ui, summary }: { ui: Ui; summary: SummaryView }) {
	if (!summary.modules.length) return null;
	const firstDropped = summary.modules.find((m) => m.dropped)?.id;
	const rows = summaryRows(summary);
	/* the rows drift in one after another, the goal headers among them (`--i` counts them too) */
	let i = 0;
	const at = () => ({ "--i": i++ }) as import("react").CSSProperties;
	return (
		<section className="sum-sec" aria-labelledby={SUM_H.modules}>
			<h3 className="lab" id={SUM_H.modules}>
				Modules
			</h3>
			<ol className="ov-l sum-l">
				{rows.flatMap((r, n) => {
					if (r.kind === "goal") {
						const g = r.goal;
						/* Parent goals open the same detail cards as nodes in the plan overview. */
						return [
							<li key={`g:${g.id}`} className="sum-goal" data-id={g.id} style={at()}>
								<button
									type="button"
									className="sum-goal-button"
									data-k={`sum-goal-${g.id}`}
									onClick={() => ui.openGoal(g.id)}
								>
									<span className="ov-node">
										<Glyph status={g.status} size={18} />
									</span>
									<span className="cid">{g.id}</span>
									{/* (the count follows the title's last word, however many lines the title takes) */}
									<span className="sum-gt">
										{g.title}
										<span className="sum-gn" aria-hidden="true">
											{g.finished} of {g.total} finished
										</span>
									</span>
									<span className="sr-only">
										, {g.statusLabel}, {g.finished} of {plural(g.total, "module")} finished
									</span>
								</button>
							</li>,
						];
					}
					const m = r.module;
					/* the rail into a module is travelled once it has started (as on the line and in the overview) */
					const ran = m.status !== "pending" && m.status !== "replaced";
					const k = `sum-${m.id}`;
					/* a top-level leaf is a goal of its own: the rail starts again at it, as after a header */
					const starts = startsLeafGoal(rows, n);
					const style = at();
					/* the label is for the eye: each dropped row's own name says "dropped from the plan" (it drifts in
					   with the row under it) */
					const divider =
						m.id === firstDropped ? (
							<li key="dropped" className="sum-drop" aria-hidden="true" style={style}>
								Dropped from the plan · changes kept
							</li>
						) : null;
					return [
						divider,
						<li
							key={m.id}
							className={[ran ? "ovr ran" : "ovr", m.dropped ? "dropped" : "", starts ? "sum-gs" : ""]
								.filter(Boolean)
								.join(" ")}
							data-id={m.id}
							style={style}
						>
							<button
								type="button"
								className="ovb"
								data-k={k}
								aria-label={m.label}
								aria-describedby={m.desc ? `${k}-d` : undefined}
								data-tip={m.desc || undefined}
								onClick={() => ui.selectMod(m.id)}
							>
								<span className="ov-node">
									<Glyph status={m.status} size={18} />
								</span>
								<span className="cid">{m.id}</span>
								<span className="ov-t">{m.title}</span>
								<span className="ov-g">
									{m.cell}
									{/* (named in the row's label) */}
									{m.flag ? <Icon name="flag" size={12} className="sum-fl" /> : null}
									{/* what a finished module left open, a line each (the ✗ mark's words) */}
									{m.open.map((o) => (
										<span key={o} className="sum-open">
											{o}
										</span>
									))}
								</span>
								<span className="ov-f">
									<CriteriaFacts criteria={m.criteria} />
								</span>
								<span className="ov-f">{m.tests ? <Pips pass={m.tests.pass} fail={m.tests.fail} /> : null}</span>
								<span className="ov-f">
									{m.attempts > 1 ? <span className="mono sum-att">{m.attempts} attempts</span> : null}
								</span>
								<span className="ov-f">
									{m.interventions ? (
										<>
											<Icon name="user" size={12} />
											<span className="mono">{m.interventions}</span>
										</>
									) : null}
								</span>
							</button>
							{m.desc ? (
								<span className="sr-only" id={`${k}-d`}>
									{m.desc}
								</span>
							) : null}
						</li>,
					];
				})}
			</ol>
		</section>
	);
}

/** Props of CriteriaFacts. */
export interface CriteriaFactsProps {
	criteria: SumModule["criteria"];
}

/**
 * A module's done-when results by source, in the criteria list's own marks (CriteriaList): a flask
 * where tests show it, a speech bubble where only the agent says so, a cross for not met or no result.
 * Decorative: the row's name and description say it in words.
 */
export function CriteriaFacts({ criteria: c }: CriteriaFactsProps) {
	const bad = c.failed + c.unreported;
	if (!c.verified && !c.claimed && !bad) return null;
	return (
		<span className="src" aria-hidden="true">
			{c.verified ? (
				<span className="sx ok">
					<Icon name="flask" size={14} />
					<span className="mono">{c.verified}</span>
				</span>
			) : null}
			{c.claimed ? (
				<span className="sx say">
					<Icon name="say" size={14} />
					<span className="mono">{c.claimed}</span>
				</span>
			) : null}
			{bad ? (
				<span className="sx bad">
					<Icon name="x" size={14} />
					<span className="mono">{bad}</span>
				</span>
			) : null}
		</span>
	);
}

/** Every intervention in time order (kind icon, module tag, what, your note on one line, time); a visible "No interventions" otherwise. */
function SumInterventions({ summary }: { summary: SummaryView }) {
	const list = summary.interventions;
	return (
		<section className="sum-sec" aria-labelledby={SUM_H.interventions}>
			<h3 className="lab" id={SUM_H.interventions}>
				Interventions
				{list.length ? <span className="mono">{list.length}</span> : null}
			</h3>
			{list.length ? (
				<ol className="sum-iv">
					{list.map((iv) => (
						<SumIvRow key={iv.id} iv={iv} />
					))}
				</ol>
			) : (
				<p className="empty">
					<Icon name="user" size={14} />
					<span>No interventions</span>
				</p>
			)}
		</section>
	);
}

/** What the plan says about a recorded dependency: `implied by M1 → M2 → M3`, or `not declared`. */
export function dependencyNote(d: SummaryView["dependencies"][number]): string {
	return d.implied ? `implied by ${d.implied.join(" → ")}` : "not declared";
}

/** One intervention as text, for its tooltip and accessible name. */
export function interventionText(iv: SumIntervention): string {
	return [iv.what, iv.note].filter(Boolean).join(": ");
}

function SumIvRow({ iv }: { iv: SumIntervention }) {
	const text = interventionText(iv);
	// a goal change is about a goal, not a module: its goal id takes the module's place
	const tag = iv.moduleId ?? iv.goalId;
	// a note's fate when it is more than delivered as usual: never delivered (and why), or carried into a prompt
	const fate = iv.undelivered ? (iv.undeliveredWhy ?? "Not delivered") : iv.delivery?.words;
	const name = `${iv.t}, ${tag ? `${tag}, ` : ""}${text}${fate ? `, ${fate.toLowerCase()}` : ""}`;
	const tip = [iv.note ? text : "", fate ?? ""].filter(Boolean).join(" · ");
	return (
		/* focusable when it has a note or a fate, so the whole note and the fate show as a tooltip on keyboard focus */
		<li tabIndex={tip ? 0 : undefined} data-tip={tip || undefined} aria-label={name}>
			<Icon name={iv.icon} size={16} className="muted" />
			<span>{tag ? <span className="tag">{tag}</span> : null}</span>
			<span className="sum-ivt">
				<span className="sum-ivw">
					{iv.what}
					{iv.note ? ":" : ""}
				</span>
				{iv.note ? <span className="sum-ivn">{iv.note}</span> : null}
			</span>
			<span>{iv.undelivered ? <span className="sum-nd">not delivered</span> : null}</span>
			<span className="tm mono">{iv.t}</span>
		</li>
	);
}

/**
 * Recorded file dependencies the plan did not declare (`M1 → M3 via shop/cart.py`), then the declared
 * ones: the module map's lines in words; only when there are any. One the declared chain already orders
 * names that chain; one the plan does not order at all is marked `not declared`.
 */
function SumDependencies({ summary }: { summary: SummaryView }) {
	const deps = summary.dependencies;
	if (!deps.length && !summary.declared.length) return null;
	return (
		<section className="sum-sec" aria-labelledby={SUM_H.dependencies}>
			<h3 className="lab" id={SUM_H.dependencies}>
				Dependencies
			</h3>
			{deps.length ? (
				<ul className="sum-dep">
					{deps.map((d) => (
						<li key={`${d.from}:${d.to}`}>
							<Icon name="link" size={14} className="muted" />
							<span className="tag">{d.from}</span>
							<span aria-hidden="true">→</span>
							<span className="sr-only">to</span>
							<span className="tag">{d.to}</span>
							{d.via ? (
								<>
									<span className="muted">via</span>
									<span className="fn mono">{d.via}</span>
								</>
							) : null}
							{d.implied ? (
								<span className="sum-impl">{dependencyNote(d)}</span>
							) : (
								<span
									className="chip"
									{...tipImg(
										"recorded, not declared",
										"Recorded from the files the modules touched: the plan neither declares nor orders it",
									)}
								>
									not declared
								</span>
							)}
						</li>
					))}
				</ul>
			) : null}
			<p className="sum-decl">
				{summary.declared.length
					? `Declared in the plan: ${summary.declared.map(([a, b]) => `${a} → ${b}`).join(" · ")}`
					: "The plan declared no dependencies"}
			</p>
		</section>
	);
}

/**
 * The Now bar's way back to a run's summary once it ended, where the controls were, in both views:
 * Modules shows the summary card in the card's place (from any module's card); Log goes to the end
 * summary below the rows. It carries the card title's terminus glyph, a mark nothing else uses; on a
 * phone the glyph alone (the name stays for screen readers).
 */
export function SummaryButton({ panel, ui, placement = "bar" }: PanelProps & { placement?: "bar" | "card" }) {
	if (!panel.summary || ui.s.view === "raw") return null;
	return (
		<div className={placement === "card" ? "card-summary-link" : "ctls"}>
			<button
				type="button"
				className="btn sm sumbtn"
				data-k={placement === "card" ? "card-sumbtn" : "sumbtn"}
				data-tip={ui.s.view === "modules" ? "Show the run summary" : "Go to the run summary at the end of the log"}
				onClick={ui.showSummary}
			>
				<Glyph status="end" size={14} />
				<span className="sumbtn-t">Run summary</span>
			</button>
		</div>
	);
}
