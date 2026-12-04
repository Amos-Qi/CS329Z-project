import { fileURLToPath } from "node:url";
import { checkStudyEntry, STUDY_MAX_BYTES, type TraceEvent } from "@vcm/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Harness, type ReplayControl } from "../src/components/Harness.tsx";
import { Home } from "../src/components/Home.tsx";
import { StudyStrip } from "../src/components/StudyStrip.tsx";
import {
	countUpTo,
	PLAY_MAX_MS,
	PLAY_MIN_MS,
	playStep,
	positionAt,
	replayControl,
	replayWindow,
} from "../src/replay.ts";
import { parseRoute } from "../src/route.ts";
import { DEFAULT_SKIN, initialSkin, SKIN_KEY } from "../src/skins/index.ts";
import { bindActions, type Ui, type UiState, UiStore } from "../src/state/ui.ts";
import {
	elapsed,
	entryBody,
	RETRY_MAX_MS,
	RETRY_MS,
	type StudyEntry,
	StudyLog,
	type StudyScreen,
	type StudySetup,
	type StudyTransport,
	screenDetail,
	selection,
	studyEntry,
	studyHold,
	studySetup,
} from "../src/study.ts";
import { headTags } from "../vite-skins.ts";

const TOY = "20261106-210005-toy-shop-discounts-misleading-doc";
const STUDY = `?run=${TOY}&view=modules&study=1&probe=41&pid=P03&trace=T2`;

describe("study route", () => {
	it("reads the study parameters", () => {
		expect(parseRoute(STUDY)).toEqual({
			runId: TOY,
			view: "modules",
			t: undefined,
			study: true,
			probe: 41,
			pid: "P03",
			trace: "T2",
			theme: "dark",
		});
		expect(parseRoute(`${STUDY.replace("view=modules", "view=log")}&theme=light`)).toMatchObject({
			view: "log",
			theme: "light",
		});
	});

	it("leaves the study parameters out of an ordinary route", () => {
		expect(parseRoute(`?run=${TOY}&view=raw&t=12&probe=41&pid=P03&trace=T2&theme=light`)).toEqual({
			runId: TOY,
			view: "raw",
			t: 12,
			study: false,
		});
		expect(parseRoute("?study=0&probe=4").study).toBe(false);
		expect(parseRoute("")).toEqual({ runId: undefined, view: "modules", t: undefined, study: false });
	});

	it("never opens the Raw view in study mode", () => {
		expect(parseRoute(STUDY.replace("view=modules", "view=raw")).view).toBe("modules");
	});

	it("opens a replay position past the probe at the probe, and keeps one before it", () => {
		expect(parseRoute(`${STUDY}&t=60`).t).toBe(41);
		expect(parseRoute(`${STUDY}&t=12`).t).toBe(12);
		expect(parseRoute(`${STUDY}&t=41`).t).toBe(41);
	});

	it("takes whole numbers only as positions and probes", () => {
		for (const bad of ["-1", "4.5", "x", "", "1e3", "41abc"]) {
			expect(parseRoute(`${STUDY.replace("probe=41", `probe=${bad}`)}`).probe).toBeUndefined();
			expect(parseRoute(`?run=r&t=${bad}`).t).toBeUndefined();
		}
		expect(parseRoute(`${STUDY.replace("probe=41", "probe=0")}`).probe).toBe(0);
	});

	it("logs only with study mode, a probe and well-formed ids", () => {
		expect(studySetup(parseRoute(STUDY))).toEqual({ setup: { pid: "P03", trace: "T2", probe: 41, run: TOY } });
		expect(studySetup(parseRoute(STUDY.replace("&study=1", "")))).toBeUndefined();
		expect(studySetup(parseRoute(STUDY.replace(`run=${TOY}&`, "")))).toBeUndefined();
		const problem = (q: string) => (studySetup(parseRoute(q)) as { problem: string }).problem;
		expect(problem(STUDY.replace("&probe=41", ""))).toMatch(/no probe/);
		expect(problem(STUDY.replace("pid=P03", "pid=P3"))).toMatch(/pid "P3" \(like P03\)/);
		expect(problem(STUDY.replace("&pid=P03", ""))).toMatch(/pid is missing/);
		expect(problem(STUDY.replace("trace=T2", "trace=T123"))).toMatch(/trace "T123"/);
		expect(problem(STUDY.replace("&trace=T2", ""))).toMatch(/trace is missing/);
	});
});

/** 67 events, seq 0..66, one second apart (the toy run's length). */
const events = Array.from({ length: 67 }, (_, seq) => ({ seq, t: 1_000_000 + seq * 1000 })) as TraceEvent[];

/** The scrubber at position `at` with probe `probe`, and what its commands set. */
function scrubber(at: number | null, probe?: number) {
	const { count, limit } = replayWindow(events, at, probe);
	const set: { at?: number | null; playing?: boolean } = {};
	const replay = replayControl({
		events,
		count,
		limit,
		playing: false,
		live: true,
		setAt: (v) => {
			set.at = v;
		},
		setPlaying: (v) => {
			set.playing = v;
		},
		dismissPop: () => {},
	}) as ReplayControl;
	return { replay, set, count, limit };
}

describe("the probe clamp", () => {
	it("shows the events up to and including the probe, whatever the position asks", () => {
		expect(countUpTo(events, 41)).toBe(42);
		expect(replayWindow(events, 41, 41)).toEqual({ count: 42, limit: 42 });
		expect(replayWindow(events, null, 41)).toEqual({ count: 42, limit: 42 });
		expect(replayWindow(events, 66, 41)).toEqual({ count: 42, limit: 42 });
		expect(replayWindow(events, 10, 41)).toEqual({ count: 11, limit: 42 });
		// before the trace arrives, nothing
		expect(replayWindow([], 41, 41)).toEqual({ count: 0, limit: 0 });
		// a probe past the end clamps nothing
		expect(replayWindow(events, null, 500)).toEqual({ count: 67, limit: 67 });
	});

	it("ends the scrubber at the probe: its length, its position, End, and never Live", () => {
		const { replay } = scrubber(41, 41);
		expect(replay).toMatchObject({ length: 42, pos: 41, atEnd: true, live: false });
		const back = scrubber(20, 41).replay;
		expect(back).toMatchObject({ length: 42, pos: 20, atEnd: false });
		// the slider's max and the next button read length and pos (Harness.tsx): max is the probe's index
		const html = renderToStaticMarkup(createElement(Harness, { study: true, replay }));
		expect(html).toMatch(/type="range" min="0" max="41"/);
		expect(html).toMatch(/aria-valuetext="[^"]*event 42 of 42"/);
		expect(html).toMatch(/aria-label="Next event"[^>]*aria-disabled="true"/);
	});

	it("never seeks past the probe: the slider, stepping, End", () => {
		const s = scrubber(41, 41);
		s.replay.seek(66);
		expect(s.set.at).toBe(41);
		s.replay.seek(s.replay.pos + 1);
		expect(s.set.at).toBe(41);
		s.replay.seek(-5);
		expect(s.set.at).toBe(0);
		const back = scrubber(12, 41);
		back.replay.toLive();
		expect(back.set).toEqual({ at: 41, playing: false });
		back.replay.seek(13);
		expect(back.set.at).toBe(13);
		expect(positionAt(events, 1000, 42)).toBe(41);
	});

	it("plays up to the probe and stops there; Play at the probe starts again from the first event", () => {
		expect(playStep(events, 41, 42)).toEqual({ at: 41, delay: 1000 });
		expect(playStep(events, 42, 42)).toBeUndefined();
		const s = scrubber(41, 41);
		s.replay.play();
		expect(s.set).toEqual({ at: 0, playing: true });
		const mid = scrubber(30, 41);
		mid.replay.play();
		expect(mid.set).toEqual({ playing: true });
	});

	it("lifted (the reveal) or without a probe, runs to the end and follows it", () => {
		const s = scrubber(41);
		expect(s.replay).toMatchObject({ length: 67, pos: 41, atEnd: false, live: true });
		s.replay.toLive();
		expect(s.set.at).toBeNull();
		s.replay.seek(66);
		expect(s.set.at).toBeNull();
		expect(playStep(events, 42, 67)).toEqual({ at: 42, delay: 1000 });
		expect(playStep(events, 66, 67)).toEqual({ at: null, delay: 1000 });
		expect(playStep(events, 67, 67)).toBeUndefined();
	});

	it("fails closed: a probe that cannot be used holds the replay at the first event, and says why", () => {
		// a usable probe: held there, no problem, whether or not the run has ended
		expect(studyHold(41, events, true)).toEqual({ at: 41 });
		expect(studyHold(66, events, true)).toEqual({ at: 66 });
		expect(studyHold(0, events, undefined)).toEqual({ at: 0 });
		// no probe (missing or malformed in the address): the first event, from the start
		const none = studyHold(undefined, events, true);
		expect(none.at).toBe(0);
		expect(none.problem).toMatch(/^Held at the first event, not logging: the address has no probe/);
		expect(studyHold(undefined, [], undefined)).toMatchObject({ at: 0, problem: expect.any(String) });
		// past the end of a run that has ended
		const past = studyHold(999, events, true);
		expect(past).toEqual({
			at: 0,
			problem: "Held at the first event, not logging: probe 999 is past the run's last event (66)",
		});
		expect(studyHold(67, events, true).problem).toMatch(/probe 67 is past/);
		// past the events so far while the trace is still arriving: held, nothing said yet
		expect(studyHold(999, events, undefined)).toEqual({ at: 0 });
		// a live run may still reach it
		expect(studyHold(999, events, false)).toEqual({ at: 999 });
		// what the replay shows held there: one event, and a scrubber that cannot move or play
		const held = scrubber(null, none.at);
		expect(held.count).toBe(1);
		expect(held.replay).toMatchObject({ length: 1, pos: 0, atEnd: true, live: false });
		held.replay.seek(66);
		expect(held.set.at).toBe(0);
		const still = scrubber(null, none.at);
		still.replay.play();
		expect(still.set).toEqual({});
		expect(scrubber(999, past.at).count).toBe(1);
	});

	it("keeps playback's pace readable", () => {
		const uneven = [
			{ seq: 0, t: 0 },
			{ seq: 1, t: 10 },
			{ seq: 2, t: 60_000 },
		] as TraceEvent[];
		expect(playStep(uneven, 1, 3)?.delay).toBe(PLAY_MIN_MS);
		expect(playStep(uneven, 2, 3)?.delay).toBe(PLAY_MAX_MS);
	});
});

const setup: StudySetup = { pid: "P03", trace: "T2", probe: 41, run: TOY };

/** A transport that records what it sends; `answers` are the POST results in order (then ok). */
function recorder(answers: ("ok" | "rejected" | "failed")[] = []) {
	const posted: StudyEntry[] = [];
	const beacons: StudyEntry[] = [];
	const transport: StudyTransport = {
		post: async (body) => {
			const answer = answers.shift() ?? "ok";
			if (answer === "ok") posted.push(JSON.parse(body));
			return answer;
		},
		beacon: (body) => beacons.push(JSON.parse(body)) > 0,
	};
	return { transport, posted, beacons };
}

const clockAt = (ms: number) => {
	let now = ms;
	return {
		clock: { now: () => now, date: () => new Date(Date.UTC(2026, 11, 5, 14, 0, 0) + now) },
		advance: (by: number) => {
			now += by;
		},
	};
};

const settle = () => new Promise((r) => setTimeout(r, 0));

const screen = (over: Partial<StudyScreen> = {}): StudyScreen => ({
	view: "modules",
	sel: "M2",
	pinned: false,
	lcur: null,
	lexp: null,
	evOpen: false,
	evTab: "steps",
	...over,
});

describe("the study log", () => {
	it("posts each event as {pid, trace, probe, run, kind, t, at, detail}, in order", async () => {
		const { transport, posted } = recorder();
		const { clock, advance } = clockAt(1234.6);
		const log = new StudyLog(setup, transport, clock);
		log.open({ view: "modules" });
		advance(5000);
		log.log("error_flag", screenDetail(screen({ pinned: true }), 41));
		advance(1000);
		log.log("confidence", { value: 4, previous: null, view: "modules", seq: 41 });
		await settle();
		expect(posted).toEqual([
			{ ...setup, kind: "open", t: 1235, at: "2026-12-05T14:00:01.234Z", detail: { view: "modules" } },
			{
				...setup,
				kind: "error_flag",
				t: 6235,
				at: "2026-12-05T14:00:06.234Z",
				detail: { view: "modules", seq: 41, sel: "M2", pinned: true, row: null, open: null, ev: null },
			},
			{
				...setup,
				kind: "confidence",
				t: 7235,
				at: "2026-12-05T14:00:07.234Z",
				detail: { value: 4, previous: null, view: "modules", seq: 41 },
			},
		]);
		// every entry is one the server takes
		for (const entry of posted) expect(checkStudyEntry(entry)).toEqual({ entry });
	});

	it("logs open once, however often the strip mounts", async () => {
		const { transport, posted } = recorder();
		const log = new StudyLog(setup, transport, clockAt(0).clock);
		log.open({ view: "log" });
		log.open({ view: "log" });
		await settle();
		expect(posted.map((e) => e.kind)).toEqual(["open"]);
	});

	it("keeps an event that did not arrive and sends it again before the next one", async () => {
		const { transport, posted } = recorder(["failed"]);
		const log = new StudyLog(setup, transport, clockAt(0).clock);
		const seen: string[] = [];
		log.subscribe(() => seen.push(log.status));
		log.log("view", { view: "modules", seq: 41 });
		await settle();
		expect(posted).toEqual([]);
		expect(log.status).toBe("retrying");
		log.log("select", { view: "modules", sel: "M1", ev: null, seq: 41 });
		await settle();
		expect(posted.map((e) => e.kind)).toEqual(["view", "select"]);
		expect(log.status).toBe("ok");
		expect(seen).toEqual(["retrying", "ok"]);
	});

	it("tries an event that did not arrive again after a while, waiting longer each time, until it arrives", async () => {
		vi.useFakeTimers();
		try {
			const { transport, posted } = recorder(["failed", "failed"]);
			const log = new StudyLog(setup, transport, clockAt(0).clock);
			log.log("confidence", { value: 4, previous: null, view: "modules", seq: 41 });
			await vi.advanceTimersByTimeAsync(0);
			expect(log.status).toBe("retrying");
			// the first retry fails too; the next one waits twice as long
			await vi.advanceTimersByTimeAsync(RETRY_MS);
			expect(posted).toEqual([]);
			await vi.advanceTimersByTimeAsync(2 * RETRY_MS - 1);
			expect(posted).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(posted.map((e) => e.kind)).toEqual(["confidence"]);
			expect(log.status).toBe("ok");
			// nothing left to retry
			await vi.advanceTimersByTimeAsync(RETRY_MAX_MS * 2);
			expect(posted).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops retrying once closed: the close beacon carries what was waiting", async () => {
		vi.useFakeTimers();
		try {
			const { transport, posted, beacons } = recorder(["failed"]);
			const log = new StudyLog(setup, transport, clockAt(0).clock);
			log.log("reveal", { seq: 41 });
			await vi.advanceTimersByTimeAsync(0);
			log.close({ flags: 0 });
			await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
			expect(posted).toEqual([]);
			expect(beacons.map((e) => e.kind)).toEqual(["reveal", "close"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("queues an event without sending it: it goes with the next send, or with close", async () => {
		const { transport, posted, beacons } = recorder();
		const log = new StudyLog(setup, transport, clockAt(0).clock);
		log.queue("confidence", { value: 3, previous: null, view: "modules", seq: 41 });
		await settle();
		expect(posted).toEqual([]);
		log.close({ confidence: 3 });
		expect(beacons.map((e) => e.kind)).toEqual(["confidence", "close"]);
		const next = new StudyLog(setup, transport, clockAt(0).clock);
		next.queue("select", { view: "modules", sel: "M1", ev: null, seq: 41 });
		next.log("error_flag", {});
		await settle();
		await settle();
		expect(posted.map((e) => e.kind)).toEqual(["select", "error_flag"]);
	});

	it("drops an event the server refuses, and says so from then on", async () => {
		const { transport, posted } = recorder(["rejected"]);
		const log = new StudyLog(setup, transport, clockAt(0).clock);
		log.log("view", { view: "modules", seq: 41 });
		log.log("view", { view: "modules", seq: 40 });
		await settle();
		await settle();
		expect(posted.map((e) => e.detail.seq)).toEqual([40]);
		expect(log.status).toBe("refused");
	});

	it("sends close, and every event still waiting, by beacon as the page goes away; once", async () => {
		const { transport, posted, beacons } = recorder(["failed"]);
		const log = new StudyLog(setup, transport, clockAt(0).clock);
		log.log("reveal", { seq: 41 });
		await settle();
		log.close({ ...screenDetail(screen({ view: "log", lcur: "a:M2.3" }), 50), confidence: 3, flags: 2 });
		log.close({});
		expect(posted).toEqual([]);
		expect(beacons.map((e) => e.kind)).toEqual(["reveal", "close"]);
		expect(beacons[1]?.detail).toEqual({
			view: "log",
			seq: 50,
			sel: null,
			pinned: false,
			row: "a:M2.3",
			open: null,
			ev: null,
			confidence: 3,
			flags: 2,
		});
	});

	it("keeps an entry within the server's size limit", () => {
		const entry = studyEntry(setup, "select", { pad: "x".repeat(STUDY_MAX_BYTES) }, 10, new Date(0));
		const body = JSON.parse(entryBody(entry));
		expect(body).toEqual({ ...entry, detail: { truncated: true } });
		const small = studyEntry(setup, "select", { sel: "M1" }, -3, new Date(0));
		expect(JSON.parse(entryBody(small))).toEqual({
			...setup,
			kind: "select",
			t: 0,
			at: "1970-01-01T00:00:00.000Z",
			detail: { sel: "M1" },
		});
	});

	it("describes the screen per view: module, evidence tab, log rows", () => {
		expect(screenDetail(screen({ pinned: true, evOpen: true, evTab: "diff" }), 41)).toEqual({
			view: "modules",
			seq: 41,
			sel: "M2",
			pinned: true,
			row: null,
			open: null,
			ev: "diff",
		});
		expect(screenDetail(screen({ view: "log", lcur: "a:M1.2", lexp: "a:M1.2" }), undefined)).toMatchObject({
			view: "log",
			seq: null,
			sel: null,
			row: "a:M1.2",
			open: "a:M1.2",
		});
		// selection counts your picks, not the card following the agent
		expect(selection(screen())).toEqual({ view: "modules", sel: null, ev: null });
		expect(selection(screen({ pinned: true, evOpen: true }))).toEqual({ view: "modules", sel: "M2", ev: "steps" });
		expect(selection(screen({ view: "log", lcur: "r1" }))).toEqual({ view: "log", row: "r1", open: null });
	});

	it("shows the time as mm:ss", () => {
		expect(elapsed(0)).toBe("00:00");
		expect(elapsed(59_999)).toBe("00:59");
		expect(elapsed(61_000)).toBe("01:01");
		expect(elapsed(3_725_000)).toBe("62:05");
		expect(elapsed(Number.NaN)).toBe("00:00");
	});
});

/** A UI for rendering (state from a fresh store). */
function fakeUi(over: Partial<UiState> = {}): Ui {
	const store = new UiStore({ theme: "dark", ...over });
	return { ...bindActions(store), s: { ...store.state, sel: null } };
}

describe("study mode on screen", () => {
	it("the strip: probe, timer, the error button, a labelled 1-5 radio group", () => {
		const html = renderToStaticMarkup(createElement(StudyStrip, { ui: fakeUi(), probe: 41, seq: 41 }));
		expect(html).toMatch(/^<section id="study" class="study" aria-label="Study">/);
		expect(html).toContain(">Probe 41<");
		expect(html).toMatch(/role="timer">.*Time since the page opened: <\/span>\d\d:\d\d<\/span>/);
		expect(html).toMatch(
			/<button type="button" class="btn study-err" data-k="study-err">.*I think there is an error<\/button>/,
		);
		expect(html).toMatch(/role="radiogroup" aria-labelledby="studyConf" aria-describedby="studyConfD"/);
		expect(html).toMatch(/id="studyConf">Confidence</);
		expect(html).toMatch(/id="studyConfD" class="sr-only">1 is low, 5 is high</);
		const radios = [
			...html.matchAll(
				/<button type="button" class="fc" role="radio" aria-checked="false" tabindex="(-?\d)" data-k="study-c(\d)">(\d)<\/button>/g,
			),
		];
		expect(radios.map((m) => [m[1], m[2], m[3]])).toEqual([
			["0", "1", "1"],
			["-1", "2", "2"],
			["-1", "3", "3"],
			["-1", "4", "4"],
			["-1", "5", "5"],
		]);
		expect(html).not.toContain("study-warn");
	});

	it("the strip says when nothing is logged", () => {
		const html = renderToStaticMarkup(
			createElement(StudyStrip, { ui: fakeUi(), problem: "Not logging: the address has no probe (probe=<seq>)" }),
		);
		expect(html).toContain(">No probe<");
		expect(html).toMatch(/class="study-warn">.*Not logging: the address has no probe/);
	});

	it("the harness: no Runs, view switch, theme toggle or skin switch, and no t key in its key list", () => {
		const replay = scrubber(41, 41).replay;
		const props = { ui: fakeUi(), onBack: () => {}, replay };
		const study = renderToStaticMarkup(createElement(Harness, { ...props, study: true }));
		const plain = renderToStaticMarkup(createElement(Harness, { ...props, study: false }));
		for (const k of ["hback", "hv-modules", "hv-raw", "htheme", "hskin"]) {
			expect(plain).toContain(`data-k="${k}"`);
			expect(study).not.toContain(`data-k="${k}"`);
		}
		expect(study).toContain('data-k="hscrub"');
		expect(study).toContain('data-k="hmotion"');
		expect(study).toContain('data-tip="Keys: j/k move · Enter open · Esc back"');
		// Home in study mode: nothing to switch, so no key list either
		const home = renderToStaticMarkup(createElement(Harness, { study: true, theme: "dark", onTheme: () => {} }));
		expect(home).not.toContain("htheme");
		expect(home).toContain('<span class="harness-tag">Harness</span>');
	});

	it("Home leaves the skin chooser out", () => {
		vi.stubGlobal("fetch", () => new Promise(() => {}));
		try {
			const headings = (study: boolean) =>
				[...renderToStaticMarkup(createElement(Home, { onOpen: () => {}, study })).matchAll(/<h2 id="(\w+)">/g)].map(
					(m) => m[1],
				);
			expect(headings(false)).toEqual(["hStart", "hRuns", "hLook"]);
			expect(headings(true)).toEqual(["hStart", "hRuns"]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("study mode pins the skin", () => {
	/** Runs `pick` with this address and a remembered skin; what it chose, and what it remembered or rewrote. */
	function withPage<T>(search: string, remembered: string, pick: () => T) {
		const stored = new Map([[SKIN_KEY, remembered]]);
		const replaced: string[] = [];
		const root = { dataset: {} as Record<string, string> };
		vi.stubGlobal("location", new URL(`http://localhost/${search}`));
		vi.stubGlobal("history", {
			state: null,
			replaceState: (_: unknown, __: string, url: URL) => replaced.push(String(url)),
		});
		vi.stubGlobal("localStorage", {
			getItem: (k: string) => stored.get(k) ?? null,
			setItem: (k: string, v: string) => stored.set(k, v),
		});
		vi.stubGlobal("document", { documentElement: root, querySelectorAll: () => [], write: () => {} });
		try {
			return { chose: pick(), remembered: stored.get(SKIN_KEY), replaced, root };
		} finally {
			vi.unstubAllGlobals();
		}
	}

	it("the app: ?skin= or the default, never the remembered one; not remembered, kept in the address", () => {
		expect(withPage(`${STUDY}&skin=corporate`, "ghibli", initialSkin)).toEqual({
			chose: "corporate",
			remembered: "ghibli",
			replaced: [],
			root: { dataset: {} },
		});
		expect(withPage(STUDY, "ghibli", initialSkin).chose).toBe(DEFAULT_SKIN);
		expect(withPage(`${STUDY}&skin=nope`, "ghibli", initialSkin).chose).toBe(DEFAULT_SKIN);
		// outside study mode: ?skin= is remembered and dropped from the address, as before
		const plain = withPage("?run=r&skin=corporate", "ghibli", initialSkin);
		expect(plain).toMatchObject({ chose: "corporate", remembered: "corporate" });
		expect(plain.replaced).toEqual(["http://localhost/?run=r"]);
		expect(withPage("?run=r", "ghibli", initialSkin).chose).toBe("ghibli");
	});

	it("index.html's script makes the same choice before the first paint", () => {
		const src = fileURLToPath(new URL("../src/", import.meta.url));
		const script = headTags(src).find((t) => t.tag === "script")?.children as string;
		const run = (search: string, remembered: string) =>
			withPage(search, remembered, () => {
				new Function(script)();
				return document.documentElement.dataset.skin;
			}).chose;
		expect(run(`${STUDY}&skin=corporate`, "ghibli")).toBe("corporate");
		expect(run(STUDY, "ghibli")).toBe(DEFAULT_SKIN);
		expect(run("?run=r", "ghibli")).toBe("ghibli");
	});
});
