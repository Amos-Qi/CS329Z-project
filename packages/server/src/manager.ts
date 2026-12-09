import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
	type AgentKind,
	type BenchmarkInfo,
	isLive,
	isRunId,
	type RunSummary,
	reduceTrace,
	type StartRunRequest,
	type TaskSummary,
	type TraceEvent,
} from "@vcm/protocol";
import type { RunBackend, RunShutdown } from "./app.ts";
import type { Config } from "./config.ts";
import { DEMO_TASK } from "./demo-agent.ts";
import { ApiError } from "./errors.ts";
import { Run } from "./run.ts";
import type { SessionFactory } from "./session.ts";
import { loadTasks, summarizeTask, type TaskSpec } from "./tasks.ts";
import { parseTrace, readTrace } from "./trace-store.ts";

function timestamp(date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** `id` made safe for a run id: anything but letters, digits, '.', '_' and '-' becomes '_'. */
const safeId = (id: string) => id.replace(/[^\w.-]+/g, "_");

/**
 * A run id not used by a live run or a run directory: `<timestamp>-<task>[-<variant>]` (task and
 * variant ids made safe, the whole cut to leave room for a suffix), `-2`, `-3`… on a clash.
 */
function uniqueRunId(base: string, taken: (id: string) => boolean): string {
	const safe = base.slice(0, 190);
	let id = safe;
	for (let n = 2; taken(id); n++) id = `${safe}-${n}`;
	if (!isRunId(id)) throw new Error(`Cannot make a run id from "${base}"`);
	return id;
}

/** A Harbor trial with a VCM trace: `runsDir/harbor/<job>/<trial>/agent/vcm/trace.jsonl`. */
interface HarborTrial {
	job: string;
	trial: string;
	/** The trial folder (result.json lives here). */
	dir: string;
	trace: string;
}

/** Harbor's output folder inside runsDir (evals/harbor/README.md, "Execution and results"). */
const HARBOR_DIR = "harbor";
/** Every Harbor run id starts with this; other ids never reach the Harbor map. */
const HARBOR_PREFIX = "harbor.";

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The names of the real folders (not links) in `dir`, sorted so that `-2` suffixes stay the same between scans. */
function folders(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
}

/**
 * What a Harbor trial's result.json says about it. The instance is `task_name`, else the trial folder
 * name without Harbor's trailing `__<suffix>`; the reward is `verifier_result.rewards.reward`, else the
 * first numeric reward, else null (no file, unreadable, or no verifier result).
 */
function benchmarkInfo({ job, trial, dir }: HarborTrial): BenchmarkInfo {
	let result: unknown;
	try {
		result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
	} catch {
		result = undefined;
	}
	const fields = isObject(result) ? result : {};
	const taskName = typeof fields.task_name === "string" && fields.task_name.trim() ? fields.task_name : undefined;
	const verifier = isObject(fields.verifier_result) ? fields.verifier_result : {};
	const rewards = isObject(verifier.rewards) ? verifier.rewards : {};
	const reward = isNumber(rewards.reward) ? rewards.reward : Object.values(rewards).find(isNumber);
	return {
		dataset: "swebench",
		job,
		trial,
		instance: taskName ?? trial.replace(/__[A-Za-z0-9]+$/, ""),
		reward: reward ?? null,
	};
}

/** The largest Harbor trace the server reads (a SWE-bench trial's trace is a few MB). */
const HARBOR_TRACE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A Harbor trial's trace file with links followed, or undefined when it is gone, leads out of the trial
 * folder, or is not a regular file of at most HARBOR_TRACE_MAX_BYTES. The trial's agent/ folder is written
 * from inside Harbor's container, so a link planted there (to a host file, or to another trial) must never
 * make the server read what it points at, and a FIFO or device planted there must never be read (a FIFO
 * blocks the server's one thread on open until something writes to it).
 */
function trialTrace({ dir, trace }: HarborTrial): string | undefined {
	try {
		const real = realpathSync(trace);
		if (!real.startsWith(`${realpathSync(dir)}${sep}`)) return undefined;
		const stat = statSync(real);
		return stat.isFile() && stat.size <= HARBOR_TRACE_MAX_BYTES ? real : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The events of a trace trialTrace accepted, read from one descriptor opened without blocking and checked
 * again (a file swapped for a FIFO or device after the check is not read either); undefined when it is not
 * a regular file of at most HARBOR_TRACE_MAX_BYTES, or is gone.
 */
function readTrialTrace(file: string): TraceEvent[] | undefined {
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch {
		return undefined;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > HARBOR_TRACE_MAX_BYTES) return undefined;
		return parseTrace(file, readFileSync(fd, "utf8"));
	} finally {
		closeSync(fd);
	}
}

/** A recorded run's summary, or undefined when its trace has no run_started. */
function recordedSummary(runId: string, events: TraceEvent[]): RunSummary | undefined {
	const started = events.find((e) => e.type === "run_started");
	if (started?.type !== "run_started") return undefined;
	const ended = events.findLast((e) => e.type === "run_ended");
	return {
		runId,
		taskId: started.run.taskId,
		variant: started.run.variant,
		model: started.run.model,
		startedAt: started.t,
		live: false,
		status: ended?.type === "run_ended" ? ended.status : "incomplete",
	};
}

/** Include identity and ctime so replacing or rewriting a file also invalidates its summary. */
function fileVersion(file: string): string {
	try {
		const stat = statSync(file, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch {
		return "missing";
	}
}

export class RunManager implements RunBackend {
	private readonly runs = new Map<string, Run>();
	/** Run ids being created (Run.create is async), so a second start in the same second gets another id. */
	private readonly starting = new Set<string>();
	private readonly config: Config;
	private readonly agents: Partial<Record<AgentKind, SessionFactory>>;
	/**
	 * Harbor run id → trial, from the last scan (listRuns, or a lookup of a Harbor id it lacked). Harbor
	 * ids name a trace only through this map, never by joining the id into a path.
	 */
	private harbor = new Map<string, HarborTrial>();
	/** Only summaries are retained; full trajectories are read when a run is opened. */
	private readonly summaries = new Map<string, { version: string; summary: RunSummary | undefined }>();
	/** Unreadable entries listRuns has warned about (once each). */
	private readonly warned = new Set<string>();
	/** shutdown() began: startRun refuses (503), and a run whose creation finishes after it is disposed. */
	private closing = false;
	/** Run.create calls in flight: shutdown waits a moment for them, so their runs are disposed, not leaked. */
	private readonly creating = new Set<Promise<Run>>();

	/** `agents.model` runs the configured model; `agents.scripted` is the scripted demo agent. */
	constructor(config: Config, agents: Partial<Record<AgentKind, SessionFactory>>) {
		this.config = config;
		this.agents = agents;
	}

	tasks(): TaskSpec[] {
		return loadTasks(this.config.tasksDir);
	}

	listTasks(): TaskSummary[] {
		return this.tasks().map((task) => summarizeTask(task, !!this.agents.scripted && task.id === DEMO_TASK));
	}

	async startRun({ taskId, variant: variantId, agent = "model", pauseAfterPlan }: StartRunRequest): Promise<Run> {
		if (this.closing) throw shuttingDown();
		const createSession = Object.hasOwn(this.agents, agent) ? this.agents[agent] : undefined;
		if (!createSession) throw new ApiError(400, "agent_unavailable", `No ${agent} agent is configured`);
		const task = this.tasks().find((t) => t.id === taskId);
		if (!task) throw new ApiError(404, "unknown_task", `Unknown task ${taskId}`);
		const variant = variantId ? task.variants.find((v) => v.id === variantId) : undefined;
		if (variantId && !variant) throw new ApiError(404, "unknown_variant", `Task ${taskId} has no variant ${variantId}`);
		// two starts of the same task within one second must not share a directory, trace and workspace
		const runId = uniqueRunId(
			`${timestamp()}-${safeId(task.id)}${variant ? `-${safeId(variant.id)}` : ""}`,
			(id) => this.runs.has(id) || this.starting.has(id) || existsSync(join(this.config.runsDir, id)),
		);
		this.starting.add(runId);
		const creating = Run.create({
			runId,
			runDir: join(this.config.runsDir, runId),
			task,
			variant,
			createSession,
			pauseAfterPlan: pauseAfterPlan ?? this.config.pauseAfterPlan,
			// VCM_GATE, VCM_PLAN_* and VCM_PREPLAN_* (config.ts); run_started records them
			knobs: this.config.knobs,
			settings: { agent, thinking: agent === "model" ? this.config.thinkingLevel : undefined },
		});
		this.creating.add(creating);
		let run: Run;
		try {
			run = await creating;
		} finally {
			this.starting.delete(runId);
			this.creating.delete(creating);
		}
		// the server began shutting down while the run was set up: it never starts (its folder holds no
		// run_started, so listRuns skips it)
		if (this.closing) {
			run.dispose();
			throw shuttingDown();
		}
		this.runs.set(runId, run);
		run.start();
		return run;
	}

	live(runId: string): Run | undefined {
		return this.runs.get(runId);
	}

	/** How many runs have not ended yet. */
	liveRuns(): number {
		return [...this.runs.values()].filter((run) => isLive(reduceTrace(run.trace.events))).length;
	}

	/**
	 * Ends every run within about `budgetMs` (Run.shutdown: run_ended{aborted, reason "shutdown", detail
	 * `reason`}) and disposes all of them, ended ones too (their sessions hold timers and sockets). From the
	 * first call on, startRun refuses with 503.
	 */
	async shutdown(reason: string, budgetMs: number): Promise<RunShutdown[]> {
		this.closing = true;
		const started = Date.now();
		// a start in flight finishes first: startRun then disposes its run itself
		if (this.creating.size) {
			const wait = delay(Math.min(1000, budgetMs));
			await Promise.race([Promise.allSettled([...this.creating]), wait.done]);
			wait.cancel();
		}
		const left = Math.max(0, budgetMs - (Date.now() - started));
		return Promise.all(
			[...this.runs.values()].map(async (run): Promise<RunShutdown> => {
				const outcome = await run.shutdown(reason, left).catch((error: unknown) => {
					console.error(`[vcm] shutting down ${run.runId} failed:`, error);
					return "timed_out" as const;
				});
				try {
					run.dispose();
				} catch (error) {
					console.warn(`[vcm] disposing ${run.runId} failed:`, error);
				}
				return { runId: run.runId, outcome };
			}),
		);
	}

	/**
	 * The run's events: live, a Harbor trial (through the Harbor map), or recorded in runsDir; undefined
	 * when there is no such run (no live run, no Harbor trial and no `<id>/trace.jsonl`, so a folder that
	 * holds no run, such as runs/harbor, is none either).
	 */
	trace(runId: string): TraceEvent[] | undefined {
		checkRunId(runId);
		const live = this.runs.get(runId);
		if (live) return live.trace.events;
		const trial = this.harborTrial(runId);
		if (trial) {
			const file = trialTrace(trial);
			return file ? readTrialTrace(file) : undefined;
		}
		const file = join(this.config.runsDir, runId, "trace.jsonl");
		return existsSync(file) ? readTrace(file) : undefined;
	}

	/** One run's summary (GET /api/runs/:id), with `benchmark` for a Harbor trial; undefined when there is no such run. */
	runSummary(runId: string): RunSummary | undefined {
		checkRunId(runId);
		const live = this.runs.get(runId);
		if (live) return live.summary();
		const trial = this.harborTrial(runId);
		if (trial) return this.harborSummary(runId, trial);
		const file = join(this.config.runsDir, runId, "trace.jsonl");
		return this.cachedSummary(runId, file, () => recordedSummary(runId, readTrace(file)));
	}

	listRuns(scope: "all" | "app" = "all"): RunSummary[] {
		const summaries = new Map<string, RunSummary>();
		const { runsDir } = this.config;
		const names = existsSync(runsDir) ? (this.orWarn("the runs folder", runsDir, () => folders(runsDir)) ?? []) : [];
		// each entry on its own: one unreadable trace must not break the list
		for (const name of names) {
			if (name === HARBOR_DIR) continue;
			if (this.runs.has(name)) continue; // live runs already have an in-memory summary
			const file = join(runsDir, name, "trace.jsonl");
			// the panel opens a run by its id and the server refuses one outside RUN_ID, so such a folder
			// (a Finder copy: "<id> copy") is not listed
			if (!isRunId(name)) {
				if (existsSync(file))
					this.warnOnce(
						file,
						`[vcm] runs/${name} is not listed: a run folder's name may hold only letters, digits, '.', '_' and '-' (rename it to open the run)`,
					);
				continue;
			}
			const summary = this.orWarn(name, file, () =>
				this.cachedSummary(name, file, () => recordedSummary(name, readTrace(file))),
			);
			if (summary) summaries.set(name, summary);
		}
		if (scope === "all") {
			this.harbor = this.scanHarbor();
			for (const [runId, trial] of this.harbor) {
				const summary = this.orWarn(runId, trial.trace, () => this.harborSummary(runId, trial));
				if (summary) summaries.set(runId, summary);
			}
		}
		for (const run of this.runs.values()) summaries.set(run.runId, run.summary());
		for (const runId of this.summaries.keys()) {
			if (scope === "app" && this.summaries.get(runId)?.summary?.benchmark) continue;
			if (!summaries.has(runId)) this.summaries.delete(runId);
		}
		return [...summaries.values()].sort((a, b) => b.startedAt - a.startedAt);
	}

	private cachedSummary(
		runId: string,
		file: string,
		read: () => RunSummary | undefined,
		resultFile?: string,
	): RunSummary | undefined {
		const version = `${file}:${fileVersion(file)}:${resultFile ? fileVersion(resultFile) : ""}`;
		const cached = this.summaries.get(runId);
		if (cached?.version === version) return cached.summary;
		const summary = read();
		this.summaries.set(runId, { version, summary });
		return summary;
	}

	/** A Harbor trial's summary: its trace's, titled by the instance, with result.json's benchmark info. */
	private harborSummary(runId: string, trial: HarborTrial): RunSummary | undefined {
		const file = trialTrace(trial);
		if (!file) return undefined; // recheck containment/type even when a summary is cached
		return this.cachedSummary(
			runId,
			file,
			() => {
				const events = readTrialTrace(file);
				const summary = events ? recordedSummary(runId, events) : undefined;
				if (!summary) return undefined;
				const benchmark = benchmarkInfo(trial);
				return { ...summary, title: benchmark.instance, benchmark };
			},
			join(trial.dir, "result.json"),
		);
	}

	/**
	 * The Harbor trial a Harbor run id names, scanning again when the map lacks it (a panel opened before
	 * any listing). A run folder by that name is never a trial's id (scanHarbor counts it as taken), so
	 * looking it up needs no scan.
	 */
	private harborTrial(runId: string): HarborTrial | undefined {
		if (!runId.startsWith(HARBOR_PREFIX)) return undefined;
		if (!this.harbor.has(runId) && !existsSync(join(this.config.runsDir, runId))) this.harbor = this.scanHarbor();
		return this.harbor.get(runId);
	}

	/**
	 * Harbor trials with a VCM trace, exactly two folder levels below runsDir/harbor (no recursion), by
	 * id `harbor.<job>.<trial>` (made safe for a run id; `-2`, `-3`… when two trials, or a trial and a
	 * run folder, would share one).
	 */
	private scanHarbor(): Map<string, HarborTrial> {
		const root = join(this.config.runsDir, HARBOR_DIR);
		const found = new Map<string, HarborTrial>();
		if (!existsSync(root)) return found;
		const taken = (id: string) => found.has(id) || this.runs.has(id) || existsSync(join(this.config.runsDir, id));
		for (const job of this.orWarn(HARBOR_DIR, root, () => folders(root)) ?? []) {
			const jobDir = join(root, job);
			for (const trial of this.orWarn(`${HARBOR_DIR}/${job}`, jobDir, () => folders(jobDir)) ?? []) {
				const dir = join(jobDir, trial);
				const trace = join(dir, "agent", "vcm", "trace.jsonl");
				if (!existsSync(trace)) continue;
				const entry: HarborTrial = { job, trial, dir, trace };
				if (!trialTrace(entry)) {
					this.warnOnce(
						trace,
						`[vcm] skipped ${HARBOR_DIR}/${job}/${trial} (${trace}): its trace links out of the trial folder, or is not a regular file of at most ${HARBOR_TRACE_MAX_BYTES / 1024 / 1024} MiB`,
					);
					continue;
				}
				found.set(uniqueRunId(`${HARBOR_PREFIX}${safeId(job)}.${safeId(trial)}`, taken), entry);
			}
		}
		return found;
	}

	/** `read()`, or undefined when it throws, with one warning per `path` (listRuns runs every few seconds). */
	private orWarn<T>(what: string, path: string, read: () => T): T | undefined {
		try {
			return read();
		} catch (error) {
			this.warnOnce(path, `[vcm] skipped ${what} (${path}): ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}

	/** Prints `message` the first time `path` has a problem; later problems with it stay quiet. */
	private warnOnce(path: string, message: string): void {
		if (this.warned.has(path)) return;
		this.warned.add(path);
		console.warn(message);
	}
}

/** Resolves after `ms`, or when `cancel` is called (so a finished wait leaves no timer behind). */
function delay(ms: number): { done: Promise<void>; cancel(): void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let finish!: () => void;
	const done = new Promise<void>((resolve) => {
		finish = resolve;
		timer = setTimeout(resolve, Math.max(0, ms));
	});
	return {
		done,
		cancel: () => {
			clearTimeout(timer);
			finish();
		},
	};
}

const shuttingDown = () => new ApiError(503, "shutting_down", "The server is shutting down");

/** Callers check ids already; this keeps a bad one from ever reaching a path. */
function checkRunId(runId: string): void {
	if (!isRunId(runId))
		throw new ApiError(400, "bad_run_id", "The run id is not valid (letters, digits, '.', '_', '-')");
}
