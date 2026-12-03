/**
 * The study strip (`#study`, `.study`), shown on a run in study mode: a fixed bar along the bottom of
 * the window, under the harness bar (which moves up above it), so it covers neither the Now bar nor
 * the harness controls. It shows the probe number, the time since the page opened (mm:ss), an
 * "I think there is an error" button and a 1-5 confidence picker, and logs what the participant does
 * (study.ts): `open` once, `view` when the view or the replay position settles, `select` when they
 * pick a module, a log row or an evidence tab, `error_flag` on each press of the button, `confidence`
 * on each change, `close` as the page goes away. When nothing can be logged it says why, so the
 * facilitator sees it before handing over; a new warning is also said in the app's status region
 * (announce), which already exists, as a live region created with its text is often not announced.
 *
 * The button and the picker are the panel's own `.btn` and `.fgrp`/`.fc` chip radios, so each skin
 * dresses them as it dresses the log filters; arrow keys move between the radios (ui.keydown).
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Ui } from "../state/ui.ts";
import { elapsed, type StudyLog, type StudyLogStatus, screenDetail, selection } from "../study.ts";
import { announce } from "../ui/announce.tsx";
import { Icon } from "../ui/icons.tsx";
import { setBarVars } from "../ui/tooltip.ts";

/** Props of StudyStrip. */
export interface StudyStripProps {
	ui: Ui;
	/** The probe from the address (seq), if any. */
	probe?: number;
	/** Seq of the last event shown; undefined until the trace arrives. */
	seq?: number;
	/** The session's log; absent when nothing can be logged (`problem` says why). */
	log?: StudyLog;
	problem?: string;
}

/** How long the view and the replay position must hold before they are logged (scrubbing is not logged step by step). */
const VIEW_SETTLE_MS = 500;
/** How long "Noted" shows after the error button. */
const NOTED_MS = 2500;
const LEVELS = [1, 2, 3, 4, 5] as const;

const noStatus = (): StudyLogStatus => "ok";
const noSubscribe = () => () => {};

/** `<section id="study" class="study">`. */
export function StudyStrip({ ui, probe, seq, log, problem }: StudyStripProps) {
	const s = ui.s;
	const [ms, setMs] = useState(() => performance.now());
	const [confidence, setConfidence] = useState<number>();
	const [noted, setNoted] = useState(false);
	const flags = useRef(0);
	const status = useSyncExternalStore(log?.subscribe ?? noSubscribe, log?.getStatus ?? noStatus, noStatus);
	const ref = useRef<HTMLElement>(null);

	// what close and the delayed logs read: the latest render's
	const latest = useRef({ s, seq, confidence });
	useEffect(() => {
		latest.current = { s, seq, confidence };
	});

	// the timer: whole seconds since the page opened
	useEffect(() => {
		const id = setInterval(() => setMs(performance.now()), 1000);
		return () => clearInterval(id);
	}, []);

	// the harness bar sits above the strip, which wraps taller on a narrow window
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const root = document.documentElement.style;
		const size = () => {
			root.setProperty("--study-h", `${el.offsetHeight}px`);
			setBarVars();
		};
		size();
		const watch = typeof ResizeObserver === "function" ? new ResizeObserver(size) : undefined;
		watch?.observe(el);
		return () => {
			watch?.disconnect();
			root.removeProperty("--study-h");
			setBarVars();
		};
	}, []);

	// open, and close as the page goes away
	useEffect(() => {
		if (!log) return;
		const { s: now } = latest.current;
		log.open({
			view: now.view,
			skin: document.documentElement.dataset.skin ?? null,
			theme: now.theme,
			w: window.innerWidth,
			h: window.innerHeight,
		});
		const onHide = () => {
			const { s: last, seq: at, confidence: c } = latest.current;
			log.close({ ...screenDetail(last, at), confidence: c ?? null, flags: flags.current });
		};
		window.addEventListener("pagehide", onHide);
		return () => window.removeEventListener("pagehide", onHide);
	}, [log]);

	// view: the view and the replay position, once they hold still
	const shown = useRef<string>(undefined);
	useEffect(() => {
		if (!log || seq === undefined) return;
		const key = `${s.view}:${seq}`;
		if (shown.current === key) return;
		const id = setTimeout(() => {
			shown.current = key;
			log.log("view", { view: s.view, seq });
		}, VIEW_SETTLE_MS);
		return () => clearTimeout(id);
	}, [log, s.view, seq]);

	// select: your picks only (the first state is the starting point, not a pick); `shown` is the module
	// the card shows, which is the agent's while you have picked none
	const pickKey = JSON.stringify(selection(s));
	const lastPick = useRef<string>(undefined);
	useEffect(() => {
		if (!log) return;
		const was = lastPick.current;
		lastPick.current = pickKey;
		if (was === undefined || was === pickKey) return;
		const { s: now, seq: at } = latest.current;
		log.log("select", {
			...(JSON.parse(pickKey) as Record<string, unknown>),
			shown: now.view === "modules" ? now.sel : null,
			seq: at ?? null,
		});
	}, [log, pickKey]);

	// "Noted" fades after a while; a new press restarts it
	const notedTimer = useRef(0);
	useEffect(() => () => clearTimeout(notedTimer.current), []);
	const flag = () => {
		flags.current++;
		log?.log("error_flag", { ...screenDetail(s, seq), count: flags.current });
		announce("Noted: you think there is an error");
		setNoted(true);
		clearTimeout(notedTimer.current);
		notedTimer.current = window.setTimeout(() => setNoted(false), NOTED_MS);
	};

	const pick = (value: number) => {
		if (value === confidence) return;
		log?.log("confidence", { value, previous: confidence ?? null, view: s.view, seq: seq ?? null });
		setConfidence(value);
	};

	const warning =
		problem ??
		(status === "refused"
			? "The server refused a log entry"
			: status === "retrying"
				? "Log not saved yet: retrying"
				: undefined);
	useEffect(() => {
		if (warning) announce(warning);
	}, [warning]);

	return (
		<section id="study" className="study" aria-label="Study" ref={ref}>
			<span className="study-at">
				<span className="study-probe">{probe === undefined ? "No probe" : `Probe ${probe}`}</span>
				<span className="study-time mono" role="timer">
					<Icon name="clock" size={14} />
					<span className="sr-only">Time since the page opened: </span>
					{elapsed(ms)}
				</span>
			</span>
			<span className="study-flag">
				<button type="button" className="btn study-err" data-k="study-err" onClick={flag}>
					<Icon name="flag" size={16} />I think there is an error
				</button>
				{/* its room is kept while it is not shown, so the picker beside it never jumps */}
				<span className="study-noted" aria-hidden="true" data-on={noted}>
					<Icon name="check" size={14} />
					Noted
				</span>
			</span>
			<span className="study-conf">
				<span className="study-conf-l" id="studyConf">
					Confidence
				</span>
				<span className="study-scale">
					<span className="study-end" aria-hidden="true">
						low
					</span>
					<span className="fgrp" role="radiogroup" aria-labelledby="studyConf" aria-describedby="studyConfD">
						{LEVELS.map((v) => (
							// biome-ignore lint/a11y/useSemanticElements: the panel's chip radios (roving tabindex, arrow keys in ui.keydown)
							<button
								type="button"
								key={v}
								className="fc"
								role="radio"
								aria-checked={confidence === v}
								tabIndex={(confidence ?? 1) === v ? 0 : -1}
								data-k={`study-c${v}`}
								onClick={(e) => {
									pick(v);
									e.currentTarget.focus();
								}}
							>
								{v}
							</button>
						))}
					</span>
					<span className="study-end" aria-hidden="true">
						high
					</span>
				</span>
				<span id="studyConfD" className="sr-only">
					1 is low, 5 is high
				</span>
			</span>
			{warning ? (
				<span className="study-warn">
					<Icon name="x" size={14} />
					{warning}
				</span>
			) : null}
		</section>
	);
}
