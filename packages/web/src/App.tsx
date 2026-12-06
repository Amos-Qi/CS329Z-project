/**
 * App shell: Home when no run is open; otherwise one RunPanel (keyed by run id, so its UI state
 * starts fresh) that wires connection → reduceTrace → buildPanel → components.
 *
 * URL state (route.ts): `?run=<id>&view=modules|log|raw&t=<seq>`, plus the study parameters. `run`
 * changes push a history entry (the browser's back button returns to the runs list); `view` and `t`
 * are replaced in place. `t` is the replay position: the seq of the last event shown (absent = follow
 * the live end).
 *
 * Study mode (`&study=1&probe=<seq>&pid=P03&trace=T2`, optionally `&skin=<id>&theme=light|dark`): the
 * condition is fixed by the URL (no view switch, no Raw view), the skin and theme are pinned (no skin
 * switch, theme toggle or Home chooser, and no `t` key), the replay never passes the probe (replay.ts)
 * until the facilitator presses Ctrl+Shift+Enter (nothing on screen says so; logged as `reveal`), and
 * the study strip (StudyStrip) logs what the participant does (study.ts). A probe that cannot be used
 * (none, or past the run's end) holds the replay at the first event instead, and nothing is logged
 * (studyHold). The Runs button is hidden too: the study parameters would ride along into another run.
 *
 * Replay: the panel renders `reduceTrace(events up to t)` with `now` = that event's time and
 * `replaying` set, so every control is hidden as in a finished run. Study mode is always a replay, so
 * a participant is never offered a control (a redo would start an agent), even at the run's end.
 *
 * Moving between Home and a run sets the page title to the run's task and moves focus (so a keyboard
 * or screen-reader user is not left on <body>): to the opened run's Now bar, and back on Home to the
 * row of the run you left.
 *
 * Global behaviour kept from the mockup: keyboard (ui.keydown, plus the harness keys v and t) and
 * click outside a popover closing it. NowBar owns the rest of the popover behaviour (the Stop
 * confirmation's inertness, focus leaving a non-modal popover) and the state announcements.
 */

import { isLive, reduceTrace } from "@vcm/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBenchmark, useRun } from "./api.ts";
import { Harness, type ReplayControl } from "./components/Harness.tsx";
import { Home } from "./components/Home.tsx";
import { LogView } from "./components/LogView.tsx";
import { Metro } from "./components/Metro.tsx";
import { Work } from "./components/ModuleCard.tsx";
import { NowBar } from "./components/NowBar.tsx";
import { PlanOverview } from "./components/PlanOverview.tsx";
import { RawView } from "./components/RawView.tsx";
import { StudyStrip } from "./components/StudyStrip.tsx";
import { WorkflowSplitView } from "./components/WorkflowSplitView.tsx";
import { useControls } from "./controls.ts";
import { buildPanel } from "./model/panel.ts";
import { playStep, positionAt, replayControl, replayWindow } from "./replay.ts";
import { parseRoute, type Route } from "./route.ts";
import { THEME_KEY, type Theme, useUi, type View } from "./state/ui.ts";
import { StudyLog, studyHold, studySetup } from "./study.ts";
import { LiveRegions, resetRegions, toast, useWaiting } from "./ui/announce.tsx";
import { IconSprite } from "./ui/icons.tsx";
import { hideTip, installTooltips } from "./ui/tooltip.ts";

// ---- URL and theme ---------------------------------------------------------------------------

/** Applies and remembers a theme. */
function saveTheme(theme: Theme): void {
	document.documentElement.setAttribute("data-theme", theme);
	try {
		localStorage.setItem(THEME_KEY, theme);
	} catch {
		// private mode: the theme just is not remembered
	}
}

/** The theme on screen (`data-theme` on <html>), which survives moving between Home and a run. */
function shownTheme(): Theme {
	return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

const readRoute = () => parseRoute(location.search);

/** Sets (string) or removes (undefined) URL parameters, keeping the others (e.g. `study`). */
function writeUrl(patch: Record<string, string | undefined>, push = false): void {
	const next = new URLSearchParams(location.search);
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) next.delete(k);
		else next.set(k, v);
	}
	const query = next.toString();
	const url = query ? `?${query}` : location.pathname;
	try {
		if (push) history.pushState(null, "", url);
		else history.replaceState(null, "", url);
	} catch {
		// browsers throttle history updates; the URL is a convenience
	}
}

const APP_TITLE = "Module Oversight";

/** Home's row for a run (its button). */
const runRow = (runId: string) => `[data-k="run-${CSS.escape(runId)}"]`;

/**
 * Focuses `selector` once it is on the page (Home's runs list arrives after the page does), unless
 * focus has gone somewhere meanwhile. A container (the Now bar) takes focus only for this, without a
 * ring, and loses its tab stop again as focus leaves. Returns a cleanup that stops waiting.
 */
function focusWhenThere(selector: string): () => void {
	let tries = 0;
	let id = 0;
	const attempt = () => {
		const active = document.activeElement;
		if (active && active !== document.body) return;
		const el = document.querySelector<HTMLElement>(selector);
		if (!el) {
			if (++tries < 40) id = window.setTimeout(attempt, 50);
			return;
		}
		if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) {
			el.setAttribute("tabindex", "-1");
			el.addEventListener("blur", () => el.removeAttribute("tabindex"), { once: true });
		}
		el.focus({ preventScroll: true });
	};
	attempt();
	return () => clearTimeout(id);
}

/** Typing in a field, or a modifier held: single-key shortcuts stay off (WCAG 2.1.4). */
function shortcutOff(e: KeyboardEvent): boolean {
	const t = e.target as Element | null;
	if (e.metaKey || e.ctrlKey || e.altKey) return true;
	if (!t?.closest) return false;
	return t.matches("input, textarea, select, [contenteditable]") || !!t.closest(".pop");
}

// ---- app -------------------------------------------------------------------------------------

export function App() {
	const [route, setRoute] = useState(readRoute);
	useEffect(() => installTooltips(), []);
	// where focus goes once the page has switched: set by open() and Back/Forward, never on first load
	const focusNext = useRef<string | undefined>(undefined);
	const switchTo = useCallback((next: Route, from: string | undefined) => {
		focusNext.current = next.runId === from ? undefined : next.runId ? "#now" : from ? runRow(from) : undefined;
		setRoute(next);
	}, []);
	const shownRun = useRef(route.runId);
	useEffect(() => {
		shownRun.current = route.runId;
		const target = focusNext.current;
		focusNext.current = undefined;
		if (target) return focusWhenThere(target);
	}, [route]);
	useEffect(() => {
		const onPop = () => switchTo(readRoute(), shownRun.current);
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, [switchTo]);
	const open = useCallback(
		(runId: string | undefined) => {
			hideTip();
			const from = shownRun.current;
			writeUrl({ run: runId, t: undefined }, true);
			switchTo(readRoute(), from);
			window.scrollTo(0, 0);
		},
		[switchTo],
	);
	const back = useCallback(() => open(undefined), [open]);
	return (
		<>
			<IconSprite />
			{route.runId ? (
				<RunPanel
					key={route.runId}
					runId={route.runId}
					initialView={route.view}
					initialT={route.t}
					study={route.study}
					probe={route.probe}
					log={studySetup(route)}
					onBack={back}
				/>
			) : (
				<HomePage study={route.study} onOpen={open} />
			)}
			{/* outside the page switch: live regions that already exist are announced reliably */}
			<LiveRegions />
			<div id="tip" role="tooltip" hidden />
		</>
	);
}

/** Home plus the harness bar (theme only; nothing to switch in study mode). */
function HomePage({ study, onOpen }: { study: boolean; onOpen: (runId: string) => void }) {
	const [theme, setTheme] = useState(shownTheme);
	const toggle = useCallback(() => {
		const next: Theme = shownTheme() === "dark" ? "light" : "dark";
		saveTheme(next);
		setTheme(next);
	}, []);
	useEffect(() => {
		if (study) return;
		const onKey = (e: KeyboardEvent) => {
			if (shortcutOff(e) || e.key !== "t") return;
			toggle();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [toggle, study]);
	return (
		<>
			<Home onOpen={onOpen} study={study} />
			<Harness study={study} theme={theme} onTheme={toggle} />
		</>
	);
}

// ---- one run ---------------------------------------------------------------------------------

interface RunPanelProps {
	runId: string;
	initialView: View;
	/** Replay position from the URL (seq of the last event shown). */
	initialT?: number;
	study: boolean;
	/** Study mode: the replay never passes this seq until the facilitator's reveal. */
	probe?: number;
	/** Study mode: the log's setup, or why nothing is logged. */
	log?: ReturnType<typeof studySetup>;
	onBack: () => void;
}

function RunPanel({ runId, initialView, initialT, study, probe, log: logSetup, onBack }: RunPanelProps) {
	const connection = useRun(runId);
	// a benchmark trial's instance and verifier result (the summary's first outcome part)
	const benchmark = useBenchmark(runId);
	const events = useMemo(() => connection.events.filter(Boolean), [connection.events]);
	const [studyLog] = useState(() => (logSetup && "setup" in logSetup ? new StudyLog(logSetup.setup) : undefined));
	// the timers read the newest events without restarting each time a live event arrives
	const eventsRef = useRef(events);
	useEffect(() => {
		eventsRef.current = events;
	});
	// whether the run had ended when its trace arrived (the server sends the whole trace, then the control
	// state): the server no longer holds it, or its trace has ended (the server holds every run it started
	// until it restarts, so that a redo works after the end). Kept from the first control state, as a
	// dropped socket clears it
	const [ended, setEnded] = useState<boolean>();
	useEffect(() => {
		const control = connection.control;
		if (control) setEnded((was) => was ?? (!control.live || !isLive(reduceTrace(eventsRef.current))));
	}, [connection.control]);

	// replay position: seq of the last event shown, or null to follow the end; held at the probe (or, for a
	// probe that cannot be used, the first event) until revealed
	const [revealed, setRevealed] = useState(false);
	const hold = study ? studyHold(probe, events, ended) : undefined;
	const limitAt = hold && !revealed ? hold.at : undefined;
	// the log starts once the trace is here, and never for a probe that cannot be used
	const activeLog = ended !== undefined && !hold?.problem ? studyLog : undefined;
	const [at, setAt] = useState<number | null>(initialT ?? (study ? probe : undefined) ?? null);
	const [playing, setPlaying] = useState(false);
	const { count, limit } = replayWindow(events, at, limitAt);
	const shown = useMemo(() => (count >= events.length ? events : events.slice(0, count)), [events, count]);
	// study mode is always a replay: no control is ever offered, even at the run's end
	const replaying = study || count < events.length;

	const state = useMemo(() => reduceTrace(shown), [shown]);
	// the clock ticks only while the server is running this run and you are watching its end
	const following = !replaying && isLive(state) && !!connection.control?.live;
	const [tick, setTick] = useState(() => Date.now());
	useEffect(() => {
		if (!following) return;
		setTick(Date.now());
		const id = setInterval(() => setTick(Date.now()), 1000);
		return () => clearInterval(id);
	}, [following]);
	const lastT = shown.at(-1)?.t;
	const now = following ? Math.max(tick, lastT ?? 0) : (lastT ?? tick);

	const panel = useMemo(
		() => buildPanel(state, { events: shown, now, control: connection.control, replaying, benchmark }),
		[state, shown, now, connection.control, replaying, benchmark],
	);
	const controls = useControls(replaying ? undefined : runId, connection, state.pendingBoundary?.boundaryId);
	const ui = useUi(panel, controls, { view: initialView, theme: shownTheme() });
	const { keydown, dismissPop, setView, toggleTheme, suspend, serverError } = ui;
	const view = ui.s.view;
	useWaiting(panel.now.kind === "waiting");

	// scrubbed back, nothing can be sent: an open popover closes and an open editor is kept as a draft
	useEffect(() => {
		if (replaying) suspend();
	}, [replaying, suspend]);
	// what this run said does not carry over to Home
	useEffect(() => resetRegions, []);
	// the tab names the run while it is open
	const task = panel.task;
	useEffect(() => {
		document.title = task ? `${task} · ${APP_TITLE}` : APP_TITLE;
	}, [task]);
	useEffect(
		() => () => {
			document.title = APP_TITLE;
		},
		[],
	);

	// ---- replay ----
	useEffect(() => {
		if (!playing) return;
		const step = playStep(eventsRef.current, count, limit);
		if (!step) {
			setPlaying(false);
			return;
		}
		const id = setTimeout(() => setAt(step.at), step.delay);
		return () => clearTimeout(id);
	}, [playing, count, limit]);

	// the facilitator's reveal: from where the replay stands, on to the end (once)
	const revealRef = useRef({ revealed, count, seq: shown.at(-1)?.seq });
	useEffect(() => {
		revealRef.current = { revealed, count, seq: shown.at(-1)?.seq };
	});
	const reveal = useCallback(() => {
		const now = revealRef.current;
		if (now.revealed) return;
		setRevealed(true);
		activeLog?.log("reveal", { seq: now.seq ?? null });
		// hold the position (a clamped "end" may be stored as null), then play on
		setAt(positionAt(eventsRef.current, now.count - 1, now.count));
		dismissPop();
		setPlaying(eventsRef.current.length > now.count);
	}, [activeLog, dismissPop]);

	// ---- global keyboard, click outside a popover ----
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			// the facilitator's key: lift the probe clamp and play on to the end (logged; nothing on screen says so)
			if (study && e.key === "Enter" && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
				e.preventDefault();
				reveal();
				return;
			}
			keydown(e);
			if (e.defaultPrevented || shortcutOff(e) || study) return;
			if (e.key === "t") toggleTheme();
			else if (e.key === "v") {
				const k = (document.activeElement as HTMLElement | null)?.dataset?.k;
				setView(view === "modules" ? "log" : "modules", k);
			}
		};
		const onClick = (e: MouseEvent) => {
			const t = e.target as Element | null;
			if (!t?.closest?.(".pop") && !t?.closest?.('[aria-haspopup="dialog"]')) dismissPop();
		};
		document.addEventListener("keydown", onKey);
		document.addEventListener("click", onClick);
		return () => {
			document.removeEventListener("keydown", onKey);
			document.removeEventListener("click", onClick);
		};
	}, [keydown, dismissPop, setView, toggleTheme, study, view, reveal]);

	// ---- URL: view and replay position ----
	useEffect(() => {
		if (!study) writeUrl({ view });
	}, [view, study]);
	useEffect(() => {
		// debounced: dragging the slider would otherwise flood the history API
		const id = setTimeout(() => writeUrl({ t: at === null ? undefined : String(at) }), 250);
		return () => clearTimeout(id);
	}, [at]);

	// ---- server errors and a lost connection ----
	// a refused goal change also tells what waited on its answer to stop waiting (one refused before the run
	// turned busy: GoalDetails' "Goal revision requested"); an error that names another request leaves it waiting
	useEffect(() => {
		if (!connection.errorId || !connection.error) return;
		toast(connection.error, { error: true });
		if (connection.errorRequest === undefined || connection.errorRequest === "edit_goal") serverError();
	}, [connection.errorId, connection.error, connection.errorRequest, serverError]);
	const wasConnected = useRef(false);
	useEffect(() => {
		if (connection.connected) wasConnected.current = true;
		else if (wasConnected.current) {
			wasConnected.current = false;
			toast("Disconnected from the server", { error: true });
		}
	}, [connection.connected]);

	const replay: ReplayControl | undefined = replayControl({
		events,
		count,
		limit,
		playing,
		// the server holds the run, so new events can still arrive at the end
		live: !!connection.control?.live,
		setAt,
		setPlaying,
		dismissPop,
	});

	return (
		<>
			<NowBar panel={panel} ui={ui} />
			<main id="main">
				{view === "modules" ? (
					<WorkflowSplitView panel={panel} ui={ui} study={study} header={<Metro panel={panel} ui={ui} />}>
						<PlanOverview panel={panel} ui={ui} />
						<Work panel={panel} ui={ui} />
					</WorkflowSplitView>
				) : view === "log" ? (
					<LogView panel={panel} ui={ui} />
				) : (
					<RawView events={shown} />
				)}
			</main>
			{study ? (
				<StudyStrip
					ui={ui}
					probe={probe}
					seq={shown.at(-1)?.seq}
					log={activeLog}
					problem={hold?.problem ?? (logSetup && "problem" in logSetup ? logSetup.problem : undefined)}
				/>
			) : null}
			<Harness ui={ui} study={study} onBack={onBack} replay={replay} />
		</>
	);
}
