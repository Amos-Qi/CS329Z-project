/**
 * Replay over a trace (the app shell's position state, the harness bar's scrubber): which events are
 * shown, and the scrubber's commands. Pure, so the study's probe clamp can be tested without a page.
 *
 * The position is a seq (the last event shown) or null (follow the end). A probe (study mode) is a
 * limit: the replay never shows an event after it, whatever asks (the address, the slider and its
 * keys, previous/next, End, playback), until the facilitator lifts it.
 */

import type { TraceEvent } from "@vcm/protocol";
import type { ReplayControl } from "./components/Harness.tsx";
import { clock } from "./model/format.ts";

/** Playback pace: the real gap between two events, kept readable (never a blur, never a long wait). */
export const PLAY_MIN_MS = 300;
export const PLAY_MAX_MS = 1200;

/** Number of events up to and including seq `at` (events are in seq order). */
export function countUpTo(events: readonly Pick<TraceEvent, "seq">[], at: number): number {
	return events.findLastIndex((e) => e.seq <= at) + 1;
}

/**
 * How many events may be shown (`limit`: up to and including the probe's, or all without a probe) and
 * how many are (`count`) at position `at`.
 */
export function replayWindow(
	events: readonly Pick<TraceEvent, "seq">[],
	at: number | null,
	probe?: number,
): { count: number; limit: number } {
	const limit = probe === undefined ? events.length : countUpTo(events, probe);
	const count = Math.min(at === null ? events.length : countUpTo(events, at), limit);
	return { count, limit };
}

/**
 * The position to keep for scrubber index `pos`, held inside the first `limit` events: that event's
 * seq, or null when it is the newest event (follow the end as new events arrive).
 */
export function positionAt(events: readonly Pick<TraceEvent, "seq">[], pos: number, limit: number): number | null {
	const p = Math.min(Math.max(0, pos), limit - 1);
	if (p >= events.length - 1) return null;
	return events[p]?.seq ?? null;
}

/** Playback's next step from `count` shown events: the position and the wait before it; none at the limit. */
export function playStep(
	events: readonly Pick<TraceEvent, "seq" | "t">[],
	count: number,
	limit: number,
): { at: number | null; delay: number } | undefined {
	const next = events[count];
	if (!next || count >= limit) return undefined;
	const cur = events[count - 1];
	const gap = cur ? next.t - cur.t : 0;
	return {
		at: positionAt(events, count, limit),
		delay: Math.min(PLAY_MAX_MS, Math.max(PLAY_MIN_MS, gap)),
	};
}

/** What replayControl() reads and calls. */
export interface ReplayInput {
	events: readonly TraceEvent[];
	/** replayWindow() at the current position. */
	count: number;
	limit: number;
	playing: boolean;
	/** The server holds the run (new events can still arrive at its end). */
	live: boolean;
	setAt(at: number | null): void;
	setPlaying(on: boolean): void;
	/** Closes an open popover (scrubbing moves what it was about). */
	dismissPop(): void;
}

/**
 * The scrubber's state and commands; undefined before the trace arrives. With a probe the scrubber
 * ends at the probe: its length, the slider's range, "End" and Play all stop there, and it never says
 * "Live" (the probe is not the run's end).
 */
export function replayControl(r: ReplayInput): ReplayControl | undefined {
	const { events, count, limit } = r;
	if (!events.length) return undefined;
	const start = events[0]?.t ?? 0;
	const lastT = events[count - 1]?.t ?? start;
	return {
		length: limit,
		pos: Math.max(0, count - 1),
		atEnd: count >= limit,
		playing: r.playing,
		clock: clock(lastT - start),
		live: r.live && limit === events.length,
		seek: (p) => {
			r.setPlaying(false);
			r.dismissPop();
			r.setAt(positionAt(events, p, limit));
		},
		play: () => {
			if (limit < 2) return;
			r.dismissPop();
			if (count >= limit) r.setAt(events[0]?.seq ?? null);
			r.setPlaying(true);
		},
		pause: () => r.setPlaying(false),
		toLive: () => {
			r.setPlaying(false);
			r.setAt(positionAt(events, limit - 1, limit));
		},
	};
}
