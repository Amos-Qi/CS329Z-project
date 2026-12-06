import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentKind,
	isRunId,
	type RunSummary,
	type StartRunRequest,
	type TaskSummary,
	type TraceEvent,
} from "@vcm/protocol";
import type { RunBackend } from "./app.ts";
import type { Config } from "./config.ts";
import { DEMO_TASK } from "./demo-agent.ts";
import { ApiError } from "./errors.ts";
import { Run } from "./run.ts";
import type { SessionFactory } from "./session.ts";
import { loadTasks, summarizeTask, type TaskSpec } from "./tasks.ts";
import { readTrace } from "./trace-store.ts";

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

export class RunManager implements RunBackend {
	private readonly runs = new Map<string, Run>();
	/** Run ids being created (Run.create is async), so a second start in the same second gets another id. */
	private readonly starting = new Set<string>();
	private readonly config: Config;
	private readonly agents: Partial<Record<AgentKind, SessionFactory>>;
	/** Run folders already warned about (a name that is not a run id), so each is named once. */
	private readonly warnedFolders = new Set<string>();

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
		let run: Run;
		try {
			run = await Run.create({
				runId,
				runDir: join(this.config.runsDir, runId),
				task,
				variant,
				createSession,
				pauseAfterPlan: pauseAfterPlan ?? this.config.pauseAfterPlan,
				gateEdits: this.config.gateEdits,
			});
		} finally {
			this.starting.delete(runId);
		}
		this.runs.set(runId, run);
		run.start();
		return run;
	}

	live(runId: string): Run | undefined {
		return this.runs.get(runId);
	}

	/**
	 * The run's events: live, or recorded in runsDir; undefined when there is no such run (no live run
	 * and no `<id>/trace.jsonl`, so a folder that holds no run, such as runs/harbor, is none either).
	 */
	trace(runId: string): TraceEvent[] | undefined {
		// callers check ids already; this keeps a bad one from ever reaching a path
		if (!isRunId(runId))
			throw new ApiError(400, "bad_run_id", "The run id is not valid (letters, digits, '.', '_', '-')");
		const live = this.runs.get(runId);
		if (live) return live.trace.events;
		const file = join(this.config.runsDir, runId, "trace.jsonl");
		return existsSync(file) ? readTrace(file) : undefined;
	}

	listRuns(): RunSummary[] {
		const summaries = new Map<string, RunSummary>();
		if (existsSync(this.config.runsDir)) {
			for (const entry of readdirSync(this.config.runsDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const file = join(this.config.runsDir, entry.name, "trace.jsonl");
				// the panel opens a run by its id and the server refuses one outside RUN_ID, so such a folder
				// (a Finder copy: "<id> copy") is not listed
				if (!isRunId(entry.name)) {
					if (existsSync(file) && !this.warnedFolders.has(entry.name)) {
						this.warnedFolders.add(entry.name);
						console.warn(
							`[vcm] runs/${entry.name} is not listed: a run folder's name may hold only letters, digits, '.', '_' and '-' (rename it to open the run)`,
						);
					}
					continue;
				}
				const events = readTrace(file);
				const started = events.find((e) => e.type === "run_started");
				if (started?.type !== "run_started") continue;
				const ended = events.findLast((e) => e.type === "run_ended");
				summaries.set(entry.name, {
					runId: entry.name,
					taskId: started.run.taskId,
					variant: started.run.variant,
					model: started.run.model,
					startedAt: started.t,
					live: false,
					status: ended?.type === "run_ended" ? ended.status : "incomplete",
				});
			}
		}
		for (const run of this.runs.values()) summaries.set(run.runId, run.summary());
		return [...summaries.values()].sort((a, b) => b.startedAt - a.startedAt);
	}
}
