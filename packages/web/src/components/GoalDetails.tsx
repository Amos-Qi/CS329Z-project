import type { GoalEdit, PlanGoalNode } from "@vcm/protocol";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { CHANGE_TAG, changeCount, changeCountText, NO_BREAK } from "../model/goal-change.ts";
import { goalChangeCost, goalLeaves, goalTrail } from "../model/goal-navigation.ts";
import type { Panel } from "../model/panel.ts";
import type { PanelProps } from "../state/ui.ts";
import { Icon } from "../ui/icons.tsx";
import { CodePresentation } from "../ui/primitives.tsx";

/**
 * The selected goal's contract and an expandable folder navigator, shared by parents and leaves.
 */
export function GoalDetails({ panel, ui, node }: PanelProps & { node: PlanGoalNode }) {
	const code = useContext(CodePresentation);
	const overview = panel.overview;
	const [edit, setEdit] = useState<GoalEdit | null>(null);
	const [requested, setRequested] = useState(false);
	const original = useRef<GoalEdit | null>(null);
	// the plan is being revised (or a redo set up): goals cannot be changed until it is done
	const busy = panel.busy || !!panel.revising;
	const wasBusy = useRef(false);
	// the server refused a request (ui.serverError): a goal change it refused before it turned busy is not pending
	const errorSeq = ui.s.errorSeq;
	const seenErrors = useRef(errorSeq);
	useEffect(() => {
		if (seenErrors.current === errorSeq) return;
		seenErrors.current = errorSeq;
		setRequested(false);
	}, [errorSeq]);
	useEffect(() => {
		if (requested && edit && overview && overview.version !== edit.planVersion) {
			const current = goalTrail(overview.tree, edit.nodeId)?.at(-1);
			const changed = (["goal", "description", "input", "output"] as const).filter(
				(key) => JSON.stringify(edit[key]) !== JSON.stringify(original.current?.[key]),
			);
			if (
				current &&
				changed.length &&
				changed.every((key) => JSON.stringify(current[key]) === JSON.stringify(edit[key]))
			) {
				setEdit(null);
				setRequested(false);
			}
		}
		if (wasBusy.current && !busy) setRequested(false);
		wasBusy.current = busy;
	}, [requested, edit, overview, busy]);
	if (!overview) return null;
	const canEdit = panel.live && !busy;
	// the latest change of yours to this goal that the repair applied (a failed or stopped one changed nothing),
	// and whether the plan shown still has it (a later re-plan, or a redo that restored an earlier plan, may not)
	const changed = panel.goalChanges.findLast((c) => c.nodeId === node.id && c.outcome === "applied");
	const after = changed?.after;
	const holds = !after || !!changed?.changed.every((f) => JSON.stringify(node[f]) === JSON.stringify(after[f]));
	// the tree's root is the user's request, whatever its id (as goalChangeCost decides it)
	const editsRoot = edit?.nodeId === overview.tree.id;
	const isRoot = node.id === overview.tree.id;
	// a leaf is named by its module, as its card's title and the Log's goal tree name it; a parent by its goal id
	const named = node.moduleId ?? node.id;
	// a leaf whose card already offers its primary ("Change instructions…") steps back to a plain button: the
	// goal change is the larger, slower edit (a re-plan); a parent goal's card has nothing else to offer
	const quiet = !!node.moduleId && !!panel.byId[node.moduleId]?.primary;
	const beginEdit = (node: PlanGoalNode) => {
		setRequested(false);
		const initial: GoalEdit = {
			planVersion: overview.version,
			nodeId: node.id,
			goal: node.goal,
			description: node.description,
			input: [...node.input],
			output: [...node.output],
		};
		original.current = initial;
		setEdit(initial);
	};
	const parent = goalTrail(overview.tree, node.id)?.at(-2);

	return (
		<section className="goal-details" aria-label={`Details of ${node.id}`}>
			{parent ? (
				<nav className="goal-breadcrumbs" aria-label="Parent goal">
					<button type="button" className="btn" data-tip={parent.goal} onClick={() => ui.openGoal(parent.id)}>
						Parent: {parent.id === overview.tree.id ? "Root" : (parent.moduleId ?? parent.id)}
					</button>
				</nav>
			) : null}
			<div className="goal-detail-head">
				<h3 className="lab">Goal contract</h3>
				{/* its visible words are its name (the card's own primary changes a module's instructions) */}
				{canEdit ? (
					<button
						type="button"
						className={quiet ? "btn" : "btn primary"}
						data-k="goal-change"
						onClick={() => beginEdit(node)}
					>
						<Icon name="edit" size={16} />
						{isRoot ? "Change request…" : `Change goal ${named}…`}
					</button>
				) : null}
			</div>
			{changed ? (
				<p className="when goal-changed">
					<Icon name="user" size={14} />
					<span>
						Changed by you at <span className="mono">{changed.t}</span>
						{changed.planVersion ? ` · plan v${changed.planVersion}` : ""}
						{holds ? "" : " · no longer in the current plan"}
					</span>
				</p>
			) : null}
			{node.description ? (
				<div className="goal-description">
					<Markdown components={code?.markdown}>{node.description}</Markdown>
				</div>
			) : null}
			<dl className="goal-contract">
				{(
					[
						["Inputs", node.input],
						["Expected outputs", node.output],
					] as const
				).map(([label, values]) => (
					<div key={label}>
						<dt className="lab">{label}</dt>
						<dd>
							{values.length ? (
								<ul>
									{[...new Set(values)].map((value) => (
										<li key={value}>{value}</li>
									))}
								</ul>
							) : (
								"None specified"
							)}
						</dd>
					</div>
				))}
			</dl>
			{edit ? (
				<GoalEditor
					key={edit.nodeId}
					edit={edit}
					root={editsRoot}
					cost={goalChangeCost(panel, edit.nodeId)}
					disabled={!canEdit}
					stale={edit.planVersion !== overview.version}
					requested={requested}
					onChange={(next) => {
						setRequested(false);
						setEdit(next);
					}}
					onClose={() => setEdit(null)}
					onSave={() => {
						const opened = original.current ?? edit;
						const goal = edit.goal.trim();
						const lines = (values: string[]) => values.map((line) => line.trim()).filter(Boolean);
						// only the ends are trimmed (a prompt keeps its paragraphs); a goal that differs from the one
						// you opened only there goes back as it was, so it does not count as a change
						const nextGoal = goal === opened.goal.trim() ? opened.goal : goal;
						// the root's inputs and expected outputs are not editable: its original arrays go back, except
						// the planner's own shape, whose one input is the request itself: that input follows a new request
						// (else the old prompt would stay the root's input under the new one)
						const promptInput =
							opened.input.length === 1 && opened.input[0] === opened.goal && nextGoal !== opened.goal;
						const next = {
							...edit,
							goal: nextGoal,
							input: editsRoot ? (promptInput ? [nextGoal] : opened.input) : lines(edit.input),
							output: editsRoot ? opened.output : lines(edit.output),
						};
						const current = goalTrail(overview.tree, next.nodeId)?.at(-1);
						if (
							current &&
							JSON.stringify([current.goal, current.description, current.input, current.output]) ===
								JSON.stringify([next.goal, next.description, next.input, next.output])
						) {
							setEdit(null);
							return;
						}
						if (ui.changeGoal(next)) {
							setEdit(next);
							setRequested(true);
						}
					}}
				/>
			) : null}
			<GoalFolders panel={panel} ui={ui} node={node} />
		</section>
	);
}

/**
 * After a goal repair, what it did to a goal of the folders, as the overview tags it: a module's mark (`new`,
 * `changed`, `runs again`), a parent's count over its leaves (`2 changed · 1 new`); none once each has run since.
 */
function changeTag(panel: Panel, node: PlanGoalNode): string | undefined {
	const marks = panel.overview?.changes?.marks;
	if (!marks) return undefined;
	if (node.moduleId) {
		const mark = marks[node.moduleId];
		return mark ? CHANGE_TAG[mark].replaceAll(" ", NO_BREAK) : undefined;
	}
	const count = changeCount(goalLeaves(node).map((id) => ({ change: marks[id] })));
	return count ? changeCountText(count, NO_BREAK) : undefined;
}

/** Keep the top-level branch visible as selection moves down its folder hierarchy. */
export function GoalFolders({ panel, ui, node }: PanelProps & { node: PlanGoalNode }) {
	const root = panel.overview?.tree;
	const trail = root ? goalTrail(root, node.id) : undefined;
	const anchor = node.id === root?.id ? root : trail?.[1];
	if (!anchor?.children.length) return null;
	const expanded = new Set(ui.s.goalPath);
	function folder(child: PlanGoalNode) {
		const open = expanded.has(child.id);
		const selected = ui.s.sel === (child.moduleId ?? child.id);
		const tag = changeTag(panel, child);
		return (
			<li key={child.id}>
				<div className="goal-folder-row">
					{child.children.length ? (
						<button
							type="button"
							className="ib sm"
							aria-label={`${open ? "Collapse" : "Expand"} ${child.id}`}
							aria-expanded={open}
							aria-controls={`goal-children-${child.id}`}
							onClick={() => ui.toggleGoal(child.id)}
						>
							<Icon name={open ? "chevd" : "chevr"} size={14} />
						</button>
					) : (
						<span className="goal-folder-spacer" />
					)}
					<button
						type="button"
						className="goal-folder-select"
						data-k={`goal-${child.id}`}
						aria-current={selected ? "true" : undefined}
						onClick={() => ui.openGoal(child.id)}
					>
						{/* a tag takes room from the title, never from the id; it wraps only between its parts (base.css) */}
						<span className="cid">{child.id}</span>
						<span>{child.goal}</span>
						{tag ? (
							<span className="tag">
								{tag}
								<span className="sr-only"> after your goal change</span>
							</span>
						) : null}
					</button>
				</div>
				{child.children.length && open ? <ul id={`goal-children-${child.id}`}>{child.children.map(folder)}</ul> : null}
			</li>
		);
	}
	const open = expanded.has(anchor.id);
	return (
		<section className="goal-folders" aria-label={`Submodules of ${anchor.id}`}>
			<button
				type="button"
				className="goal-folder-heading"
				aria-expanded={open}
				aria-controls={`goal-children-${anchor.id}`}
				onClick={() => ui.toggleGoal(anchor.id)}
			>
				<Icon name={open ? "chevd" : "chevr"} size={16} />
				Submodules of {anchor.id === "root" ? "root" : anchor.id} ({anchor.children.length})
			</button>
			{open ? <ul id={`goal-children-${anchor.id}`}>{anchor.children.map(folder)}</ul> : null}
		</section>
	);
}

/**
 * Rows for the Goal field before it is laid out: one per line, a long line counted as it wraps (about 64
 * characters a row), 1 to 8. Once laid out, the field grows to what its width really needs (still at most 8).
 */
function goalRows(goal: string): number {
	const rows = goal.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 64)), 0);
	return Math.min(8, Math.max(1, rows));
}

/**
 * The goal's contract as a form. The Goal is a textarea, so a real prompt keeps its paragraphs (Enter is a
 * new line; Ctrl/Cmd+Enter saves). The root is the request itself: its inputs and expected outputs are not
 * editable (the contract above shows them) and go back unchanged.
 */
export function GoalEditor({
	edit,
	root,
	cost,
	disabled,
	stale,
	requested,
	onChange,
	onSave,
	onClose,
}: {
	edit: GoalEdit;
	/** The goal is the plan's root, the user's request: its inputs and expected outputs are not editable. */
	root: boolean;
	/** What saving re-plans and re-runs, in a sentence or two (goalChangeCost). */
	cost: string;
	disabled: boolean;
	stale: boolean;
	requested: boolean;
	onChange(edit: GoalEdit): void;
	onSave(): void;
	onClose(): void;
}) {
	const title = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		title.current?.focus();
	}, []);
	useLayoutEffect(() => {
		const field = title.current;
		if (!field) return;
		field.rows = goalRows(edit.goal);
		while (field.rows < 8 && field.scrollHeight > field.clientHeight) field.rows++;
	}, [edit.goal]);
	const blocked = disabled || stale || !edit.goal.trim();
	return (
		<form
			className="ov-goal-editor ed"
			id="goalEditor"
			aria-labelledby="goalEdH"
			onSubmit={(event) => {
				event.preventDefault();
				onSave();
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.stopPropagation();
					onClose();
				} else if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
					event.preventDefault();
					// a held key repeats: only its first press saves (the run turns busy a moment later)
					if (!blocked && !event.repeat) onSave();
				}
			}}
		>
			<div className="lab" id="goalEdH">
				<Icon name="edit" size={14} />
				Change goal <span className="mono">{edit.nodeId}</span>
			</div>
			<div>
				<label className="lab" htmlFor="goalTitle">
					Goal
				</label>
				<textarea
					className="field"
					id="goalTitle"
					ref={title}
					rows={goalRows(edit.goal)}
					value={edit.goal}
					disabled={disabled}
					aria-describedby="goalCost"
					onChange={(event) => onChange({ ...edit, goal: event.target.value })}
				/>
			</div>
			<div>
				<label className="lab" htmlFor="goalDescription">
					Description / instructions
				</label>
				<textarea
					className="field"
					id="goalDescription"
					rows={3}
					value={edit.description}
					disabled={disabled}
					onChange={(event) => onChange({ ...edit, description: event.target.value })}
				/>
			</div>
			{root ? (
				<p className="goal-status">The request's inputs and expected outputs stay as they are.</p>
			) : (
				<>
					<div>
						<label className="lab" htmlFor="goalInput">
							Inputs (one per line)
						</label>
						<textarea
							className="field"
							id="goalInput"
							rows={2}
							value={edit.input.join("\n")}
							disabled={disabled}
							onChange={(event) => onChange({ ...edit, input: event.target.value.split("\n") })}
						/>
					</div>
					<div>
						<label className="lab" htmlFor="goalOutput">
							Expected outputs (one per line)
						</label>
						<textarea
							className="field"
							id="goalOutput"
							rows={2}
							value={edit.output.join("\n")}
							disabled={disabled}
							onChange={(event) => onChange({ ...edit, output: event.target.value.split("\n") })}
						/>
					</div>
				</>
			)}
			<div className="when" id="goalCost">
				<Icon name="clock" size={14} />
				<span>{`${cost} Ctrl+Enter saves.`}</span>
			</div>
			{stale ? (
				<p className="goal-alert" role="alert">
					<Icon name="flag" size={14} />
					The plan changed. Reopen this goal before saving.
				</p>
			) : requested ? (
				<p className="goal-status" role="status">
					Goal revision requested. Your draft stays here until the updated plan arrives.
				</p>
			) : null}
			<div className="row">
				<button type="button" className="btn" onClick={onClose}>
					{requested ? "Close" : "Cancel"}
				</button>
				<button type="submit" className="btn primary" disabled={blocked} aria-keyshortcuts="Control+Enter Meta+Enter">
					Save goal and repair related work
				</button>
			</div>
		</form>
	);
}
