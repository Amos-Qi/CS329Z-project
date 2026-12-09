import { isTestCommand, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseTestRun } from "../../extension/src/capture.ts";
import { EvidenceBody, Work } from "../src/components/ModuleCard.tsx";
import { SummaryMap } from "../src/components/SummaryMap.tsx";
import { WorkflowTree3D } from "../src/components/WorkflowTree3D.tsx";
import { NO_CONTROLS } from "../src/controls.ts";
import { buildPanel, type Panel } from "../src/model/panel.ts";
import { type EvTab, type Ui, useUi } from "../src/state/ui.ts";
import { evidenceTabs } from "../src/ui/evidence-tabs.ts";
import { IconSprite } from "../src/ui/icons.tsx";
import { hideTip, installTooltips } from "../src/ui/tooltip.ts";
import "../src/styles/base.css";
import "../src/skins/corporate/skin.css";
import "../src/styles/final.css";
import "./views.css";

const root = createRoot(document.getElementById("root")!);
const view = new URLSearchParams(location.search).get("view");
const evidenceTab = evidenceTabs.find((tab) => tab.k === view);
function tellStudy(message: string) {
	if (window.parent !== window) window.parent.postMessage(message, location.origin);
}

function WorkRecord({ panel, ui, tab }: { panel: Panel; ui: Ui; tab: EvTab }) {
	const entries = panel.modules.filter((m) =>
		tab === "steps" ? m.steps.length : tab === "diff" ? m.files.length : tab === "tests" ? m.tests : m.versions.length,
	);
	return (
		<section className="work-record" aria-label={evidenceTab?.lbl}>
			{entries.length === 0 && <p>No {evidenceTab?.lbl.toLowerCase()} was recorded for this task.</p>}
			{entries.map((m) => (
				<details key={m.id} className="record-entry" open={tab === "steps" || tab === "tests" || undefined}>
					<summary>
						{m.title}
						{m.files.length > 0 && <small>{m.files.map((file) => file.path).join(" · ")}</small>}
					</summary>
					<EvidenceBody ui={ui} mod={m} tab={tab} />
				</details>
			))}
		</section>
	);
}

function recordedPanel(events: TraceEvent[]) {
	const state = reduceTrace(events);
	// Older study recordings logged quoted Python executables as ordinary bash commands.
	for (const action of Object.values(state.actions)) {
		const command = action.args.command;
		if (
			action.tool === "bash" &&
			!action.test &&
			typeof command === "string" &&
			action.resultPreview &&
			isTestCommand(command.replace(/^(['"])python\1(?=\s)/, "python"))
		) {
			action.test = parseTestRun(command, action.resultPreview, !!action.isError);
		}
	}
	return buildPanel(state, { events, now: events.at(-1)!.t, replaying: true });
}

function RecordedView({ events }: { events: TraceEvent[] }) {
	const panel = useMemo(() => recordedPanel(events), [events]);
	const ui = useUi(panel, NO_CONTROLS, { view: "modules", theme: "light" });
	useEffect(() => installTooltips(), []);
	useEffect(() => {
		tellStudy("study-view-ready");
	}, []);
	const handleKey = ui.keydown;
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") hideTip();
			if (
				event.target instanceof Element &&
				event.target.matches('[role="tab"]') &&
				["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
			)
				handleKey(event);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [handleKey]);
	const [detail, setDetail] = useState(false);
	const back = useRef<HTMLButtonElement>(null);
	const chart = useRef<HTMLDivElement>(null);
	const visited = useRef(false);
	useLayoutEffect(() => {
		if (detail) {
			visited.current = true;
			back.current?.focus({ preventScroll: true });
		} else if (visited.current) chart.current?.focus({ preventScroll: true });
		if (visited.current) window.scrollTo(0, 0);
	}, [detail]);
	const open = (id: string) => {
		ui.openGoal(id, { focus: false });
		setDetail(true);
	};
	const chartName = view === "tree" ? "3D workflow tree" : "Module map";
	if (evidenceTab)
		return (
			<main className="recording">
				<IconSprite />
				<WorkRecord panel={panel} ui={ui} tab={evidenceTab.k} />
			</main>
		);
	if (!panel.summary) return <p>Run summary unavailable.</p>;
	return (
		<main className="recording">
			<IconSprite />
			{view !== "summary" && (
				<div hidden={detail} ref={chart} tabIndex={-1}>
					{view === "tree" && <WorkflowTree3D panel={panel} ui={ui} onOpenGoal={open} />}
					{view === "map" && (
						<SummaryMap
							summary={panel.summary}
							onOpen={(id) => {
								ui.selectMod(id);
								setDetail(true);
							}}
							onOpenGoal={open}
							fullWidthRows
						/>
					)}
					{view === "tree" && (
						<details>
							<summary>Browse goals as a list</summary>
							{panel.overview?.rows.map((row) => (
								<button type="button" key={row.id} onClick={() => open(row.id)}>
									{row.id} · {row.title}
								</button>
							))}
						</details>
					)}
				</div>
			)}
			{detail && (
				<button ref={back} type="button" className="btn back-to-chart" onClick={() => setDetail(false)}>
					← Back to {chartName}
				</button>
			)}
			{(view === "summary" || detail) && <Work panel={panel} ui={ui} />}
		</main>
	);
}
fetch(evidenceTab ? "/api/evidence" : "/api/trace")
	.then(async (r) => {
		if (!r.ok) throw Error();
		root.render(<RecordedView events={await r.json()} />);
	})
	.catch(() => {
		tellStudy("study-view-error");
		root.render(<p>This view could not load. Return to the study to retry.</p>);
	});
