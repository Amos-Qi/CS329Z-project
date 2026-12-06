/**
 * Study mode's log (`?study=1&probe=<seq>&pid=P03&trace=T2`): what the participant does is posted, one
 * event at a time, to `POST /api/study/log` (StudyEntry in @vcm/protocol; the server appends it to
 * `<VCM_STUDY_DIR>/<pid>.jsonl`, outside the repository). Kinds: `open` (the run opened), `view` (the
 * view or the replay position on screen changed), `select` (you picked a module, a log row, an
 * evidence tab), `error_flag` ("I think there is an error"), `confidence` (1-5), `reveal` (the
 * facilitator lifted the probe clamp), `close` (the page went away, or the run was left; sent with
 * sendBeacon).
 *
 * Without study mode nothing is logged, and with study mode but a missing probe or a malformed pid or
 * trace nothing is either: the strip says why, so the facilitator sees it before handing over. A probe
 * that cannot be used (none, or past the run's end) also holds the replay at the first event
 * (studyHold), so a bad link never shows the participant the run's outcome. Events are sent in order;
 * one that fails to arrive is kept and sent again (after a while, or before the next event), and on
 * close the ones still waiting go out with the close.
 */

import {
	STUDY_MAX_BYTES,
	STUDY_PID,
	STUDY_TRACE,
	type StudyEntry,
	type StudyKind,
	type TraceEvent,
} from "@vcm/protocol";
import { withToken } from "./api.ts";
import type { Route } from "./route.ts";
import type { UiState } from "./state/ui.ts";

export type { StudyEntry, StudyKind };

/** The fields every entry of one session carries. */
export interface StudySetup {
	pid: string;
	trace: string;
	probe: number;
	run: string;
}

/**
 * For a study-mode run: the log's setup, or why nothing can be logged. Undefined outside study mode or
 * without a run.
 */
export function studySetup(route: Route): { setup: StudySetup } | { problem: string } | undefined {
	if (!route.study || !route.runId) return undefined;
	const { pid, trace, probe } = route;
	if (probe === undefined) return { problem: "Not logging: the address has no probe (probe=<seq>)" };
	if (!pid || !STUDY_PID.test(pid))
		return { problem: `Not logging: pid ${pid ? `"${pid}"` : "is missing"} (like P03)` };
	if (!trace || !STUDY_TRACE.test(trace))
		return { problem: `Not logging: trace ${trace ? `"${trace}"` : "is missing"} (like T2)` };
	return { setup: { pid, trace, probe, run: route.runId } };
}

/**
 * Where study mode holds the replay (until the facilitator's reveal): at the probe, or at the first
 * event when the probe cannot be used, so a mistyped link fails closed instead of showing the run's
 * outcome. Unusable: no probe in the address, or a probe past the last event of a run that has ended
 * (`ended`: the server no longer holds it, so no more events come). Until that is known (`ended`
 * undefined, the trace still arriving) a probe past the events so far holds at the first event too,
 * without a problem yet; a live run (`ended` false) may still reach it. `problem` (for the strip) says
 * why the replay is held at the first event; nothing is logged then.
 */
export function studyHold(
	probe: number | undefined,
	events: readonly Pick<TraceEvent, "seq">[],
	ended: boolean | undefined,
): { at: number; problem?: string } {
	const first = events[0]?.seq ?? 0;
	if (probe === undefined)
		return { at: first, problem: "Held at the first event, not logging: the address has no probe (probe=<seq>)" };
	const last = events.at(-1)?.seq;
	if (last === undefined || probe <= last || ended === false) return { at: probe };
	if (ended === undefined) return { at: first };
	return {
		at: first,
		problem: `Held at the first event, not logging: probe ${probe} is past the run's last event (${last})`,
	};
}

/** `mm:ss` for elapsed milliseconds (minutes are not capped). */
export function elapsed(ms: number): string {
	const s = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
	return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** The UI state study entries describe. */
export type StudyScreen = Pick<UiState, "view" | "sel" | "pinned" | "lcur" | "lexp" | "evOpen" | "evTab">;

/**
 * What is on screen, for `error_flag` and `close`: the view, the replay position (seq of the last event
 * shown), the module the card shows (`sel`, and `pinned` when you picked it), the current and the
 * expanded log row, and the open evidence tab.
 */
export function screenDetail(s: StudyScreen, seq: number | undefined): Record<string, unknown> {
	return {
		view: s.view,
		seq: seq ?? null,
		sel: s.view === "modules" ? s.sel : null,
		pinned: s.view === "modules" && s.pinned,
		row: s.view === "log" ? s.lcur : null,
		open: s.view === "log" ? s.lexp : null,
		ev: s.view === "modules" && s.evOpen ? s.evTab : null,
	};
}

/** What you picked, for `select` (only your picks: the card following the agent is not a selection). */
export function selection(s: StudyScreen): Record<string, unknown> {
	return s.view === "modules"
		? { view: s.view, sel: s.pinned ? s.sel : null, ev: s.evOpen ? s.evTab : null }
		: { view: s.view, row: s.lcur, open: s.lexp };
}

/** One entry; `t` is ms since the page loaded. */
export function studyEntry(
	setup: StudySetup,
	kind: StudyKind,
	detail: Record<string, unknown>,
	t: number,
	at: Date,
): StudyEntry {
	return { ...setup, kind, t: Math.max(0, Math.round(t)), at: at.toISOString(), detail };
}

/** The entry as a request body; a detail that would make it too big for the server is dropped. */
export function entryBody(entry: StudyEntry): string {
	const body = JSON.stringify(entry);
	if (new TextEncoder().encode(body).length <= STUDY_MAX_BYTES) return body;
	return JSON.stringify({ ...entry, detail: { truncated: true } });
}

/** How entries leave the page. */
export interface StudyTransport {
	/** POSTs one body: `ok`, `rejected` (the server refused it: drop it) or `failed` (try again later). */
	post(body: string): Promise<"ok" | "rejected" | "failed">;
	/** Queues one body for the browser to send as the page goes away (navigator.sendBeacon). */
	beacon(body: string): boolean;
}

/**
 * POST /api/study/log, and sendBeacon for the page going away. A server token (api.ts) goes in the
 * query, since sendBeacon cannot set headers (study mode normally runs without one).
 */
export const httpTransport: StudyTransport = {
	post: (body) =>
		fetch(withToken("/api/study/log"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
			keepalive: true,
		}).then(
			(res) => (res.ok ? "ok" : res.status >= 400 && res.status < 500 && res.status !== 404 ? "rejected" : "failed"),
			() => "failed",
		),
	beacon: (body) => {
		try {
			return navigator.sendBeacon(withToken("/api/study/log"), new Blob([body], { type: "application/json" }));
		} catch {
			return false;
		}
	},
};

/** Whether the log is keeping up: `ok`, `retrying` (an event has not arrived yet), `refused` (the server said no). */
export type StudyLogStatus = "ok" | "retrying" | "refused";

/** Clock for entries: ms since load, and the date. */
export interface StudyClock {
	now(): number;
	date(): Date;
}

const pageClock: StudyClock = { now: () => performance.now(), date: () => new Date() };

/** After a send fails: the first retry's wait, doubled after each failure in a row up to the most. */
export const RETRY_MS = 2000;
export const RETRY_MAX_MS = 30_000;

/** One session's log. */
export class StudyLog {
	private waiting: string[] = [];
	private sending = false;
	private opened = false;
	private closed = false;
	private retry: ReturnType<typeof setTimeout> | undefined;
	private failures = 0;
	private listeners = new Set<() => void>();
	private transport: StudyTransport;
	private clock: StudyClock;
	readonly setup: StudySetup;
	status: StudyLogStatus = "ok";

	constructor(setup: StudySetup, transport: StudyTransport = httpTransport, clock: StudyClock = pageClock) {
		this.setup = setup;
		this.transport = transport;
		this.clock = clock;
	}

	/** Logs one event and sends it (after any still waiting). Returns the entry. */
	log(kind: StudyKind, detail: Record<string, unknown> = {}): StudyEntry {
		const entry = this.queue(kind, detail);
		void this.flush();
		return entry;
	}

	/** Logs one event without sending it yet: it goes with the next send, or with close. Returns the entry. */
	queue(kind: StudyKind, detail: Record<string, unknown> = {}): StudyEntry {
		const entry = studyEntry(this.setup, kind, detail, this.clock.now(), this.clock.date());
		this.waiting.push(entryBody(entry));
		return entry;
	}

	/** `open`, once per session (a remounted strip does not log it again). */
	open(detail: Record<string, unknown>): void {
		if (this.opened) return;
		this.opened = true;
		this.log("open", detail);
	}

	/** `close` as the page goes away (or the run is left): it and every event still waiting go out by beacon. Once. */
	close(detail: Record<string, unknown>): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.retry);
		this.retry = undefined;
		const entry = studyEntry(this.setup, "close", detail, this.clock.now(), this.clock.date());
		const out = [...this.waiting, entryBody(entry)];
		this.waiting = [];
		for (const body of out) this.transport.beacon(body);
	}

	/**
	 * Sends the waiting events in order; stops at one that fails, and tries again after a while (sooner
	 * if another event is logged), waiting longer after each failure in a row.
	 */
	async flush(): Promise<void> {
		if (this.sending) return;
		this.sending = true;
		clearTimeout(this.retry);
		this.retry = undefined;
		try {
			while (this.waiting.length) {
				const body = this.waiting[0] as string;
				const result = await this.transport.post(body);
				if (result === "failed") {
					this.setStatus("retrying");
					this.retryLater();
					return;
				}
				this.failures = 0;
				// the closing beacon may have taken the queue meanwhile
				if (this.waiting[0] === body) this.waiting.shift();
				this.setStatus(result === "ok" ? (this.status === "refused" ? "refused" : "ok") : "refused");
			}
		} finally {
			this.sending = false;
		}
	}

	subscribe = (fn: () => void): (() => void) => {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	};

	getStatus = (): StudyLogStatus => this.status;

	private retryLater(): void {
		if (this.closed) return;
		const delay = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** this.failures);
		this.failures++;
		this.retry = setTimeout(() => {
			this.retry = undefined;
			void this.flush();
		}, delay);
	}

	private setStatus(status: StudyLogStatus): void {
		if (status === this.status) return;
		this.status = status;
		for (const fn of this.listeners) fn();
	}
}
