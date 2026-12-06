/**
 * What the server does on a signal (SIGINT, SIGTERM, SIGHUP): one clean shutdown that ends every live run with
 * run_ended (app.close → RunManager.shutdown → Run.shutdown), drains the study log, and then exits.
 *
 * Repeated signals are normal under `npm run dev`: the terminal sends SIGINT to the whole process group,
 * concurrently forwards SIGINT/SIGTERM/SIGHUP to each child, `-k` sends SIGTERM when vite exits, and the
 * `node --watch` parent forwards its own signal. All of these arrive within milliseconds, so they are logged once
 * and ignored. Only a SIGINT at least `forceAfterMs` after the first signal (a person pressing Ctrl-C again)
 * forces exit(130).
 *
 * The process exits explicitly (0 when the shutdown resolves, 1 when it rejects or passes the deadline), because
 * pi keeps handles open (cache warmer, HTTP keep-alive). That is safe: every trace, raw and session file is
 * written synchronously, and the study log is drained before the shutdown resolves.
 *
 * Not covered: processes an agent detached itself (`cmd &`, nohup) in a tool call that already returned. pi
 * spawns tool commands in their own process group and does not export its helper that kills them; aborting the
 * session kills only the running tool's process tree.
 */

/** Where signals come from: process, or an EventEmitter in tests. */
export interface SignalSource {
	on(signal: NodeJS.Signals, listener: () => void): unknown;
	off(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface ShutdownOptions {
	/** Does the work; the process exits 0 when it resolves, 1 when it rejects. */
	shutdown: (signal: NodeJS.Signals) => Promise<void>;
	/** Hard limit: past it the process exits 1 whatever is still running (config.shutdownMs, default 5000). */
	deadlineMs: number;
	/** Default SIGINT, SIGTERM and SIGHUP. */
	signals?: NodeJS.Signals[];
	/** A SIGINT this long after the first signal forces exit(130); earlier repeats are ignored. Default 1000. */
	forceAfterMs?: number;
	/** How many runs are live, for the first log line. */
	liveRuns?: () => number;
	/** Default process; tests pass an EventEmitter. */
	proc?: SignalSource;
	/** Default process.exit. Only the first call goes through. */
	exit?: (code: number) => void;
	now?: () => number;
	log?: Pick<Console, "log" | "warn" | "error">;
}

/** Exit codes: a clean shutdown, a failed or overdue one, and one the user forced with a second Ctrl-C. */
export const EXIT_CLEAN = 0;
export const EXIT_FAILED = 1;
export const EXIT_FORCED = 130;

const DEFAULT_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Installs the handlers; returns a function that removes them (and cancels a pending deadline). */
export function installShutdown(options: ShutdownOptions): () => void {
	const proc = options.proc ?? process;
	const signals = options.signals ?? DEFAULT_SIGNALS;
	const forceAfterMs = options.forceAfterMs ?? 1000;
	const now = options.now ?? Date.now;
	const log = options.log ?? console;
	const exitProcess = options.exit ?? ((code: number) => process.exit(code));

	let firstAt: number | undefined;
	let repeatLogged = false;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let exited = false;

	const exit = (code: number) => {
		if (exited) return;
		exited = true;
		if (deadline) clearTimeout(deadline);
		exitProcess(code);
	};

	const onSignal = (signal: NodeJS.Signals) => {
		if (firstAt !== undefined) {
			if (signal === "SIGINT" && now() - firstAt >= forceAfterMs) {
				log.warn(`[vcm] ${signal} again: exiting now, without waiting for the runs to end`);
				exit(EXIT_FORCED);
				return;
			}
			if (!repeatLogged) {
				repeatLogged = true;
				log.log(`[vcm] ${signal}: already shutting down`);
			}
			return;
		}
		firstAt = now();
		// only for the log line: a count that fails must not keep the shutdown from starting
		let live: number | undefined;
		try {
			live = options.liveRuns?.();
		} catch {
			live = undefined;
		}
		log.log(
			`[vcm] ${signal}: shutting down${live === undefined ? "" : ` (${live} live run${live === 1 ? "" : "s"})`}… press Ctrl-C again to force`,
		);
		deadline = setTimeout(() => {
			log.error(`[vcm] shutdown did not finish in ${(options.deadlineMs / 1000).toFixed(1)} s; exiting`);
			exit(EXIT_FAILED);
		}, options.deadlineMs);
		// the deadline alone must never keep the process alive
		deadline.unref?.();
		let work: Promise<void>;
		try {
			work = options.shutdown(signal);
		} catch (error) {
			work = Promise.reject(error);
		}
		work.then(
			() => exit(EXIT_CLEAN),
			(error: unknown) => {
				log.error("[vcm] shutdown failed:", error);
				exit(EXIT_FAILED);
			},
		);
	};

	const handlers = signals.map((signal) => [signal, () => onSignal(signal)] as const);
	for (const [signal, handler] of handlers) proc.on(signal, handler);
	return () => {
		for (const [signal, handler] of handlers) proc.off(signal, handler);
		if (deadline) clearTimeout(deadline);
	};
}

/** Whether `work` settles (resolves or rejects) within `ms`; it keeps running either way. */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), Math.max(0, ms));
	});
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => true,
			),
			late,
		]);
	} finally {
		clearTimeout(timer);
	}
}
