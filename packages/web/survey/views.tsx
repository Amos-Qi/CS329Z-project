import { isTestCommand, reduceTrace, type TraceEvent } from "@vcm/protocol";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseTestRun } from "../../extension/src/capture.ts";
import { Work } from "../src/components/ModuleCard.tsx";
import { SummaryMap } from "../src/components/SummaryMap.tsx";
import { WorkflowTree3D } from "../src/components/WorkflowTree3D.tsx";
import { NO_CONTROLS } from "../src/controls.ts";
import type { CodeLine } from "../src/model/format.ts";
import { buildPanel } from "../src/model/panel.ts";
import { useUi } from "../src/state/ui.ts";
import { EvidenceTabsContext, surveyEvidenceTabs } from "../src/ui/evidence-tabs.ts";
import { IconSprite } from "../src/ui/icons.tsx";
import { CodeBlock } from "../src/ui/primitives.tsx";
import { hideTip, installTooltips } from "../src/ui/tooltip.ts";
import { SurveyCodeProvider } from "./NumberedCode.tsx";
import "../src/styles/base.css";
import "../src/skins/corporate/skin.css";
import "../src/styles/final.css";
import "./views.css";

const root = createRoot(document.getElementById("root")!);
const view = new URLSearchParams(location.search).get("view");
function tellStudy(message: string) {
	if (window.parent !== window) window.parent.postMessage(message, location.origin);
}

function FileDiff({ patch }: { patch: string }) {
	useEffect(() => {
		tellStudy("study-view-ready");
	}, []);
	const sections = patch.split(/(?=^diff --git )/m).filter(Boolean);
	return (
		<main className="recording" aria-label="Diff">
			{!sections.length && <p>No file changes.</p>}
			{sections.map((section) => {
				const [header, ...rows] = section.replace(/\n$/, "").split("\n");
				const firstHunk = rows.findIndex((line) => line.startsWith("@@"));
				const metadata = firstHunk < 0 ? rows : rows.slice(0, firstHunk);
				const pathLine =
					metadata.find((line) => line.startsWith("+++ ") && line !== "+++ /dev/null") ??
					metadata.find((line) => line.startsWith("--- ") && line !== "--- /dev/null");
				const path =
					pathLine
						?.slice(4)
						.replace(/^[ab]\//, "")
						.trimEnd() ?? header;
				const content = firstHunk < 0 ? rows : rows.slice(firstHunk);
				const lines = content.map((line): CodeLine => {
					if (line.startsWith("+")) return ["a", line];
					if (line.startsWith("-")) return ["d", line];
					if (line.startsWith("@@") || line.startsWith("\\")) return ["h", line];
					return ["c", line];
				});
				return (
					<article key={header} className="file-diff">
						<h2>{path}</h2>
						<CodeBlock lines={lines} label={`Diff for ${path}`} diff />
					</article>
				);
			})}
		</main>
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
			{(view === "summary" || detail) && <Work panel={panel} ui={ui} hideSummaryButton={detail} />}
		</main>
	);
}
async function loadView() {
	if (view !== "diff" && view !== "tree" && view !== "map" && view !== "summary") throw Error("Unknown view");
	const response = await fetch(view === "diff" ? "/api/diff" : "/api/trace");
	if (!response.ok) throw Error("View unavailable");
	const data = await response.json();
	if (view === "diff" && typeof data.diff !== "string") throw Error("Invalid patch");
	root.render(
		<SurveyCodeProvider>
			<EvidenceTabsContext.Provider value={surveyEvidenceTabs}>
				{view === "diff" ? <FileDiff patch={data.diff} /> : <RecordedView events={data} />}
			</EvidenceTabsContext.Provider>
		</SurveyCodeProvider>,
	);
}
loadView().catch(() => {
	tellStudy("study-view-error");
	root.render(<p>This view could not load. Return to the study to retry.</p>);
});
