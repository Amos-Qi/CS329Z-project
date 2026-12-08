/**
 * RunManager's recorded runs (manager.ts): app runs in runsDir, Harbor trials listed in place from
 * runsDir/harbor/<job>/<trial>/agent/vcm/trace.jsonl (hand-written fixtures in the layout of
 * evals/harbor/README.md; no Docker, no model), and a run list that one unreadable trace cannot break.
 * Then the shutdown: every run ended and disposed, and no run started once it began (faux agents).
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import type { RunSummary, TraceEvent } from "@vcm/protocol";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { config } from "../src/config.ts";
import { RunManager } from "../src/manager.ts";
import type { Run } from "../src/run.ts";
import type { SessionFactory } from "../src/session.ts";
import { call, fauxFactory, makeTask, PLAN, untilAborted, waitFor } from "./helpers.ts";

vi.mock("node:fs", async () => {
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	return { ...actual, readFileSync: vi.fn(actual.readFileSync), readdirSync: vi.fn(actual.readdirSync) };
});

const APP_RUN = "20261205-120000-toy";

/** A small completed (or, with `ended: false`, unfinished) trace. */
function events(runId: string, taskId: string, t: number, ended = true): TraceEvent[] {
	return [
		{ type: "run_started", seq: 0, t, run: { runId, taskId, model: "faux/faux-1", workspace: "/w" }, prompt: "p" },
		{ type: "assistant_text", seq: 1, t: t + 1, attemptId: null, text: `${runId} at ${t}` },
		...(ended ? [{ type: "run_ended", seq: 2, t: t + 2, status: "completed" }] : []),
	] as TraceEvent[];
}

const jsonl = (list: TraceEvent[]) => `${list.map((e) => JSON.stringify(e)).join("\n")}\n`;

let runsDir: string;
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
	runsDir = mkdtempSync(join(tmpdir(), "vcm-manager-runs-"));
	warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	warn.mockRestore();
	rmSync(runsDir, { recursive: true, force: true });
});

const manager = () => new RunManager({ ...config, runsDir, tasksDir: join(runsDir, "no-tasks") }, {});

/** Writes `text` at `path` (relative to runsDir), creating its folders. */
function put(path: string, text: string): void {
	const file = join(runsDir, path);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, text);
}

/** An app run folder: runsDir/<runId>/trace.jsonl. */
function appRun(runId: string, list: TraceEvent[] | string = events(runId, "toy", 1000)): void {
	put(join(runId, "trace.jsonl"), typeof list === "string" ? list : jsonl(list));
}

/**
 * A Harbor trial: runsDir/harbor/<job>/<trial>/agent/vcm/trace.jsonl, and its result.json unless
 * `result` is undefined. Every Harbor trace says runId and taskId "harbor-task" (benchmark.ts).
 */
function harborTrial(job: string, trial: string, t: number, result?: unknown, trace?: string): TraceEvent[] {
	const list = events("harbor-task", "harbor-task", t);
	put(join("harbor", job, trial, "agent", "vcm", "trace.jsonl"), trace ?? jsonl(list));
	if (result !== undefined)
		put(join("harbor", job, trial, "result.json"), typeof result === "string" ? result : JSON.stringify(result));
	return list;
}

const RESULT = { task_name: "django__django-11099", verifier_result: { rewards: { reward: 0 } }, exception_info: null };

function badId(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return "no error";
}

describe("listing app runs and Harbor trials", () => {
	it("skips all Harbor discovery for app-only lists and preserves benchmark caches", () => {
		appRun(APP_RUN);
		harborTrial("job1", "trial1", 2000, RESULT);
		const m = manager();
		const dirs = vi.mocked(fs.readdirSync);
		dirs.mockClear();
		expect(m.listRuns("app").map((r) => r.runId)).toEqual([APP_RUN]);
		expect(dirs.mock.calls.map(([path]) => String(path))).toEqual([runsDir]);
		expect(m.listRuns()).toHaveLength(2);
		m.listRuns("app");
		const read = vi.mocked(fs.readFileSync);
		read.mockClear();
		expect(m.listRuns()).toHaveLength(2);
		expect(read).not.toHaveBeenCalled();
	});

	it("reuses unchanged summaries and refreshes changed traces, late rewards and deleted runs", () => {
		appRun(APP_RUN, events(APP_RUN, "toy", 1000, false));
		harborTrial("job1", "trial1", 2000, undefined, jsonl(events("harbor-task", "harbor-task", 2000, false)));
		const m = manager();
		const read = vi.mocked(fs.readFileSync);
		try {
			const first = m.listRuns();
			expect(first.map((r) => r.status)).toEqual(["incomplete", "incomplete"]);
			read.mockClear();
			expect(m.listRuns()).toEqual(first);
			expect(read).not.toHaveBeenCalled();

			appRun(APP_RUN);
			harborTrial("job1", "trial1", 2000);
			expect(m.listRuns().map((r) => r.status)).toEqual(["completed", "completed"]);
			// Harbor writes the evaluation result after the agent has finished its trace.
			put(join("harbor", "job1", "trial1", "result.json"), JSON.stringify(RESULT));
			expect(m.listRuns()[0]?.benchmark?.reward).toBe(0);
			read.mockClear();
			m.listRuns();
			expect(read).not.toHaveBeenCalled();

			rmSync(join(runsDir, APP_RUN), { recursive: true });
			rmSync(join(runsDir, "harbor", "job1", "trial1"), { recursive: true });
			expect(m.listRuns()).toEqual([]);
			appRun(APP_RUN, events(APP_RUN, "replacement", 4000));
			expect(m.listRuns()[0]?.taskId).toBe("replacement");
		} finally {
			read.mockClear();
		}
	});

	it("lists an app run and a Harbor trial, newest first, the trial titled and scored from result.json", () => {
		appRun(APP_RUN);
		const trial = harborTrial("job1", "trial1", 2000, RESULT);
		// Harbor's job-level files are not trials
		put(join("harbor", "job1", "result.json"), "{}");
		put(join("harbor", "job1", "vcm-result.json"), "{}");
		const m = manager();
		const harbor: RunSummary = {
			runId: "harbor.job1.trial1",
			taskId: "harbor-task",
			model: "faux/faux-1",
			startedAt: 2000,
			live: false,
			status: "completed",
			title: "django__django-11099",
			benchmark: { dataset: "swebench", job: "job1", trial: "trial1", instance: "django__django-11099", reward: 0 },
		};
		const app: RunSummary = {
			runId: APP_RUN,
			taskId: "toy",
			model: "faux/faux-1",
			startedAt: 1000,
			live: false,
			status: "completed",
		};
		const listed = m.listRuns();
		expect(listed).toEqual([harbor, app]);
		expect(listed[1]).not.toHaveProperty("title");
		expect(listed[1]).not.toHaveProperty("benchmark");
		expect(m.trace("harbor.job1.trial1")).toEqual(trial);
		expect(m.runSummary("harbor.job1.trial1")).toEqual(harbor);
		expect(m.runSummary(APP_RUN)).toEqual(app);
		expect(warn).not.toHaveBeenCalled();
	});

	it("finds a Harbor trial by id before anything was listed (a panel opened at a run URL)", () => {
		const trial = harborTrial("job1", "trial1", 2000, RESULT);
		expect(manager().trace("harbor.job1.trial1")).toEqual(trial);
		expect(manager().runSummary("harbor.job1.trial1")).toMatchObject({
			runId: "harbor.job1.trial1",
			title: RESULT.task_name,
		});
	});

	it("finds a trial added after the last listing", () => {
		const m = manager();
		expect(m.listRuns()).toEqual([]);
		const trial = harborTrial("job2", "trial1", 3000, RESULT);
		expect(m.trace("harbor.job2.trial1")).toEqual(trial);
	});

	it("never turns an id into a path: ids with '..' or '/' name nothing, or are refused", () => {
		appRun(APP_RUN);
		harborTrial("job1", "trial1", 2000, RESULT);
		const m = manager();
		m.listRuns();
		for (const id of [
			"harbor..",
			"harbor...",
			"harbor.job1..",
			"harbor.job1.trial1..",
			"harbor.job1.trial1.agent.vcm",
		]) {
			expect(m.trace(id)).toBeUndefined();
			expect(m.runSummary(id)).toBeUndefined();
		}
		for (const id of ["../x", "harbor/job1/trial1/agent/vcm", "harbor.job1.trial1/../..", "..", ""]) {
			expect(badId(() => m.trace(id))).toMatchObject({ status: 400, code: "bad_run_id" });
			expect(badId(() => m.runSummary(id))).toMatchObject({ status: 400, code: "bad_run_id" });
		}
		// the Harbor folder itself holds no run
		expect(m.trace("harbor")).toBeUndefined();
		expect(m.runSummary("harbor")).toBeUndefined();
	});

	it("scans exactly two levels below runs/harbor", () => {
		harborTrial("job1", "trial1", 2000, RESULT);
		// a trace in the job folder itself, and one a level deeper than a trial
		put(join("harbor", "job1", "agent", "vcm", "trace.jsonl"), jsonl(events("harbor-task", "harbor-task", 2100)));
		put(join("harbor", "job2", "group", "trial9", "agent", "vcm", "trace.jsonl"), jsonl(events("x", "x", 2200)));
		// a trial without a VCM trace
		put(join("harbor", "job1", "trial2", "agent", "vcm-setup.log"), "failed\n");
		expect(
			manager()
				.listRuns()
				.map((r) => r.runId),
		).toEqual(["harbor.job1.trial1"]);
	});

	it("falls back to the trial folder name and a null reward when result.json says little", () => {
		harborTrial("job1", "astropy__astropy-12907__Ab3dE7x", 1000);
		harborTrial("job1", "broken", 2000, "{not json");
		harborTrial("job1", "no-verifier", 3000, { task_name: "sympy__sympy-20590", verifier_result: null });
		harborTrial("job1", "other-key", 4000, { verifier_result: { rewards: { pass: 1, note: "x" } } });
		harborTrial("job1", "resolved", 5000, {
			task_name: "a__b-1",
			verifier_result: { rewards: { reward: 1, pass: 0 } },
		});
		const byTrial = Object.fromEntries(
			manager()
				.listRuns()
				.map((r) => [
					r.benchmark?.trial,
					{ title: r.title, instance: r.benchmark?.instance, reward: r.benchmark?.reward },
				]),
		);
		expect(byTrial).toEqual({
			"astropy__astropy-12907__Ab3dE7x": {
				title: "astropy__astropy-12907",
				instance: "astropy__astropy-12907",
				reward: null,
			},
			broken: { title: "broken", instance: "broken", reward: null },
			"no-verifier": { title: "sympy__sympy-20590", instance: "sympy__sympy-20590", reward: null },
			"other-key": { title: "other-key", instance: "other-key", reward: 1 },
			resolved: { title: "a__b-1", instance: "a__b-1", reward: 1 },
		});
	});

	it("makes ids safe and unique: '-2' when two trials, or a trial and a run folder, would share one", () => {
		const spaced = harborTrial("a b", "t", 1000);
		const underscored = harborTrial("a_b", "t", 2000);
		const trial = harborTrial("job1", "trial1", 3000, RESULT);
		const folder = events("harbor.job1.trial1", "toy", 4000);
		appRun("harbor.job1.trial1", folder);
		const m = manager();
		expect(m.listRuns().map((r) => [r.runId, r.benchmark?.job])).toEqual([
			["harbor.job1.trial1", undefined],
			["harbor.job1.trial1-2", "job1"],
			["harbor.a_b.t-2", "a_b"],
			["harbor.a_b.t", "a b"],
		]);
		expect(m.trace("harbor.job1.trial1")).toEqual(folder);
		expect(m.trace("harbor.job1.trial1-2")).toEqual(trial);
		expect(m.trace("harbor.a_b.t")).toEqual(spaced);
		expect(m.trace("harbor.a_b.t-2")).toEqual(underscored);
		// the same ids on the next scan, and from a fresh manager
		expect(manager().trace("harbor.a_b.t-2")).toEqual(underscored);
	});

	it("never follows a link out of a trial folder (agent/ is written from inside Harbor's container)", () => {
		const ok = harborTrial("job1", "ok", 1000, RESULT);
		// a host file that a link planted by the container points at
		put("host.jsonl", jsonl(events("SECRET", "SECRET", 5000)));
		const trialVcm = (trial: string) => join(runsDir, "harbor", "job1", trial, "agent", "vcm");
		mkdirSync(trialVcm("linked-trace"), { recursive: true });
		symlinkSync(join(runsDir, "host.jsonl"), join(trialVcm("linked-trace"), "trace.jsonl"));
		put(join("elsewhere", "vcm", "trace.jsonl"), jsonl(events("SECRET", "SECRET", 6000)));
		mkdirSync(join(runsDir, "harbor", "job1", "linked-agent"), { recursive: true });
		symlinkSync(join(runsDir, "elsewhere"), join(runsDir, "harbor", "job1", "linked-agent", "agent"));
		// a link that stays inside its trial is fine
		const inside = events("harbor-task", "harbor-task", 2000);
		put(join("harbor", "job1", "linked-inside", "agent", "vcm", "copy.jsonl"), jsonl(inside));
		symlinkSync("copy.jsonl", join(trialVcm("linked-inside"), "trace.jsonl"));
		const m = manager();
		expect(m.listRuns().map((r) => r.runId)).toEqual(["harbor.job1.linked-inside", "harbor.job1.ok"]);
		expect(m.trace("harbor.job1.linked-inside")).toEqual(inside);
		for (const id of ["harbor.job1.linked-trace", "harbor.job1.linked-agent"]) {
			expect(m.trace(id)).toBeUndefined();
			expect(m.runSummary(id)).toBeUndefined();
		}
		// one warning per skipped trial, however often it is scanned
		expect(warn).toHaveBeenCalledTimes(2);
		expect(String(warn.mock.calls[0]?.[0])).toMatch(/links out of the trial folder/);
		// a trace swapped for a link after the listing is not read either
		expect(m.trace("harbor.job1.ok")).toEqual(ok);
		rmSync(join(trialVcm("ok"), "trace.jsonl"));
		symlinkSync(join(runsDir, "host.jsonl"), join(trialVcm("ok"), "trace.jsonl"));
		expect(m.trace("harbor.job1.ok")).toBeUndefined();
		expect(m.runSummary("harbor.job1.ok")).toBeUndefined();
	});

	it("never reads a FIFO planted as a trial's trace: it would block the server's one thread", () => {
		harborTrial("job1", "ok", 1000, RESULT);
		const fifo = join(runsDir, "harbor", "job1", "fifo", "agent", "vcm", "trace.jsonl");
		mkdirSync(join(fifo, ".."), { recursive: true });
		execFileSync("mkfifo", [fifo]);
		// a read of the FIFO waits for a writer: this one comes after a few seconds, so a regression fails the
		// test (the trial listed, the time) instead of hanging the whole test run
		const writer = spawn(
			"sh",
			["-c", 'sleep 3; printf "%s" "$2" > "$1"', "sh", fifo, jsonl(events("harbor-task", "harbor-task", 5000))],
			{ stdio: "ignore" },
		);
		try {
			const m = manager();
			const started = Date.now();
			expect(m.listRuns().map((r) => r.runId)).toEqual(["harbor.job1.ok"]);
			expect(m.trace("harbor.job1.fifo")).toBeUndefined();
			expect(m.runSummary("harbor.job1.fifo")).toBeUndefined();
			expect(Date.now() - started).toBeLessThan(2000);
			expect(warn.mock.calls.map((args) => String(args[0]))).toEqual([
				expect.stringMatching(/harbor\/job1\/fifo .*not a regular file/),
			]);
		} finally {
			writer.kill("SIGKILL");
		}
	});

	it("lists nothing, and does not throw, when the runs folder does not exist", () => {
		rmSync(runsDir, { recursive: true, force: true });
		expect(manager().listRuns()).toEqual([]);
		expect(manager().trace("harbor.job1.trial1")).toBeUndefined();
	});
});

describe("a live run", () => {
	it("is summarized by the run itself, in the list and by id, while it runs and after it ends", async () => {
		const cleanups: (() => void)[] = [];
		try {
			const root = makeTask(cleanups);
			const agents = { model: fauxFactory([fauxAssistantMessage(fauxText("Done."))], cleanups) };
			const m = new RunManager({ ...config, runsDir: join(root, "runs"), tasksDir: join(root, "tasks") }, agents);
			const run = await m.startRun({ taskId: "toy" });
			expect(m.runSummary(run.runId)).toEqual(run.summary());
			expect(m.runSummary(run.runId)?.live).toBe(true);
			await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
			expect(m.runSummary(run.runId)).toEqual(run.summary());
			expect(m.listRuns()).toEqual([run.summary()]);
			run.dispose();
		} finally {
			for (const cleanup of cleanups.reverse()) cleanup();
		}
	});
});

describe("a run list that one bad trace cannot break", () => {
	it("lists a torn trace as incomplete, skips a garbage one and an unreadable one, with one warning each", () => {
		appRun(APP_RUN);
		const tornLine = JSON.stringify({ type: "run_ended", status: "completed" }).slice(0, 15);
		appRun("20261205-130000-torn", `${jsonl(events("torn", "toy", 2000, false))}${tornLine}`);
		appRun("20261205-140000-garbage", "\u0000\u0001 garbage\nmore garbage\n");
		// trace.jsonl is a folder: reading it throws
		mkdirSync(join(runsDir, "20261205-150000-unreadable", "trace.jsonl"), { recursive: true });
		const tornTrial = `${jsonl(events("harbor-task", "harbor-task", 3000, false))}{"type":"ru`;
		harborTrial("job1", "torn-trial", 3000, RESULT, tornTrial);
		const m = manager();
		const listed = () => m.listRuns().map((r) => [r.runId, r.status]);
		expect(listed()).toEqual([
			["harbor.job1.torn-trial", "incomplete"],
			["20261205-130000-torn", "incomplete"],
			[APP_RUN, "completed"],
		]);
		const warnings = warn.mock.calls.map((args) => String(args[0]));
		expect(warnings).toHaveLength(4);
		expect(warnings.filter((w) => w.includes("torn write?"))).toHaveLength(3);
		expect(warnings.find((w) => w.includes("20261205-150000-unreadable"))).toMatch(
			/^\[vcm\] skipped 20261205-150000-unreadable/,
		);
		// Home lists runs every few seconds: no new warnings
		expect(listed()).toHaveLength(3);
		expect(warn).toHaveBeenCalledTimes(4);
		expect(m.trace("20261205-130000-torn")).toEqual(events("torn", "toy", 2000, false));
	});
});

describe("shutdown", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (cleanups.length) cleanups.pop()?.();
	});

	const REASON = "The server shut down (SIGINT)";

	/** A manager over the toy task: `model` agents plan, start M1 and think until aborted; `scripted` ones end at once. */
	function shutdownManager(over: Partial<Record<"model" | "scripted", SessionFactory>> = {}) {
		const root = makeTask(cleanups);
		const thinking: Promise<void>[] = [];
		const model: SessionFactory = (args) => {
			const step = untilAborted();
			thinking.push(step.called);
			const responses = [call("plan_modules", PLAN), call("start_module", { id: "M1" }), step.step];
			return fauxFactory([...responses, fauxAssistantMessage(fauxText("never"))], cleanups)(args);
		};
		const scripted = fauxFactory([fauxAssistantMessage(fauxText("Done."))], cleanups);
		const runsDir = join(root, "runs");
		const m = new RunManager({ ...config, runsDir, tasksDir: join(root, "tasks") }, { model, scripted, ...over });
		return { m, runsDir, thinking };
	}

	/** Resolves once `run` has ended and settled. */
	async function ended(run: Run): Promise<void> {
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();
	}

	it("ends the live runs, leaves the ended one, and disposes all of them", async () => {
		const { m, thinking } = shutdownManager();
		const done = await m.startRun({ taskId: "toy", agent: "scripted" });
		await ended(done);
		const a = await m.startRun({ taskId: "toy" });
		const b = await m.startRun({ taskId: "toy" });
		await Promise.all(thinking);
		expect(a.runId).not.toBe(b.runId);
		expect(m.liveRuns()).toBe(2);
		const disposed = [done, a, b].map((run) => vi.spyOn(run, "dispose"));

		const report = await m.shutdown(REASON, 3000);
		expect(Object.fromEntries(report.map((r) => [r.runId, r.outcome]))).toEqual({
			[done.runId]: "already_ended",
			[a.runId]: "ended",
			[b.runId]: "ended",
		});
		for (const dispose of disposed) expect(dispose).toHaveBeenCalledTimes(1);
		for (const run of [a, b]) {
			expect(run.trace.events.at(-1)).toMatchObject({
				type: "run_ended",
				status: "aborted",
				reason: "shutdown",
				detail: REASON,
			});
			expect(run.trace.events.filter((e) => e.type === "intervention")).toEqual([]);
		}
		expect(done.trace.events.at(-1)).toMatchObject({ type: "run_ended", status: "completed" });
		expect(m.liveRuns()).toBe(0);
		expect(
			m
				.listRuns()
				.map((r) => r.status)
				.sort(),
		).toEqual(["aborted", "aborted", "completed"]);
	});

	it("refuses to start a run once the shutdown began (503 shutting_down), creating nothing", async () => {
		const { m, runsDir } = shutdownManager();
		expect(await m.shutdown(REASON, 1000)).toEqual([]);
		expect(await m.startRun({ taskId: "toy" }).catch((e: unknown) => e)).toMatchObject({
			status: 503,
			code: "shutting_down",
		});
		expect(existsSync(runsDir) ? readdirSync(runsDir) : []).toEqual([]);
	});

	it("disposes a run whose start was under way when the shutdown began, and never lists it", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inFactory = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let dispose: ReturnType<typeof vi.fn> | undefined;
		// the session is made (workspace, snapshots and session done), then the start waits for the gate
		const slow: SessionFactory = async (args) => {
			const made = await fauxFactory([fauxAssistantMessage(fauxText("never"))], cleanups)(args);
			const real = made.session.dispose.bind(made.session);
			dispose = vi.fn(real);
			made.session.dispose = dispose as unknown as typeof made.session.dispose;
			entered();
			await gate;
			return made;
		};
		const { m } = shutdownManager({ model: slow });
		const starting = m.startRun({ taskId: "toy" });
		const refused = starting.catch((e: unknown) => e);
		await inFactory;
		const shutdown = m.shutdown(REASON, 3000);
		release();
		// the shutdown waited for the start, so its run is disposed before the shutdown resolves (the process exits next)
		expect(await shutdown).toEqual([]);
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(await refused).toMatchObject({ status: 503, code: "shutting_down" });
		expect(m.listRuns()).toEqual([]);
		expect(m.liveRuns()).toBe(0);
	});
});
