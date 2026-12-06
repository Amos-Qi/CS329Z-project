/**
 * The signal handling (shutdown.ts) without signals: an EventEmitter stands in for process, exit is a spy, and
 * the clock is fake, so repeated signals, the force window and the deadline are exact.
 */

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installShutdown, type ShutdownOptions, settlesWithin } from "../src/shutdown.ts";

/** A promise with its resolve and reject. */
function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("installShutdown", () => {
	let proc: EventEmitter;
	let clock: number;
	let lines: string[];
	let exit: ReturnType<typeof vi.fn<(code: number) => void>>;

	beforeEach(() => {
		vi.useFakeTimers();
		proc = new EventEmitter();
		clock = 0;
		lines = [];
		exit = vi.fn<(code: number) => void>();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function install(shutdown: ShutdownOptions["shutdown"], over: Partial<ShutdownOptions> = {}) {
		return installShutdown({
			shutdown,
			deadlineMs: 5000,
			proc,
			exit,
			now: () => clock,
			log: {
				log: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
				warn: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
				error: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
			},
			...over,
		});
	}

	/** Lets the shutdown promise's callbacks run. */
	const flush = () => vi.advanceTimersByTimeAsync(0);

	it("calls shutdown once on SIGINT and exits 0 when it resolves", async () => {
		const work = deferred();
		const shutdown = vi.fn((_signal: NodeJS.Signals) => work.promise);
		install(shutdown, { liveRuns: () => 2 });
		proc.emit("SIGINT");
		expect(shutdown).toHaveBeenCalledTimes(1);
		expect(shutdown).toHaveBeenCalledWith("SIGINT");
		expect(lines[0]).toBe("[vcm] SIGINT: shutting down (2 live runs)… press Ctrl-C again to force");
		await flush();
		expect(exit).not.toHaveBeenCalled();
		work.resolve();
		await flush();
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(0);
		// the deadline was cancelled: nothing more happens
		await vi.advanceTimersByTimeAsync(10_000);
		expect(exit).toHaveBeenCalledTimes(1);
	});

	it("handles SIGTERM and SIGHUP the same way, and says 1 live run", async () => {
		for (const signal of ["SIGTERM", "SIGHUP"] as const) {
			proc = new EventEmitter();
			exit.mockClear();
			lines = [];
			const shutdown = vi.fn(async () => {});
			install(shutdown, { liveRuns: () => 1 });
			proc.emit(signal);
			expect(shutdown).toHaveBeenCalledWith(signal);
			expect(lines[0]).toContain(`${signal}: shutting down (1 live run)…`);
			await flush();
			expect(exit).toHaveBeenCalledWith(0);
		}
	});

	it("ignores the signals that arrive together (npm, concurrently, node --watch), logging one line for them", async () => {
		const work = deferred();
		const shutdown = vi.fn(() => work.promise);
		install(shutdown);
		proc.emit("SIGINT");
		clock = 10;
		proc.emit("SIGINT");
		clock = 20;
		proc.emit("SIGTERM");
		proc.emit("SIGHUP");
		await flush();
		expect(shutdown).toHaveBeenCalledTimes(1);
		expect(exit).not.toHaveBeenCalled();
		expect(lines.filter((l) => l.includes("already shutting down"))).toHaveLength(1);
		work.resolve();
		await flush();
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("forces exit 130 on a SIGINT a second or more after the first", async () => {
		const shutdown = vi.fn(() => new Promise<void>(() => {}));
		install(shutdown);
		proc.emit("SIGINT");
		clock = 1500;
		proc.emit("SIGINT");
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(130);
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("does not force on a late SIGTERM (only a person's second Ctrl-C forces)", async () => {
		install(() => new Promise<void>(() => {}));
		proc.emit("SIGINT");
		clock = 3000;
		proc.emit("SIGTERM");
		expect(exit).not.toHaveBeenCalled();
	});

	it("exits 1 at the deadline when shutdown never settles", async () => {
		install(() => new Promise<void>(() => {}), { deadlineMs: 5000 });
		proc.emit("SIGTERM");
		await vi.advanceTimersByTimeAsync(4999);
		expect(exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(exit).toHaveBeenCalledWith(1);
		expect(lines.at(-1)).toBe("[vcm] shutdown did not finish in 5.0 s; exiting");
	});

	it("exits 1 when shutdown rejects or throws", async () => {
		install(() => Promise.reject(new Error("disk gone")));
		proc.emit("SIGINT");
		await flush();
		expect(exit).toHaveBeenCalledWith(1);
		expect(lines.some((l) => l.includes("shutdown failed") && l.includes("disk gone"))).toBe(true);

		proc = new EventEmitter();
		exit.mockClear();
		install(() => {
			throw new Error("sync");
		});
		proc.emit("SIGINT");
		await flush();
		expect(exit).toHaveBeenCalledWith(1);
	});

	it("exits only once, whatever comes after the first exit", async () => {
		const work = deferred();
		install(() => work.promise);
		proc.emit("SIGINT");
		clock = 2000;
		proc.emit("SIGINT");
		work.resolve();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(exit.mock.calls).toEqual([[130]]);
	});

	it("listens to the three signals by default, and the returned function removes the listeners", () => {
		const shutdown = vi.fn(async () => {});
		const uninstall = install(shutdown);
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) expect(proc.listenerCount(signal)).toBe(1);
		uninstall();
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) expect(proc.listenerCount(signal)).toBe(0);
		proc.emit("SIGINT");
		expect(shutdown).not.toHaveBeenCalled();
	});

	it("uninstalling cancels a pending deadline", async () => {
		const uninstall = install(() => new Promise<void>(() => {}));
		proc.emit("SIGINT");
		uninstall();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(exit).not.toHaveBeenCalled();
	});

	it("takes other signals and another force window", async () => {
		install(() => new Promise<void>(() => {}), { signals: ["SIGINT", "SIGUSR2"], forceAfterMs: 100 });
		expect(proc.listenerCount("SIGTERM")).toBe(0);
		proc.emit("SIGUSR2");
		expect(lines[0]).toBe("[vcm] SIGUSR2: shutting down… press Ctrl-C again to force");
		clock = 99;
		proc.emit("SIGINT");
		expect(exit).not.toHaveBeenCalled();
		clock = 100;
		proc.emit("SIGINT");
		expect(exit.mock.calls).toEqual([[130]]);
	});

	it("still shuts down when counting the live runs fails (the count is only for the log line)", async () => {
		const shutdown = vi.fn(async () => {});
		install(shutdown, {
			liveRuns: () => {
				throw new Error("unreadable trace");
			},
		});
		proc.emit("SIGINT");
		expect(shutdown).toHaveBeenCalledTimes(1);
		expect(lines[0]).toBe("[vcm] SIGINT: shutting down… press Ctrl-C again to force");
		await flush();
		expect(exit).toHaveBeenCalledWith(0);
	});
});

describe("settlesWithin", () => {
	it("says whether the work settled in time, a rejection counting as settled", async () => {
		expect(await settlesWithin(Promise.resolve(), 50)).toBe(true);
		expect(await settlesWithin(Promise.reject(new Error("x")), 50)).toBe(true);
		expect(await settlesWithin(new Promise(() => {}), 10)).toBe(false);
		expect(await settlesWithin(new Promise((r) => setTimeout(r, 5)), -1)).toBe(false);
	});
});
