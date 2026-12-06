/**
 * The baseline condition: one chronological list of every trace event (time, module tag, icon,
 * one-line summary, badges, expandable details), filter chips (module, type, flagged) and search,
 * and the same interventions on the rows where they naturally belong: Change Mk on the latest plan
 * row, Correct on the running module's rows, Redo from Mk on the start/finish rows of current
 * attempts, with the Editor / RedoPanel inline under the row they are anchored to. Port of the
 * mockup's renderLog(), logRows(), rowActions() and logDetail(), driven by panel.events.
 * Plan rows show a read-only goal tree and the current plan's rolled-up statuses (docs/design.md
 * §6.2–§6.3). The end of a run also shows the same outcome, module results, interventions,
 * dependencies, flags, and files as the Modules view, using the log's own rows.
 */

import type { Flag, ModuleId } from "@vcm/protocol";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { joinAnd, plural } from "../model/format.ts";
import { FIELD_WORDS, fieldText, type GoalChangeView, goalTarget, rerunWords } from "../model/goal-change.ts";
import {
	byIcon,
	byWords,
	type GlyphStatus,
	type LogDetail,
	type LogEvent,
	type ModView,
	type Panel,
	type PlanGoalView,
	type PlanItem,
	type PlanLead,
	type PlanningView,
	PRE,
	STATUS_LABEL,
	type SummaryModule,
	type SummaryView,
	startsLeafGoal,
	summaryRows,
} from "../model/panel.ts";
import { defaultRow, type EditorKind, LOG_TYPES, type PanelProps, type Ui, visibleEvents } from "../state/ui.ts";
import { Icon, type IconName } from "../ui/icons.tsx";
import { DiffBar, Glyph, Pips, tipImg } from "../ui/primitives.tsx";
import { Editor, RedoPanel } from "./Editors.tsx";
import {
	CriteriaFacts,
	CriteriaList,
	dependencyNote,
	interventionText,
	OutcomeParts,
	StepDetail,
	TextDetail,
	VersionList,
} from "./ModuleCard.tsx";

/** Props of LogView: the shared PanelProps. */
export type LogViewProps = PanelProps;

/**
 * `<section class="log">` with the filters and `#logList` (rows' buttons carry `data-k="lr-<rowId>"`),
 * then the end summary (its rows with nothing to expand are no buttons and carry no `data-k`).
 */
export function LogView({ panel, ui }: LogViewProps) {
	const lf = ui.s.lf;
	const ed = ui.s.editor;
	const rows = visibleEvents(panel, ui.s);
	useTail(panel, !!ed);

	const mods = moduleChips(panel);
	const modTab = mods.includes(lf.mod) ? lf.mod : "all";
	const typeTab = LOG_TYPES.some((t) => t.k === lf.type) ? lf.type : "all";

	// the module you can correct now: Correct on its current attempt's rows, labelled on the newest one shown
	const working = Object.values(panel.byId).find((m) => m.canCorrect);
	const ofWorking = (e: LogEvent) => !!working && e.mod === working.id && e.seq >= (working.startSeq ?? 0);
	const latestAct = rows.findLast(ofWorking)?.id;

	// the open editor renders under its anchor row (always visible), or under the last row if that row is gone
	const anchor = ed ? (rows.some((r) => r.id === ed.row) ? ed.row : rows.at(-1)?.id) : undefined;
	const edMod = ed ? panel.byId[ed.id] : undefined;

	return (
		<section className="log" aria-label="Event log">
			{/* biome-ignore lint/a11y/useSemanticElements: the mockup's role="group" (a fieldset would restyle it) */}
			<div className="ltools" role="group" aria-label="Log filters">
				<div className="fgrp" role="radiogroup" aria-label="Module">
					{mods.map((v) => {
						const on = lf.mod === v;
						return (
							// biome-ignore lint/a11y/useSemanticElements: the mockup's chip radios (roving tabindex, arrow keys in ui.keydown)
							<button
								type="button"
								key={v}
								className="fc"
								role="radio"
								aria-checked={on}
								tabIndex={v === modTab ? 0 : -1}
								data-k={`lfm-${v}`}
								aria-label={v === "all" ? "All modules" : undefined}
								onClick={() => ui.lfMod(v)}
							>
								{v === "all" ? "All" : <span className="mono">{v}</span>}
							</button>
						);
					})}
				</div>
				<div className="fgrp" role="radiogroup" aria-label="Event type">
					{LOG_TYPES.map((t) => {
						const on = lf.type === t.k;
						return (
							// biome-ignore lint/a11y/useSemanticElements: the mockup's chip radios (roving tabindex, arrow keys in ui.keydown)
							<button
								type="button"
								key={t.k}
								className="fc"
								role="radio"
								aria-checked={on}
								tabIndex={t.k === typeTab ? 0 : -1}
								data-k={`lft-${t.k}`}
								data-tip={t.lbl}
								onClick={() => ui.lfType(t.k)}
							>
								{t.icon ? <Icon name={t.icon} size={14} /> : null}
								{t.short}
							</button>
						);
					})}
				</div>
				<div className="fgrp">
					<button
						type="button"
						className="fc"
						aria-pressed={lf.flag}
						data-k="lff"
						data-tip="Only flagged events"
						onClick={() => ui.lfFlag()}
					>
						<Icon name="flag" size={14} />
						Flagged
					</button>
				</div>
				<label className="search">
					<Icon name="search" size={16} />
					<span className="sr-only">Search events</span>
					<input
						id="q"
						type="search"
						placeholder="Search"
						value={lf.q}
						data-k="q"
						autoComplete="off"
						onChange={(e) => ui.lfQuery(e.target.value)}
					/>
				</label>
			</div>
			<ol className="ll" id="logList" tabIndex={-1} aria-label="Events, oldest first">
				{rows.length ? (
					rows.map((e) => {
						const open = ui.s.lexp === e.id;
						const edHere = ed && anchor === e.id ? ed : null;
						const cls = [
							"lr",
							open ? "open" : "",
							ui.s.lcur === e.id ? "cur" : "",
							edHere ? "edit" : "",
							e.id === latestAct ? "act" : "",
							edHere?.kind === "redo" && edHere.row === e.id ? "cut" : "",
						];
						return (
							// keyed by trace position: a redo after the run ended repeats the audit / run-end row ids
							<li key={e.seq} className={cls.filter(Boolean).join(" ")}>
								<div className="lrh">
									<RowButton e={e} open={open} ui={ui} />
									<RowActions
										panel={panel}
										ui={ui}
										e={e}
										working={working && ofWorking(e) ? working : undefined}
										labelled={e.id === latestAct}
									/>
								</div>
								{open && hasDetail(panel, e.detail) ? (
									<div className="lrd">
										<RowDetail panel={panel} detail={e.detail} />
									</div>
								) : null}
								{edHere && edMod ? (
									<div className="lred">
										{edHere.kind === "redo" ? (
											<RedoPanel panel={panel} ui={ui} mod={edMod} />
										) : (
											<Editor panel={panel} ui={ui} mod={edMod} />
										)}
									</div>
								) : null}
							</li>
						);
					})
				) : (
					<li className="lempty">
						<Glyph status="pending" size={16} />
						<span>No matching events</span>
					</li>
				)}
			</ol>
			{panel.summary ? <LogSummary panel={panel} ui={ui} summary={panel.summary} /> : null}
		</section>
	);
}

/** The module chips: All, pre, the plan's modules, then dropped modules that still have rows. */
function moduleChips(panel: Panel): string[] {
	const ids: string[] = [...panel.ids];
	for (const e of panel.events) {
		if (e.mod !== PRE && panel.byId[e.mod] && !ids.includes(e.mod)) ids.push(e.mod);
	}
	return ["all", PRE, ...ids];
}

/** `.lrb`: time, module tag, icon or glyph, one-line text, badges (diff bar, pips, failed, flag). */
function RowButton({ e, open, ui }: { e: LogEvent; open: boolean; ui: Ui }) {
	const a = e.act;
	// a note or correction: queued while it may still reach the agent; never delivered (and why); carried into a prompt
	const fate = e.queued ? "queued" : e.delivery?.words.toLowerCase();
	return (
		<button
			type="button"
			className="lrb"
			data-k={`lr-${e.id}`}
			aria-expanded={open}
			data-tip={e.flag ? e.flags.map((f) => f.text).join(" · ") : undefined}
			onClick={() => ui.toggleRow(e.id)}
		>
			<span className="tm">{e.t}</span>
			<span className="tag">{e.mod}</span>
			{e.glyph ? <Glyph status={e.glyph} size={16} /> : <Icon name={e.icon ?? "list"} className="ic" />}
			<span className="sm2">
				{e.text}
				{a?.exit ? <span className="sr-only">, failed</span> : null}
				{fate ? <span className="sr-only">, {fate}</span> : null}
				{e.flag ? <span className="sr-only">, flagged</span> : null}
			</span>
			<span className="bdg">
				{a && (a.type === "write" || a.type === "edit") && !a.blocked ? <DiffBar add={a.add} del={a.del} /> : null}
				{a?.type === "test" ? <Pips pass={a.pass} fail={a.fail} live={a.live} /> : null}
				{a?.exit ? <Icon name="x" size={14} /> : null}
				{/* the Steps row's marks: a clock while queued, the outline chip once it can no longer be delivered */}
				{e.queued ? (
					<span aria-hidden="true">
						<Icon name="clock" size={14} className="muted" />
					</span>
				) : null}
				{e.delivery?.kind === "dropped" ? (
					<span className="sum-nd" aria-hidden="true">
						not delivered
					</span>
				) : null}
				{/* the flag icon is decoration; the row's own tooltip and hidden text carry the meaning */}
				{e.flag ? (
					<span className="lflag" aria-hidden="true">
						<Icon name="flag" size={14} />
					</span>
				) : null}
			</span>
		</button>
	);
}

interface RowActionsProps extends PanelProps {
	e: LogEvent;
	/** The module you can correct, when this row belongs to its current attempt. */
	working?: ModView;
	/** This is the newest shown row of that module: the Correct button carries its label. */
	labelled: boolean;
}

/** `.lra`: the same interventions as the Modules view, on the rows where they naturally belong. */
function RowActions({ panel, ui, e, working, labelled }: RowActionsProps) {
	const ed = ui.s.editor;
	const expanded = (kind: EditorKind, id: ModuleId, row: string) => {
		const on = !!ed && ed.kind === kind && ed.id === id && ed.row === row;
		return {
			"aria-expanded": on,
			"aria-controls": on ? (kind === "redo" ? "redoPanel" : "edPanel") : undefined,
		};
	};
	const open = (kind: EditorKind, id: ModuleId, row: string, k: string) => () =>
		ui.openEditor(kind, id, { row, opener: k });
	const buttons: ReactNode[] = [];

	// Change Mk… on the latest plan row, for every module that has not started (while the agent is live); past
	// CHANGE_MENU_AT of them (a large goal tree), one menu of their ids and one Change… button
	if (e.kind === "plan" && e.current) {
		const changeable = panel.modules.filter((m) => m.canChange);
		if (changeable.length > CHANGE_MENU_AT) {
			buttons.push(<ChangeMenu key="change" ui={ui} row={e.id} mods={changeable} expanded={expanded} open={open} />);
		} else {
			for (const m of changeable) {
				const k = `la-${e.id}-${m.id}`;
				buttons.push(
					<button
						type="button"
						key={k}
						className="btn sm"
						data-k={k}
						data-tip={changeTip(m.id)}
						{...expanded("change", m.id, e.id)}
						onClick={open("change", m.id, e.id, k)}
					>
						<Icon name="edit" size={14} />
						Change {m.id}…
					</button>,
				);
			}
		}
	}

	// Correct on every row of the running attempt: labelled on its newest row, icon-only elsewhere
	if (working) {
		const k = `la-${e.id}`;
		const props = {
			"data-k": k,
			...expanded("correct", working.id, e.id),
			onClick: open("correct", working.id, e.id, k),
		};
		buttons.push(
			labelled ? (
				<button type="button" key="correct" className="btn sm" {...props}>
					<Icon name="note" size={14} />
					Correct {working.id}…
				</button>
			) : (
				<button
					type="button"
					key="correct"
					className="ib sm"
					aria-label={`Correct ${working.id}…`}
					data-tip={`Correct ${working.id}`}
					{...props}
				>
					<Icon name="note" size={16} />
				</button>
			),
		);
	}

	// Redo from Mk… on the start and finish rows of the attempt it would rewind (anchored to its start row)
	const target =
		(e.kind === "start" || e.kind === "finish") && e.current && e.moduleId ? panel.byId[e.moduleId] : undefined;
	if (target && target.primary === "redo") {
		const k = `la-${e.id}`;
		const row = defaultRow(panel, "redo", target.id);
		buttons.push(
			<button
				type="button"
				key="redo"
				className="btn sm dghost"
				data-k={k}
				{...expanded("redo", target.id, row)}
				onClick={open("redo", target.id, row, k)}
			>
				<Icon name="undo" size={14} />
				Redo from {target.id}…<span className="sr-only">, {e.kind} row</span>
			</button>,
		);
	}

	return <div className="lra">{buttons}</div>;
}

/** Past this many modules you can still change, the latest plan row offers one menu instead of a button each. */
const CHANGE_MENU_AT = 5;

/** A plan row's Change tooltip: the Log's Change edits a module's instructions (the Log has no goal repair). */
const changeTip = (id: ModuleId) => `Change ${id}’s instructions (used when it starts)`;

interface ChangeMenuProps {
	ui: Ui;
	/** The plan row it sits on (the editor opens under it). */
	row: string;
	/** The modules you can change, in plan order. */
	mods: ModView[];
	expanded: (kind: EditorKind, id: ModuleId, row: string) => { "aria-expanded": boolean; "aria-controls"?: string };
	open: (kind: EditorKind, id: ModuleId, row: string, k: string) => () => void;
}

/**
 * The latest plan row's Change for many modules: a native menu of their ids and one `Change…` button that opens
 * the chosen module's editor under the row. It shows what you picked while the editor now under the row was open
 * (so you can move on to another module from an open editor), else the module whose editor is open there
 * (opened here or from its card: a Change editor sits under the latest plan row), else the one you picked last,
 * else the first. A module that started meanwhile leaves the menu.
 */
function ChangeMenu({ ui, row, mods, expanded, open }: ChangeMenuProps) {
	/* your pick, with the module whose editor was open under the row when you made it */
	const [pick, setPick] = useState<{ id: ModuleId; at?: ModuleId }>();
	const ed = ui.s.editor;
	const editing = ed?.kind === "change" && ed.row === row ? ed.id : undefined;
	const listed = (x: ModuleId | undefined): x is ModuleId => !!x && mods.some((m) => m.id === x);
	const id = [pick?.at === editing ? pick?.id : undefined, editing, pick?.id].find(listed) ?? mods[0]?.id;
	if (!id) return null;
	const k = `la-${row}-change`;
	return (
		<>
			<select
				className="field"
				aria-label="Module to change"
				data-k={`ls-${row}`}
				value={id}
				onChange={(ev) => setPick({ id: ev.target.value, ...(editing ? { at: editing } : {}) })}
			>
				{mods.map((m) => (
					<option key={m.id} value={m.id}>
						{m.id}
					</option>
				))}
			</select>
			<button
				type="button"
				className="btn sm"
				data-k={k}
				data-tip={changeTip(id)}
				{...expanded("change", id, row)}
				onClick={open("change", id, row, k)}
			>
				<Icon name="edit" size={14} />
				Change…
			</button>
		</>
	);
}

/** Whether a row has anything to expand into (rows without details still toggle, as in the mockup). */
function hasDetail(panel: Panel, d: LogDetail): boolean {
	switch (d.kind) {
		case "none":
			return false;
		case "finish":
			return d.criteria.length > 0 || !!d.summary;
		case "versions":
			return !!panel.byId[d.moduleId];
		case "flags":
			return d.flags.length > 0;
		case "plan":
			return d.modules.length > 0 || !!d.tree;
		default:
			return true;
	}
}

/** `.lrd` content: the mockup's logDetail(), from the row's own event data. */
function RowDetail({ panel, detail: d }: { panel: Panel; detail: LogDetail }) {
	switch (d.kind) {
		case "act":
			return <StepDetail act={d.act} />;
		case "versions": {
			const m = panel.byId[d.moduleId];
			return m ? <VersionList mod={m} /> : null;
		}
		case "plan":
			return <PlanDetail modules={d.modules} lead={d.lead} tree={d.tree} />;
		case "start":
			// the instructions this attempt started with
			return (
				<TextDetail
					icon={byIcon(d.version.by)}
					head={`instructions v${d.version.v} · by ${byWords(d.version.by)}`}
					text={d.version.text}
				/>
			);
		case "finish": {
			const m = panel.byId[d.moduleId];
			// the agent's finish summary, or why the attempt ended without one, above its done-when results
			return (
				<>
					{d.summary ? (
						<TextDetail
							icon={d.closed ? "stop" : "say"}
							head={d.closed ? "not finished" : "agent’s summary"}
							text={d.summary}
						/>
					) : null}
					<CriteriaList criteria={d.criteria} tests={m?.attemptId === d.attemptId ? m.tests : undefined} />
				</>
			);
		}
		case "goal":
			return <GoalChangeDetail change={d.change} planning={d.planning} />;
		case "flags":
			return (
				<>
					{d.flags.map((f) => (
						<div key={f.id} className="flagbar" role="note">
							<Icon name="flag" size={16} />
							<span>{f.text}</span>
						</div>
					))}
				</>
			);
		case "text":
			return <TextDetail icon={d.icon} glyph={d.glyph} head={d.head} text={d.text} />;
		default:
			return null;
	}
}

/**
 * What a goal change you made did (the goal row's detail): each field you changed, before and after (a list
 * one item per line), then what runs again once the repair applied, or that it did not apply. Read-only, as
 * every Log detail: goal edit stays a Modules-only live control.
 */
function GoalChangeDetail({ change: c, planning }: { change: GoalChangeView; planning?: PlanningView[] }) {
	const target = goalTarget(c);
	return (
		<>
			{c.changed.length ? (
				c.changed.map((field) => (
					<div key={field} className="gchg">
						<TextDetail icon="target" head={`${FIELD_WORDS[field]} · before`} text={fieldText(c.before, field)} />
						<TextDetail icon="user" head={`${FIELD_WORDS[field]} · after`} text={fieldText(c.after, field)} />
					</div>
				))
			) : (
				<TextDetail
					icon="target"
					head={`${target} · after`}
					text={c.after ? fieldText(c.after, "goal") : "The trace does not record what changed."}
				/>
			)}
			{c.outcome === "applied" ? (
				<TextDetail
					icon="plan"
					head={`${c.planVersion ? `plan v${c.planVersion} · ` : ""}files are kept`}
					text={rerunWords(c.affected, c.dropped)}
				/>
			) : c.outcome === "failed" ? (
				<TextDetail
					glyph="failed"
					head="not applied · the previous plan stays"
					text={c.error ?? "The repair failed."}
				/>
			) : c.outcome === "stopped" ? (
				<TextDetail glyph="stopped" head="not applied" text="Stop cancelled the repair." />
			) : null}
			{/* the repair's planner runs (no row of their own, X6): what it checked, each answer, tokens and cost */}
			{planning?.map((p) => (
				<TextDetail
					key={p.seq}
					{...(p.glyph ? { glyph: p.glyph } : { icon: p.icon ?? "plan" })}
					head={`${p.text} · ${p.detail.head}`}
					text={p.detail.text}
				/>
			))}
		</>
	);
}

/**
 * The plan as proposed (its lead: the agent's reason, or the goal change you made; then id, title, deps,
 * goal, done-when, instructions of that version): the same plan text as the Modules view's overview. A plan
 * with a goal tree shows its modules in that tree, read-only (GoalNode); a plan recorded before trees keeps
 * the flat list.
 */
function PlanDetail({ modules, lead, tree }: { modules: PlanItem[]; lead?: PlanLead; tree?: PlanGoalView }) {
	const byId = new Map(modules.map((m) => [m.id, m]));
	// a module the tree has no leaf for still shows, after the tree
	const rest = tree ? modules.filter((m) => !tree.leaves.includes(m.id)) : modules;
	return (
		<>
			{lead ? (
				<TextDetail
					icon={lead.by === "you" ? "user" : "say"}
					head={lead.head}
					text={lead.text || `Re-planned ${lead.head}.`}
				/>
			) : null}
			{tree ? (
				<ol className="plan gtree" aria-label="Goal tree">
					<GoalNode node={tree} items={byId} />
				</ol>
			) : null}
			{rest.length ? (
				<ol className="plan">
					{rest.map((m) => (
						<li key={m.id}>
							<div className="ph">
								<i className="pb" aria-hidden="true" />
								<span className="cid" style={{ fontSize: 12 }}>
									{m.id}
								</span>
								<span>{m.title}</span>
								<Deps deps={m.deps} />
							</div>
							<div className="pg">
								<Purpose text={m.goal} />
								<Criteria m={m} />
							</div>
							<div className="pi">{m.text}</div>
						</li>
					))}
				</ol>
			) : null}
		</>
	);
}

/** A planned module's prerequisites, as a pill whose tooltip names them. */
function Deps({ deps }: { deps: ModuleId[] }) {
	return deps.length ? (
		<span className="pill" style={{ height: 22 }} {...tipImg(`Depends on ${joinAnd(deps)}`)}>
			<Icon name="link" size={12} />
			<span className="mono">{deps.join(" ")}</span>
		</span>
	) : null;
}

/** A `.pg` line that says what a module or goal is for. */
function Purpose({ text }: { text: string }) {
	return text ? (
		<span>
			<Icon name="target" size={12} />
			{text}
		</span>
	) : null;
}

/** A `.pg` fact line (`Done when: …`, `Inputs: …`), behind the plan's square bullet. */
function Fact({ children }: { children: ReactNode }) {
	return (
		<span>
			<i className="pb" aria-hidden="true" />
			{children}
		</span>
	);
}

/** A planned module's done-when criteria. */
function Criteria({ m }: { m: PlanItem }) {
	return (
		<>
			{m.criteria.map((c, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: criteria are positional and may repeat
				<Fact key={i}>Done when: {c}</Fact>
			))}
		</>
	);
}

/**
 * One goal of the plan row's tree and the goals under it, with no controls (goal edit is a Modules-only
 * live control, docs/design.md §6.3): its status glyph where the model gives one (PlanGoalView.status;
 * otherwise the plan's square bullet), id, goal, description and contract. A leaf leads with its
 * module as planned, as the flat list does (id, title, deps, purpose, done-when, instructions), and
 * adds its goal where that differs from the title. The same contract as the Modules view's goal card,
 * in the log's plan lines.
 */
function GoalNode({ node, items }: { node: PlanGoalView; items: Map<ModuleId, PlanItem> }) {
	const m = node.moduleId ? items.get(node.moduleId) : undefined;
	const status = node.status;
	// its status words as the Modules view says them (a module left open, or one a goal change set aside)
	const words = status && (node.statusLabel ?? STATUS_LABEL[status]);
	const label = words && (node.moduleId ? words : `${words}, rolled up from ${joinAnd(node.leaves)}`);
	// a leaf linked by module id may word its goal unlike the module's title: then both show
	const goal = m && node.goal.trim() !== m.title.trim() ? node.goal : "";
	// the card hides a leaf's description when it repeats the module's purpose; so does this
	const description = node.description.trim() && node.description.trim() !== m?.goal.trim() ? node.description : "";
	const contract = (
		[
			["Inputs", node.input],
			["Expected outputs", node.output],
		] as const
	).filter(([, values]) => values.length);
	return (
		<li>
			<div className="ph">
				{status && label ? (
					<span className="gst" {...tipImg(label)}>
						<Glyph status={status} size={16} />
					</span>
				) : (
					<span className="gst" aria-hidden="true">
						<i className="pb" />
					</span>
				)}
				<span className="cid" style={{ fontSize: 12 }}>
					{node.moduleId ?? node.id}
				</span>
				<span>{m?.title ?? node.goal}</span>
				{m ? <Deps deps={m.deps} /> : null}
			</div>
			{m || description || contract.length ? (
				<div className="pg">
					{/* a leaf: its module's purpose, its goal and description where they say more; a parent: its description */}
					{m ? (
						<>
							<Purpose text={m.goal} />
							{goal ? <Fact>Goal: {goal}</Fact> : null}
							{description ? <Fact>{description}</Fact> : null}
							<Criteria m={m} />
						</>
					) : (
						<Purpose text={description} />
					)}
					{contract.map(([head, values]) => (
						<Fact key={head}>
							{head}: {[...new Set(values)].join(", ")}
						</Fact>
					))}
				</div>
			) : null}
			{m?.text ? <div className="pi">{m.text}</div> : null}
			{node.children.length ? (
				<ol className="plan">
					{node.children.map((child) => (
						<GoalNode key={child.id} node={child} items={items} />
					))}
				</ol>
			) : null}
		</li>
	);
}

// ---- end summary -------------------------------------------------------------------------------

/** One end-summary row: the log row's cells (time, tag, icon or glyph, one line, badges) and an optional detail. */
interface SumRowData {
	/**
	 * Row id for the expanded state (`lexp`) and focus (`lr-<id>`) of a row with a detail: `sum:…`, never
	 * a trace row's id. (A row without one is no control, so it is never expanded, current or focused.)
	 */
	id: string;
	t: string;
	mod: string;
	icon?: IconName;
	glyph?: GlyphStatus;
	text: string;
	/** What the row's line shows, when it is more than `text` (the outcome's parts). */
	line?: ReactNode;
	/**
	 * A row button's accessible name, when its cells alone would not read well (it says `flagged`
	 * itself). A row that is no control reads its visible cells instead, then `srExtra`.
	 */
	label?: string;
	/** What a row that is no control says after its line, for screen readers only: the facts its badges draw. */
	srExtra?: string;
	/** Badges whose facts `label` and `srExtra` say in words are hidden from screen readers where they are made. */
	badges?: ReactNode;
	/** What the row expands into, if anything: only a row with a detail is a button (SumRow). */
	detail?: ReactNode;
	flags?: string[];
	/** A module, file or audit row: its module's events are one filter away (the log's way down into its steps). */
	filter?: string;
	/** A flag row: the flagged events are one filter away. */
	flag?: Flag;
	/** A goal's header row in the Modules group (a hierarchical plan): the goal's modules follow it. */
	head?: boolean;
	/** A top-level leaf's row after another goal's modules: a goal of its own, set apart as a header row is. */
	gap?: boolean;
}

/**
 * The end of the run, in the log's own rows, with the same facts as the Modules view's summary card:
 * the outcome line and one row per module (its outcome in words, the criteria marks, tests, attempts
 * and your interventions as badges; it expands into its done-when results), grouped under a header row per
 * top-level goal in a hierarchical plan (summaryRows, as the card groups them), every intervention in time
 * order (expanding into your note), the recorded dependencies the plan did not declare, the flags and
 * what the audit found, and the whole-run files. A module, file or audit row filters the log down to
 * its events; a flag row to the flagged ones.
 */
function LogSummary({ panel, ui, summary }: { panel: Panel; ui: Ui; summary: SummaryView }) {
	const end: GlyphStatus = summary.status === "aborted" ? "stopped" : summary.status === "error" ? "failed" : "end";
	const outcome: SumRowData = {
		id: "sum:out",
		t: summary.runClock,
		mod: "run",
		glyph: end,
		text: summary.outcome,
		line: <OutcomeParts parts={summary.outcomeParts} />,
	};
	const moduleRow = (m: SummaryModule): SumRowData => {
		const card = panel.byId[m.id];
		return {
			id: `sum:m:${m.id}`,
			t: m.end ?? "",
			mod: m.id,
			glyph: m.status,
			text: `${m.title} · ${m.words}`,
			label: [`${m.end ? `${m.end}, ` : ""}${m.label}`, m.desc].filter(Boolean).join(". "),
			srExtra: m.desc ? `. ${m.desc}` : undefined,
			// attempts and your interventions first, so the criteria and the tests (right-aligned) keep one
			// column down the modules; `desc` says them all
			badges: (
				<>
					{m.attempts > 1 ? (
						<span className="mono sum-att" aria-hidden="true">
							{m.attempts} attempts
						</span>
					) : null}
					{m.interventions ? (
						<span className="sum-by" aria-hidden="true">
							<Icon name="user" size={12} />
							<span className="mono">{m.interventions}</span>
						</span>
					) : null}
					<CriteriaFacts criteria={m.criteria} />
					{m.tests ? <Pips pass={m.tests.pass} fail={m.tests.fail} decorative /> : null}
				</>
			),
			detail:
				card?.criteria.length && m.outcome !== "replaced" && m.outcome !== "rerun" && m.outcome !== "set_aside" ? (
					<CriteriaList criteria={card.criteria} tests={card.tests} />
				) : undefined,
			flags: card?.flags.map((f) => f.text),
			filter: m.id,
		};
	};
	// a hierarchical plan's modules goal by goal (tree order), each goal with goals under it led by a header row:
	// its roll-up, title and how many of its modules finished; nothing to expand or filter (its modules' rows have it)
	const rows = summaryRows(summary);
	const modules = rows.map(
		(r, i): SumRowData =>
			r.kind === "module"
				? { ...moduleRow(r.module), ...(startsLeafGoal(rows, i) ? { gap: true } : {}) }
				: {
						id: `sum:g:${r.goal.id}`,
						t: "",
						mod: r.goal.id,
						glyph: r.goal.status,
						text: `${r.goal.title} · ${r.goal.finished} of ${plural(r.goal.total, "module")} finished`,
						srExtra: `, ${r.goal.statusLabel}`,
						head: true,
					},
	);
	const interventions = summary.interventions.map((iv): SumRowData => {
		// a note's fate when it is more than delivered as usual: never delivered (and why), or carried into a prompt
		const fate = iv.undelivered ? (iv.undeliveredWhy ?? "Not delivered") : iv.delivery?.words;
		return {
			id: `sum:i:${iv.id}`,
			t: iv.t,
			mod: iv.moduleId ?? iv.goalId ?? "run",
			icon: iv.icon,
			text: interventionText(iv),
			srExtra: fate && !iv.note ? `, ${fate.toLowerCase()}` : undefined,
			/* a row with no note is no control: its srExtra says the fate, so the chip is hidden from screen readers */
			badges: iv.undelivered ? (
				<span className="sum-nd" data-tip={fate} aria-hidden={iv.note ? undefined : true}>
					not delivered
				</span>
			) : null,
			detail: iv.note ? (
				<TextDetail icon="user" head={`${iv.what} · by you${fate ? ` · ${fate}` : ""}`} text={iv.note} />
			) : undefined,
		};
	});
	const deps = summary.dependencies.map(
		(d): SumRowData => ({
			id: `sum:d:${d.from}:${d.to}`,
			t: "",
			mod: d.to,
			icon: "link",
			text: `${d.from} → ${d.to}${d.via ? ` via ${d.via}` : ""} · ${d.implied ? dependencyNote(d) : "recorded, not declared"}`,
			// the arrow between the two modules reads as "to"
			line: (
				<>
					{d.from} <span aria-hidden="true">→</span>
					<span className="sr-only">to</span> {d.to}
					{d.via ? ` via ${d.via}` : ""} · {d.implied ? dependencyNote(d) : "recorded, not declared"}
				</>
			),
		}),
	);
	if (deps.length) {
		deps.push({
			id: "sum:d:declared",
			t: "",
			mod: "plan",
			icon: "plan",
			text: summary.declared.length
				? `Declared in the plan: ${summary.declared.map(([a, b]) => `${a} → ${b}`).join(" · ")}`
				: "The plan declared no dependencies",
		});
	}
	const findings = auditRows(panel, summary);
	const files = summary.files.map((f): SumRowData => {
		const last = f.by.at(-1) ?? PRE;
		const by = f.by.map((b) => (b === PRE ? panel.pre.title : b));
		return {
			id: `sum:f:${f.path}`,
			t: "",
			mod: last,
			icon: "file",
			text: f.path,
			srExtra: `, +${f.add} −${f.del} lines, changed by ${joinAnd(by)}`,
			badges: (
				<>
					{f.by.length > 1
						? f.by.slice(0, -1).map((b) => (
								<span key={b} className="tag" aria-hidden="true">
									{b}
								</span>
							))
						: null}
					<DiffBar add={f.add} del={f.del} nums="align" decorative />
				</>
			),
			filter: last,
		};
	});
	const flagCount = summary.flags.length;
	const findingsHead = flagCount ? (findings.length > flagCount ? "Flags and audit" : "Flags") : "Audit";
	return (
		<section className="lsum" aria-labelledby="lsumH">
			<header className="ch lsum-h">
				<Glyph status={end} size={24} />
				<h2 id="lsumH" tabIndex={-1} data-k="lsum">
					Run summary
				</h2>
				{end === "end" ? null : <span className="sr-only">, {end === "stopped" ? "stopped" : "failed"}</span>}
			</header>
			<ol className="ll" aria-label="Outcome">
				<SumRow r={outcome} ui={ui} />
			</ol>
			{modules.length ? <SumGroup id="lsumMods" head="Modules" rows={modules} ui={ui} /> : null}
			<SumGroup
				id="lsumIv"
				head="Interventions"
				count={interventions.length}
				rows={interventions}
				empty={
					<li className="lempty">
						<Icon name="user" size={16} />
						<span>No interventions</span>
					</li>
				}
				ui={ui}
			/>
			{deps.length ? <SumGroup id="lsumDep" head="Dependencies" rows={deps} ui={ui} /> : null}
			{findings.length ? (
				<SumGroup id="lsumFlag" head={findingsHead} count={flagCount || undefined} rows={findings} ui={ui} />
			) : null}
			{files.length ? <SumGroup id="lsumFiles" head="Files" count={files.length} rows={files} ui={ui} /> : null}
		</section>
	);
}

/** One group of the end summary: its heading (and count), then its rows in a `.ll` list. */
function SumGroup({
	id,
	head,
	count,
	rows,
	empty,
	ui,
}: {
	id: string;
	head: string;
	count?: number;
	rows: SumRowData[];
	empty?: ReactNode;
	ui: Ui;
}) {
	return (
		<>
			<h3 className="lab" id={id}>
				{head}
				{count ? <span className="mono">{count}</span> : null}
			</h3>
			<ol className="ll" aria-labelledby={id}>
				{rows.length ? rows.map((r) => <SumRow key={r.id} r={r} ui={ui} />) : empty}
			</ol>
		</>
	);
}

/**
 * The flags and the audit's findings as end-summary rows (the card's SummaryFoot): each flag (a row
 * action shows the flagged events), actions outside modules after the plan, changes a command made,
 * actions missing from the trace.
 */
function auditRows(panel: Panel, summary: SummaryView): SumRowData[] {
	const rows: SumRowData[] = summary.flags.map((f) => ({
		id: `sum:fl:${f.id}`,
		t: "",
		mod: f.moduleId ?? "run",
		icon: "flag",
		text: f.text,
		flag: f,
	}));
	// a call the module gate refused did not run: it is counted apart (T5)
	const outside = panel.pre.actions.filter((a) => a.where && a.where !== "before plan" && !a.blocked).length;
	if (outside) {
		rows.push({
			id: "sum:a:outside",
			t: "",
			mod: PRE,
			glyph: "pre",
			text: `${plural(outside, "action")} outside modules`,
			filter: PRE,
		});
	}
	const blocked = summary.blocked ?? [];
	if (blocked.length) {
		const n = blocked.length;
		rows.push({
			id: "sum:a:blocked",
			t: "",
			mod: "run",
			icon: "x",
			text: `${n} ${n === 1 ? "blocked call" : "blocked calls"}`,
			detail: (
				<TextDetail
					icon="x"
					head="audit · refused by the module gate (not run)"
					text={blocked.map((b) => `${b.t}  ${b.tool} ${b.target} · ${b.why}`).join("\n")}
				/>
			),
		});
	}
	const audit = summary.audit;
	if (audit?.unattributed.length) {
		const n = audit.unattributed.length;
		rows.push({
			id: "sum:a:unattributed",
			t: "",
			mod: "run",
			icon: "term",
			text: `${n} ${n === 1 ? "unattributed change" : "unattributed changes"}`,
			detail: (
				<TextDetail
					icon="term"
					head="audit · changed by a command"
					text={audit.unattributed.map((c) => `${c.path}${c.attemptId ? ` (${c.attemptId})` : ""}`).join("\n")}
				/>
			),
		});
	}
	if (audit?.missing) {
		rows.push({
			id: "sum:a:missing",
			t: "",
			mod: "run",
			icon: "x",
			text: `${plural(audit.missing, "action")} missing from the trace`,
		});
	}
	return rows;
}

/**
 * `li.lr` of the end summary, drawn like a trace row (RowButton). A row with a detail is a button that
 * expands it the same way (`lexp`, `cur`, focus on `lr-<id>`), named by `label` when it has one. A row
 * with nothing to expand is no control: the same cells in `div.lrb.lrs`, with no `data-k`, so nothing
 * asks to focus or toggle it and Tab goes straight to its actions. It reads its visible cells, then
 * `srExtra` (never `label`), so a screen reader finds the text where it is drawn. A flagged one keeps
 * its tooltip on hover, and its flag mark, an image named `Flagged: …`, takes keyboard focus to show
 * the same tip.
 */
function SumRow({ r, ui }: { r: SumRowData; ui: Ui }) {
	const flagged = !!r.flags?.length;
	const tip = flagged ? r.flags?.join(" · ") : undefined;
	const open = !!r.detail && ui.s.lexp === r.id;
	const cur = !!r.detail && ui.s.lcur === r.id;
	const cls = ["lr", open ? "open" : "", cur ? "cur" : "", r.head ? "lgoal" : "", r.gap ? "lgs" : ""]
		.filter(Boolean)
		.join(" ");
	return (
		<li className={cls}>
			<div className="lrh">
				{r.detail ? (
					<button
						type="button"
						className="lrb"
						data-k={`lr-${r.id}`}
						aria-expanded={open}
						aria-label={r.label}
						data-tip={tip}
						onClick={() => ui.toggleRow(r.id)}
					>
						<SumCells r={r} said={flagged ? ", flagged" : undefined} flag={flagged ? <FlagMark /> : null} />
					</button>
				) : (
					<div className="lrb lrs" data-tip={tip}>
						<SumCells
							r={r}
							said={r.srExtra}
							flag={flagged ? <FlagMark tip={tip} label={`Flagged: ${r.flags?.join("; ")}`} /> : null}
						/>
					</div>
				)}
				<div className="lra">
					{r.filter ? (
						<button
							type="button"
							className="btn sm"
							data-k={`la-${r.id}`}
							data-tip={`Only ${r.filter}’s events in the log (the module filter)`}
							onClick={() => ui.lfMod(r.filter as string)}
						>
							<Icon name="search" size={14} />
							Show {r.filter} events
						</button>
					) : r.flag ? (
						<button
							type="button"
							className="btn sm"
							data-k={`la-${r.id}`}
							data-tip="Only flagged events in the log (the Flagged filter)"
							onClick={() => ui.flagGo(r.flag as Flag)}
						>
							<Icon name="flag" size={14} />
							Show flagged events
						</button>
					) : null}
				</div>
			</div>
			{open ? <div className="lrd">{r.detail}</div> : null}
		</li>
	);
}

/**
 * The cells of an end-summary row (time, tag, icon or glyph, one line, badges, then the flag mark), the
 * grid `.lrb` lays out in either element. `said`: hidden text read after the line (the glyph and icons
 * are decoration).
 */
function SumCells({ r, said, flag }: { r: SumRowData; said?: string; flag: ReactNode }) {
	return (
		<>
			<span className="tm">{r.t}</span>
			<span className="tag">{r.mod}</span>
			{r.glyph ? (
				<Glyph status={r.glyph} size={16} />
			) : (
				<Icon name={r.icon ?? "list"} className={r.flag ? "ic fl" : "ic"} />
			)}
			<span className="sm2">
				{r.line ?? r.text}
				{said ? <span className="sr-only">{said}</span> : null}
			</span>
			<span className="bdg">
				{r.badges}
				{flag}
			</span>
		</>
	);
}

/**
 * A row's flag mark. In a row button it is decoration: the button's tooltip and name carry the flags.
 * In a row that is no control it is what says the row is flagged, and what keyboard focus can reach:
 * an image named by the flags, showing the row's tooltip on focus as on hover (tipImg).
 */
function FlagMark({ tip, label }: { tip?: string; label?: string }) {
	return (
		<span className="lflag" {...(tip && label ? tipImg(label, tip) : { "aria-hidden": true })}>
			<Icon name="flag" size={14} />
		</span>
	);
}

/** Whether the page is scrolled to its end. */
function atPageEnd(): boolean {
	const root = document.documentElement;
	return window.scrollY + window.innerHeight >= root.scrollHeight - 8;
}

/**
 * The log opens at its newest row while the agent is live (once the server confirms it holds the
 * agent; a run that had ended when it loaded opens at the top), then follows new rows as long as you
 * stay at the end, also to the end summary when the run ends while you follow it. Never while an editor
 * is open: it would scroll away from what you type.
 */
function useTail(panel: Panel, editing: boolean): void {
	const atEnd = useRef(true);
	const seen = useRef(0);
	const opened = useRef(false);
	const wasLive = useRef(false);
	useEffect(() => {
		const onScroll = () => {
			atEnd.current = atPageEnd();
		};
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, []);
	useLayoutEffect(() => {
		const rows = panel.events.length;
		const grew = rows > seen.current;
		seen.current = rows;
		let tail = false;
		if (!opened.current) {
			// the trace says the run is going on (isLive), but the control state may not have arrived yet
			const going = panel.status === "running" || panel.status === "paused";
			if (panel.live) {
				tail = true;
				opened.current = true;
			} else if (rows > 0 && !going) opened.current = true;
		} else tail = grew && atEnd.current && (panel.live || (wasLive.current && !!panel.summary));
		wasLive.current = panel.live;
		if (tail && !editing) window.scrollTo(0, document.documentElement.scrollHeight);
		atEnd.current = atPageEnd();
	});
}
