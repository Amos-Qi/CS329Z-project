/**
 * Home (no run selected): start a run (task, variant, agent, "Pause after plan"), the list of runs
 * (live first) to open for replay, the SWE-bench trials (Harbor traces the server lists, each with its
 * verifier result) when there are any, and the skin chooser (SkinPicker; left out in study mode, which
 * pins the skin). Loads its own data through `api`. Few words, same visual system (`.home`, `.hero`,
 * `.hcard`, `.hrow`, `.rl`/`.rlb`, `.sk-l`/`.skb` in styles/base.css); the hero's art is the skin's
 * decoration (vaporwave draws a sunset in it), hidden from assistive tech.
 */

import type { AgentKind, RunSummary, ServerInfo, TaskSummary } from "@vcm/protocol";
import { type FormEvent, useEffect, useState } from "react";
import { api } from "../api.ts";
import { type GlyphStatus, verifierResult } from "../model/panel.ts";
import { useSkin } from "../skins/index.ts";
import { toast } from "../ui/announce.tsx";
import { Icon } from "../ui/icons.tsx";
import { Glyph } from "../ui/primitives.tsx";
import { SkinPicker } from "./SkinPicker.tsx";

/** Props of Home. */
export interface HomeProps {
	/** Open a run (after starting one, or picking one from the list). */
	onOpen: (runId: string) => void;
	/** Study mode (`&study=1`): the skin is pinned, so the chooser is left out. */
	study?: boolean;
}

/** How often the runs list refreshes while Home is open (live runs move on, new ones appear). */
const REFRESH_MS = 5000;

/** A run's state on the list: glyph and words (the words are for screen readers and the tooltip). */
function runState(r: RunSummary): { glyph: GlyphStatus; label: string; active: boolean } {
	const active = r.live && (r.status === "running" || r.status === "idle");
	if (active) return { glyph: "working", label: "Working", active };
	switch (r.status) {
		case "paused":
			return r.live ? { glyph: "waiting", label: "Waiting for you", active: true } : stateOf("pending", "Incomplete");
		case "completed":
			return stateOf("end", "Finished");
		case "aborted":
			return stateOf("stopped", "Stopped");
		case "error":
			return stateOf("failed", "Error");
		default:
			return stateOf("pending", "Incomplete");
	}
}

function stateOf(glyph: GlyphStatus, label: string) {
	return { glyph, label, active: false };
}

/** Live runs (still going) first, then the newest first. */
function ordered(runs: readonly RunSummary[]): RunSummary[] {
	return [...runs].sort((a, b) => Number(runState(b).active) - Number(runState(a).active) || b.startedAt - a.startedAt);
}

const when = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** The model a run used, in the picker's words (the scripted agent runs on pi's faux provider). */
function agentName(model: string): string {
	return model.startsWith("faux/") ? "Scripted agent" : model;
}

/** A benchmark trial's tag: what its verifier said (`resolved` when the reward is at least 1). */
export function verifierTag(reward: number | null): string {
	const result = verifierResult(reward);
	return result === "no result" ? "no verifier result" : result;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `<main class="home">`. */
export function Home({ onOpen, study = false }: HomeProps) {
	const [tasks, setTasks] = useState<TaskSummary[]>([]);
	const [info, setInfo] = useState<ServerInfo>();
	const [runs, setRuns] = useState<RunSummary[]>();
	const [benchmarkOpen, setBenchmarkOpen] = useState(false);
	const [benchmarkLoaded, setBenchmarkLoaded] = useState(false);
	const [taskId, setTaskId] = useState("");
	const [variant, setVariant] = useState("");
	const [agent, setAgent] = useState<AgentKind>();
	const [pause, setPause] = useState<boolean>();
	const [starting, setStarting] = useState(false);
	const [startError, setStartError] = useState<string>();
	// once the skin changes while Home is open (its chooser, or the harness bar's switch), the page
	// changes look in place: `settled` stops the entrances, for good (back on the skin Home opened with,
	// they would replay). useSkin() re-renders in the same task as the switch, and the update below
	// re-runs this render before it commits, so the new skin's cards never start them.
	const skin = useSkin();
	const [openedWith] = useState(skin);
	const [settled, setSettled] = useState(false);
	if (!settled && skin !== openedWith) setSettled(true);

	useEffect(() => {
		if (starting) return; // the preparation screen does not need background run-list scans
		let alive = true;
		let failed = false;
		let refreshing = false;
		const fail = (error: unknown) => {
			if (!alive || failed) return;
			failed = true;
			toast(`Server: ${message(error)}`, { error: true });
		};
		api
			.info()
			.then((v) => alive && setInfo(v))
			.catch(fail);
		api
			.tasks()
			.then((v) => alive && setTasks(v))
			.catch(fail);
		const refresh = () => {
			if (refreshing) return;
			refreshing = true;
			api
				.runs(benchmarkOpen ? "all" : "app")
				.then((v) => {
					if (!alive) return;
					failed = false;
					setRuns(ordered(v));
					if (benchmarkOpen) setBenchmarkLoaded(true);
				})
				.catch(fail)
				.finally(() => {
					refreshing = false;
				});
		};
		refresh();
		const id = setInterval(refresh, REFRESH_MS);
		return () => {
			alive = false;
			clearInterval(id);
		};
	}, [starting, benchmarkOpen]);

	const modelOk = !!info?.hasApiKey;
	// without an API key, default to a task the scripted agent can run
	const task = tasks.find((t) => t.id === taskId) ?? (modelOk ? undefined : tasks.find((t) => t.scripted)) ?? tasks[0];
	const scriptedOk = !!task?.scripted;
	const usable = (k: AgentKind | undefined) => (k === "model" ? modelOk : k === "scripted" ? scriptedOk : false);
	const agentKind: AgentKind = usable(agent) ? (agent as AgentKind) : !modelOk && scriptedOk ? "scripted" : "model";
	const variantId = task?.variants.includes(variant) ? variant : "";
	const pauseAfterPlan = pause ?? info?.pauseAfterPlan ?? false;
	const canStart = !!task && usable(agentKind) && !starting;

	const start = (e: FormEvent) => {
		e.preventDefault();
		if (!task || !canStart) return;
		setStartError(undefined);
		setStarting(true);
		api
			.startRun({ taskId: task.id, variant: variantId || undefined, agent: agentKind, pauseAfterPlan })
			.then((run) => onOpen(run.runId))
			.catch((error) => {
				setStartError(message(error));
				setStarting(false);
				toast(message(error), { error: true });
			});
	};

	// The server returns an id only after workspace/checkpoint/session setup. Give immediate feedback
	// while that request is pending, without inventing a run id or opening a nonexistent WebSocket.
	if (starting) {
		return (
			<main id="main" className="home settled" aria-busy="true">
				<section className="hcard" aria-labelledby="preparingPlan">
					<h1 id="preparingPlan" tabIndex={-1} ref={(node) => node?.focus()}>
						Planning: {task?.title}
					</h1>
					<p role="status">Preparing your workspace and agent session…</p>
					<p>The live workflow will open automatically when setup is ready.</p>
				</section>
			</main>
		);
	}

	return (
		<main id="main" className={settled ? "home settled" : "home"}>
			<header className="hero">
				{/* decoration only: the sunset and the moving grid floor */}
				<div className="hero-art" aria-hidden="true">
					<span className="sun" />
					<span className="floor" />
				</div>
				<h1>
					<Icon name="activity" size={28} />
					Module Oversight
				</h1>
			</header>
			<section className="hcard" aria-labelledby="hStart">
				<h2 id="hStart">
					<Icon name="playc" size={16} />
					Start a run
				</h2>
				<form className="hrow" onSubmit={start}>
					<select
						className="field"
						aria-label="Task"
						value={task?.id ?? ""}
						disabled={!tasks.length}
						onChange={(e) => setTaskId(e.currentTarget.value)}
					>
						{tasks.map((t) => (
							<option key={t.id} value={t.id}>
								{t.title}
							</option>
						))}
					</select>
					<select
						className="field"
						aria-label="Variant"
						value={variantId}
						disabled={!task?.variants.length}
						onChange={(e) => setVariant(e.currentTarget.value)}
					>
						<option value="">No variant</option>
						{task?.variants.map((v) => (
							<option key={v} value={v}>
								{v}
							</option>
						))}
					</select>
					<select
						className="field"
						aria-label="Agent"
						aria-describedby={modelOk || !info ? undefined : "keyHint"}
						value={agentKind}
						onChange={(e) => setAgent(e.currentTarget.value as AgentKind)}
					>
						<option value="model" disabled={!modelOk}>
							{info?.model ?? "Model"}
						</option>
						{scriptedOk ? <option value="scripted">Scripted agent</option> : null}
					</select>
					<label className="check">
						<input type="checkbox" checked={pauseAfterPlan} onChange={(e) => setPause(e.currentTarget.checked)} />
						Pause after plan
					</label>
					<button type="submit" className="btn primary" disabled={!canStart}>
						<Icon name="playc" size={16} />
						Start
					</button>
				</form>
				{startError ? <p role="alert">Could not start the run: {startError}</p> : null}
				{info && !modelOk ? (
					<div className="hint" id="keyHint">
						No API key: set OPENROUTER_API_KEY in .env
					</div>
				) : null}
			</section>
			<RunLists
				runs={runs}
				tasks={tasks}
				onOpen={onOpen}
				benchmarkOpen={benchmarkOpen}
				benchmarkLoaded={benchmarkLoaded}
				onBenchmarkToggle={(open) => {
					if (open === benchmarkOpen) return;
					setBenchmarkOpen(open);
					if (open) setBenchmarkLoaded(false);
				}}
			/>
			{/* a preference, so after the page's own ways in: starting a run and opening one (the runs stay on
			    the first screen of a laptop) */}
			{study ? null : <SkinPicker />}
		</main>
	);
}

/** Props of RunLists. */
export interface RunListsProps {
	/** Every listed run, live first (undefined until the first answer). */
	runs: RunSummary[] | undefined;
	tasks: readonly TaskSummary[];
	onOpen: (runId: string) => void;
	benchmarkOpen?: boolean;
	benchmarkLoaded?: boolean;
	onBenchmarkToggle?: (open: boolean) => void;
}

/**
 * The runs: the app's runs (live and recorded), then a SWE-bench section of benchmark trials, only when
 * the server lists any (each row names its instance and says what the verifier gave).
 */
export function RunLists({
	runs,
	tasks,
	onOpen,
	benchmarkOpen = false,
	benchmarkLoaded = true,
	onBenchmarkToggle,
}: RunListsProps) {
	const app = runs?.filter((r) => !r.benchmark);
	const bench = runs?.filter((r) => !!r.benchmark) ?? [];
	return (
		<>
			<section className="hcard" aria-labelledby="hRuns">
				<h2 id="hRuns">
					<Icon name="history" size={16} />
					Runs
				</h2>
				{app?.length ? (
					<ul className="rl">
						{app.map((r) => (
							<RunRow key={r.runId} run={r} title={tasks.find((t) => t.id === r.taskId)?.title} onOpen={onOpen} />
						))}
					</ul>
				) : app ? (
					<div className="empty">No runs yet</div>
				) : null}
			</section>
			{onBenchmarkToggle || bench.length ? (
				<details
					className="hcard"
					aria-labelledby="hBench"
					open={benchmarkOpen}
					onToggle={(e) => onBenchmarkToggle?.(e.currentTarget.open)}
				>
					<summary>
						<h2 id="hBench">
							<Icon name="flask" size={16} />
							SWE-bench
						</h2>
						<Icon name={benchmarkOpen ? "chevd" : "chevl"} size={18} />
					</summary>
					{benchmarkOpen ? (
						!benchmarkLoaded ? (
							<p role="status">Loading SWE-bench runs…</p>
						) : bench.length ? (
							<ul className="rl">
								{bench.map((r) => (
									<RunRow key={r.runId} run={r} onOpen={onOpen} />
								))}
							</ul>
						) : (
							<div className="empty">No SWE-bench runs yet</div>
						)
					) : null}
				</details>
			) : null}
		</>
	);
}

/**
 * One run: state glyph, task (+ variant tag), agent, start time. Opens the run. A benchmark trial is named
 * by its instance and tagged with its verifier result instead.
 */
function RunRow({ run, title, onOpen }: { run: RunSummary; title?: string; onOpen: (runId: string) => void }) {
	const st = runState(run);
	const verifier = run.benchmark ? verifierTag(run.benchmark.reward) : undefined;
	const tag = verifier ?? run.variant;
	const name = run.title ?? run.benchmark?.instance ?? title ?? run.taskId;
	return (
		<li>
			{/* one tooltip on the button, so keyboard focus shows it as hover does */}
			<button
				type="button"
				className="rlb"
				data-k={`run-${run.runId}`}
				data-tip={[st.label, verifier ? `verifier: ${verifier}` : "", run.runId].filter(Boolean).join(" · ")}
				onClick={() => onOpen(run.runId)}
			>
				<span aria-hidden="true">
					<Glyph status={st.glyph} size={16} animate={st.active} />
				</span>
				{/* a trial's verifier tag is the point of its row: on a narrow row it goes under the instance instead
				   of being cut off with it (.rlb .nm.trial in styles/base.css) */}
				<span className={verifier ? "nm trial" : "nm"}>
					<span className="sr-only">{st.label}: </span>
					{verifier ? <span className="inst">{name}</span> : name}
					{tag ? (
						<>
							{" "}
							<span className="tag">{tag}</span>
						</>
					) : null}
				</span>
				<span className="tm">{agentName(run.model)}</span>
				<span className="tm">{when.format(run.startedAt)}</span>
			</button>
		</li>
	);
}
