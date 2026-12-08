/**
 * The workflow column (the Metro line, the plan overview and the card) and optional workflow visuals
 * beside it: tabs for the 3D tree and completed run's module map. One toggle opens and closes the pane, so
 * focus stays on it. In the DOM the pane comes right after the toggle and before the column's content,
 * so Tab reaches it next; on a wide screen CSS grid puts it in a resizable right-hand column, on a narrow
 * or short one it sits in the flow under the toggle. Study mode never offers it (docs/design.md §6.3).
 */
import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import type { PanelProps } from "../state/ui.ts";
import { Icon } from "../ui/icons.tsx";
import { reducedMotion } from "../ui/motion.ts";
import { SummaryMap } from "./SummaryMap.tsx";
import { WorkflowTree3D } from "./WorkflowTree3D.tsx";

const DIVIDER = 12;
const DEFAULT_LEFT = 55;
/** Bounds of the workflow column, in percent of the split's width: the column keeps a phone's width
 * (400px, where its cards take their narrow layouts), the pane 300px. */
const rangeFor = (width: number) => {
	const available = Math.max(1, width - DIVIDER);
	return available >= 700
		? { min: (400 / available) * 100, max: ((available - 300) / available) * 100 }
		: { min: 30, max: 70 };
};
const clamp = (value: number, width: number) => {
	const { min, max } = rangeFor(width);
	return Math.max(min, Math.min(max, value));
};

/** Props of WorkflowSplitView: the panel, the Metro line as `header` and the column's content as children. */
export interface WorkflowSplitViewProps extends PanelProps {
	header?: ReactNode;
	children?: ReactNode;
	/** Study mode: the 3D view is not offered at all. */
	study?: boolean;
}

export function WorkflowSplitView({ panel, ui, header, children, study = false }: WorkflowSplitViewProps) {
	const [open, setOpen] = useState(false);
	const [visual, setVisual] = useState<"tree" | "map">("tree");
	const [left, setLeft] = useState(DEFAULT_LEFT);
	const [width, setWidth] = useState(1200);
	const [dragging, setDragging] = useState(false);
	const container = useRef<HTMLDivElement>(null);
	const toggle = useRef<HTMLButtonElement>(null);
	const pane = useRef<HTMLDivElement>(null);
	const activePointer = useRef<number | null>(null);
	// the tree needs a plan; scrubbing back before it closes the pane for good, so it never reopens unasked
	const offered = !study && !!panel.overview;
	const visible = open && offered;
	const bounds = rangeFor(width);
	useEffect(() => {
		if (!offered) setOpen(false);
	}, [offered]);
	useEffect(() => {
		const element = container.current;
		if (!element) return;
		const resize = () => {
			const next = element.getBoundingClientRect().width || window.innerWidth;
			setWidth(next);
			setLeft((previous) => clamp(previous, next));
		};
		resize();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
		observer?.observe(element);
		window.addEventListener("resize", resize);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", resize);
		};
	}, []);
	useEffect(() => {
		const element = pane.current;
		if (!visible || !element) return;
		// in the flow (a narrow or short screen) the pane opens under the toggle: the page moves up so as
		// much of it as fits shows above the harness bar, but never so far that the toggle (which keeps
		// focus) goes under the Now bar. The renderer loads after the pane opens, so this follows the
		// pane's size for a moment
		const reveal = () => {
			if (getComputedStyle(element).position === "sticky") return;
			const now = document.getElementById("now");
			const top = (now && getComputedStyle(now).position === "sticky" ? now.offsetHeight : 0) + 8;
			const harness = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--harness-h"));
			const bottom = window.innerHeight - (harness || 0) - 8;
			const by = Math.min(
				element.getBoundingClientRect().bottom - bottom,
				(toggle.current?.getBoundingClientRect().top ?? top) - top,
			);
			if (by > 1) window.scrollBy({ top: by, behavior: reducedMotion() ? "auto" : "smooth" });
		};
		reveal();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reveal);
		observer?.observe(element);
		const settle = setTimeout(() => observer?.disconnect(), 2500);
		return () => {
			clearTimeout(settle);
			observer?.disconnect();
		};
	}, [visible]);
	const changeOpen = (next: boolean) => {
		// focus left in the pane (a browser that does not focus a clicked button) would drop to <body>
		if (!next && pane.current?.contains(document.activeElement)) toggle.current?.focus();
		setOpen(next);
		setDragging(false);
		activePointer.current = null;
	};
	// Escape anywhere in the pane closes it; focus goes back to the toggle before the pane unmounts
	const onPaneKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented) return;
		event.preventDefault();
		event.stopPropagation();
		changeOpen(false);
	};
	return (
		<div
			ref={container}
			className={`workflow-split${visible ? " is-split" : ""}${dragging ? " is-resizing" : ""}`}
			style={{ "--workflow-left": `${left}fr`, "--workflow-right": `${100 - left}fr` } as CSSProperties}
		>
			<div className="workflow-head">
				{header}
				{offered ? (
					<div className="workflow-3d-bar">
						<button
							ref={toggle}
							type="button"
							className="btn sm workflow-3d-toggle"
							data-k="w3d-toggle"
							aria-expanded={visible}
							aria-controls="workflow-secondary"
							onClick={() => changeOpen(!visible)}
						>
							<Icon name="layers" size={14} />
							Workflow visuals
							<Icon name="chevd" size={14} className="workflow-3d-chev" />
						</button>
					</div>
				) : null}
			</div>
			{offered ? (
				// a plain box: the pane's one landmark is the tree's own section, named by its heading
				<div
					ref={pane}
					className="workflow-secondary"
					id="workflow-secondary"
					hidden={!visible}
					onKeyDown={onPaneKeyDown}
				>
					{visible ? (
						<>
							<div className="tabs workflow-visual-tabs" role="tablist" aria-label="Workflow visuals">
								{(["tree", "map"] as const).map((view) => (
									<button
										key={view}
										type="button"
										className="tab"
										role="tab"
										id={`workflow-tab-${view}`}
										aria-selected={visual === view}
										aria-controls="workflow-visual-content"
										tabIndex={visual === view ? 0 : -1}
										onClick={() => setVisual(view)}
										onKeyDown={(event) => {
											const next =
												event.key === "Home"
													? "tree"
													: event.key === "End"
														? "map"
														: event.key === "ArrowLeft" || event.key === "ArrowRight"
															? visual === "tree"
																? "map"
																: "tree"
															: null;
											if (!next) return;
											event.preventDefault();
											event.stopPropagation();
											setVisual(next);
											document.getElementById(`workflow-tab-${next}`)?.focus();
										}}
									>
										{view === "tree" ? "3D workflow tree" : "Module map"}
									</button>
								))}
							</div>
							<div
								id="workflow-visual-content"
								className="workflow-visual-content"
								role="tabpanel"
								aria-labelledby={`workflow-tab-${visual}`}
							>
								{visual === "tree" ? (
									<WorkflowTree3D panel={panel} ui={ui} />
								) : (
									<div className="workflow-module-map">
										{panel.summary ? (
											panel.summary.modules.length >= 2 ? (
												<SummaryMap summary={panel.summary} onOpen={ui.selectMod} onOpenGoal={ui.openGoal} />
											) : (
												<p>A module map requires at least two modules.</p>
											)
										) : (
											<p>The module map will appear when the run finishes.</p>
										)}
									</div>
								)}
							</div>
						</>
					) : null}
				</div>
			) : null}
			{visible ? (
				// biome-ignore lint/a11y/useSemanticElements: an adjustable window splitter, not a thematic break.
				<div
					className="workflow-divider"
					role="separator"
					tabIndex={0}
					aria-label="Resize workflow and visual panes"
					aria-orientation="vertical"
					aria-valuemin={Math.round(bounds.min)}
					aria-valuemax={Math.round(bounds.max)}
					aria-valuenow={Math.round(left)}
					aria-valuetext={`Workflow ${Math.round(left)}%, visuals ${Math.round(100 - left)}%`}
					aria-controls="workflow-primary workflow-secondary"
					onPointerDown={(event) => {
						if (event.button !== 0) return;
						event.preventDefault();
						event.currentTarget.focus();
						activePointer.current = event.pointerId;
						setDragging(true);
						event.currentTarget.setPointerCapture?.(event.pointerId);
					}}
					onPointerMove={(event) => {
						if (activePointer.current !== event.pointerId) return;
						const rect = container.current?.getBoundingClientRect();
						if (rect?.width)
							setLeft(
								clamp(
									((event.clientX - rect.left - DIVIDER / 2) / Math.max(1, rect.width - DIVIDER)) * 100,
									rect.width,
								),
							);
					}}
					onPointerUp={(event) => {
						if (activePointer.current !== event.pointerId) return;
						activePointer.current = null;
						setDragging(false);
						if (event.currentTarget.hasPointerCapture?.(event.pointerId))
							event.currentTarget.releasePointerCapture(event.pointerId);
					}}
					onPointerCancel={() => {
						activePointer.current = null;
						setDragging(false);
					}}
					onLostPointerCapture={() => {
						activePointer.current = null;
						setDragging(false);
					}}
					onDoubleClick={() => setLeft(clamp(DEFAULT_LEFT, width))}
					onKeyDown={(event) => {
						const step = event.shiftKey ? 10 : 2;
						const next =
							event.key === "ArrowLeft"
								? left - step
								: event.key === "ArrowRight"
									? left + step
									: event.key === "Home"
										? bounds.min
										: event.key === "End"
											? bounds.max
											: null;
						if (next === null) return;
						event.preventDefault();
						event.stopPropagation();
						setLeft(clamp(next, width));
					}}
				>
					<span />
				</div>
			) : null}
			<div className="workflow-primary" id="workflow-primary">
				{children}
			</div>
		</div>
	);
}
