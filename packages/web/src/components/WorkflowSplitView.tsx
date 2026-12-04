/** A persistent workflow column and an optional, resizable 3D pane. */
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import type { PanelProps } from "../state/ui.ts";
import { WorkflowTree3D } from "./WorkflowTree3D.tsx";

const DIVIDER = 12;
const DEFAULT_LEFT = 55;
const rangeFor = (width: number) => {
	const available = Math.max(1, width - DIVIDER);
	return available >= 660
		? { min: (360 / available) * 100, max: ((available - 300) / available) * 100 }
		: { min: 30, max: 70 };
};
const clamp = (value: number, width: number) => {
	const { min, max } = rangeFor(width);
	return Math.max(min, Math.min(max, value));
};

export function WorkflowSplitView({
	panel,
	ui,
	header,
	children,
}: PanelProps & { header?: ReactNode; children?: ReactNode }) {
	const [open, setOpen] = useState(false);
	const [left, setLeft] = useState(DEFAULT_LEFT);
	const [width, setWidth] = useState(1200);
	const [dragging, setDragging] = useState(false);
	const container = useRef<HTMLDivElement>(null);
	const activePointer = useRef<number | null>(null);
	const visible = open && !!panel.overview;
	const bounds = rangeFor(width);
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
	const changeOpen = (next: boolean) => {
		setOpen(next);
		setDragging(false);
		activePointer.current = null;
	};
	return (
		<div
			ref={container}
			className={`workflow-split${visible ? " is-split" : ""}${dragging ? " is-resizing" : ""}`}
			style={{ "--workflow-left": `${left}fr`, "--workflow-right": `${100 - left}fr` } as CSSProperties}
		>
			<div className="workflow-primary" id="workflow-primary">
				{header}
				{panel.overview && !visible ? (
					<div className="workflow-3d-launch">
						<button type="button" className="btn" aria-expanded={false} onClick={() => changeOpen(true)}>
							Show 3D workflow tree
						</button>
					</div>
				) : null}
				{children}
			</div>
			{visible ? (
				<>
					{/* biome-ignore lint/a11y/useSemanticElements: an adjustable window splitter, not a thematic break. */}
					<div
						className="workflow-divider"
						role="separator"
						tabIndex={0}
						aria-label="Resize workflow and 3D panes"
						aria-orientation="vertical"
						aria-valuemin={Math.round(bounds.min)}
						aria-valuemax={Math.round(bounds.max)}
						aria-valuenow={Math.round(left)}
						aria-valuetext={`Workflow ${Math.round(left)}%, 3D tree ${Math.round(100 - left)}%`}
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
					<aside className="workflow-secondary" id="workflow-secondary" aria-label="3D workflow pane">
						<WorkflowTree3D panel={panel} ui={ui} expanded={visible} onExpandedChange={changeOpen} />
					</aside>
				</>
			) : null}
		</div>
	);
}
