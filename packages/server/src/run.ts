/**
 * One agent run on one task: workspace, pi session, modules extension, boundary gate,
 * checkpoints, trace, and the intervention controller (docs/design.md §7).
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
	captureArgs,
	contentText,
	createModulesExtension,
	formatModule,
	goalEditIsUnchanged,
	MODULE_TOOLS,
	type ModuleStore,
	type ModulesHost,
	preview,
	stripAnsi,
} from "@vcm/extension";
import { attemptEnd, closeOpenAttempts, takeCheckpoint } from "@vcm/extension/attempts";
import {
	GOAL_REPAIR_CARRY_HEADING,
	NoteLedger,
	OVERSEER_MESSAGE,
	type OverseerMessageDetails,
	REDO_CARRY_HEADING,
} from "@vcm/extension/notes";
import {
	type AttemptCloseCause,
	type AttemptEnd,
	type AuditReport,
	actionPath,
	type BusyReason,
	type ClientMessage,
	GOAL_REVISION_SUMMARY,
	type GoalEdit,
	type InterventionKind,
	incompletePlanError,
	interruptedEdits,
	isLive,
	legacyGoalEditNote,
	type ModuleEdit,
	normalizePath,
	PROTOCOL_VERSION,
	type ProtocolKnobs,
	type RunControlState,
	type RunEndReason,
	type RunSettings,
	type RunSummary,
	redoInvalidation,
	redoRestoreRationale,
	reduceTrace,
	resolveKnobs,
	TRACE_VERSION,
	type TraceEventBody,
	UNASSIGNED,
} from "@vcm/protocol";
import type { ShutdownOutcome } from "./app.ts";
import { BoundaryGate } from "./boundary-gate.ts";
import { Checkpointer } from "./checkpointer.ts";
import { codeVersion } from "./config.ts";
import { ApiError } from "./errors.ts";
import { buildRunRecord, runStats, writeRecordFile } from "./run-record.ts";
import type { SessionFactory } from "./session.ts";
import { settlesWithin } from "./shutdown.ts";
import { makeRewriter, prepareWorkspace, type TaskSpec, type Variant } from "./tasks.ts";
import { TraceStore } from "./trace-store.ts";

export interface RunOptions {
	runId: string;
	runDir: string;
	task: TaskSpec;
	variant?: Variant;
	createSession: SessionFactory;
	pauseAfterPlan?: boolean;
	/** Benchmark mode: work directly in the environment's prepared repository, without copying it. */
	workspace?: string;
	/** Preserve an external benchmark's exact instruction as the user prompt. */
	prompt?: string;
	/**
	 * The protocol knobs, merged over DEFAULT_KNOBS (the production defaults: gate "all", 2 calls before a plan,
	 * limits 8 / 200 / 200) and range-checked (an invalid knob throws). run_started records the effective set.
	 */
	knobs?: Partial<ProtocolKnobs>;
	/** How the run was started, for run_started.settings: the agent (default "model") and its thinking level. */
	settings?: Partial<Pick<RunSettings, "agent" | "thinking">>;
}

/** Raw session events worth archiving for the omission audit (streaming deltas are skipped). */
const RAW_EVENTS = new Set(["tool_execution_start", "tool_execution_end", "message_end", "agent_end", "agent_settled"]);

/** Why the agent's work failed: a model call that failed after pi's retries, or something that threw. */
export interface RunFailure {
	reason: Extract<RunEndReason, "model_error" | "exception">;
	message: string;
}

/** run_ended without its type. */
type RunEnding = Omit<Extract<TraceEventBody, { type: "run_ended" }>, "type">;

/** Why a control that needs a settled run is refused while it is busy (ApiError "busy"). */
export function busyMessage(reason: BusyReason): string {
	return reason === "goal_repair"
		? "The plan is being revised after your goal change. Wait for the revised plan, or Stop."
		: "A redo is being set up. Wait until it has started, or Stop.";
}

/**
 * The controls that need a settled run: handle() refuses them while a redo is set up or a goal repair runs
 * (busyState). Stop, a pause toggle and subscribe always pass; a note is held for the next prompt (note()).
 */
const BLOCKED_WHILE_BUSY: ReadonlySet<ClientMessage["type"]> = new Set(["resume", "edit", "edit_goal", "revise"]);

/** What revise() and editGoal() throw to a direct caller while another revision is in flight (code "busy"). */
const REVISION_IN_PROGRESS = "A revision is already in progress.";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Run {
	readonly runId: string;
	readonly task: TaskSpec;
	readonly variant: Variant | undefined;
	readonly workspace: string;
	readonly trace: TraceStore;
	readonly gate: BoundaryGate;
	readonly checkpointer: Checkpointer;
	readonly store: ModuleStore;
	readonly startedAt = Date.now();
	model = "";
	private session!: AgentSession;
	private readonly runDir: string;
	private readonly rawFile: string;
	private readonly rawToolCalls = new Set<string>();
	private readonly controlListeners = new Set<(state: RunControlState) => void>();
	private baseline = "";
	private running: Promise<void> | undefined;
	/**
	 * Set while a redo is being set up (abort, snapshot, restore, rewind) or a goal repair runs, and after a Stop
	 * either of them saw, until the run has ended. controlState() reports it as busy, busyReason and busySince.
	 */
	private busyState: { reason: BusyReason; since: number } | undefined;
	/**
	 * endWhileBusy is ending the run (still busy): no prompt follows, so a note is refused (endRun has already dropped
	 * the held ones), as is a control that needs a settled run.
	 */
	private endingWhileBusy = false;
	/**
	 * The redos and goal revisions in flight (revise, editGoal), each from its first line to its last; they never
	 * reject. A set, so a call that is refused while another runs cannot hide the one still running.
	 */
	private readonly revisions = new Set<Promise<void>>();
	private goalRepairAbort: AbortController | undefined;
	private readonly extension: ReturnType<typeof createModulesExtension>;
	/** What the extension calls back into: the trace, the boundary gate and the checkpointer. */
	private readonly host: ModulesHost;
	private stopRequested = false;
	/**
	 * open: something may still end the run (endRun runs once per opening); ending: endRun is writing the end;
	 * ended: run_ended is written. runPrompt and a redo reopen it, so a redo after the end gets its own run_ended.
	 */
	private endState: "open" | "ending" | "ended" = "open";
	/** Run.shutdown sets it: endRun then closes attempts and ends the run as "shutdown". */
	private shuttingDown = false;
	/** Run.shutdown: the host's words for why it ended the run, e.g. "The server shut down (SIGTERM)". */
	private hostDetail: string | undefined;
	/** Shutdown began: handle() refuses every message. */
	private closed = false;
	/** The first shutdown() call's result, returned to later calls. */
	private shutdownResult: Promise<ShutdownOutcome> | undefined;
	/** Shutdown's fallback is ending the run: nothing ends it again, and an endRun under way writes nothing more. */
	private finalized = false;
	/** The fallback's run_ended is written: work that hung and resumes late adds nothing to the trace. */
	private sealed = false;
	private disposed = false;
	private readonly promptOverride: string | undefined;
	/** run_started.settings. */
	private readonly settings: RunSettings;
	private interventions = 0;
	/**
	 * The notes and corrections without an outcome yet: delivered (steered, with a boundary, or carried into a
	 * Redo's or goal change's prompt) or dropped (a Stop, or the run ended first). After shutdown's fallback
	 * sealed the trace it adds nothing.
	 */
	private readonly notes = new NoteLedger((event) => {
		if (!this.sealed) this.trace.append(event);
	});

	private constructor(
		options: RunOptions,
		extension: ReturnType<typeof createModulesExtension>,
		trace: TraceStore,
		host: ModulesHost,
	) {
		this.extension = extension;
		this.host = host;
		this.runId = options.runId;
		this.task = options.task;
		this.variant = options.variant;
		this.runDir = options.runDir;
		this.workspace = options.workspace ?? join(options.runDir, "workspace");
		this.promptOverride = options.prompt;
		this.settings = {
			agent: options.settings?.agent ?? "model",
			arm: "modules",
			...(options.settings?.thinking !== undefined && { thinking: options.settings.thinking }),
			pauseAfterPlan: options.pauseAfterPlan ?? false,
		};
		this.rawFile = join(options.runDir, "raw.jsonl");
		this.trace = trace;
		this.store = extension.store;
		this.checkpointer = new Checkpointer(join(options.runDir, "snapshots.git"), this.workspace, {
			excludes: options.task.snapshotExclude,
			ownsWorkspace: !options.workspace,
		});
		this.gate = new BoundaryGate(
			(e) => this.trace.append(e),
			() => this.notifyControl(),
			options.pauseAfterPlan,
		);
	}

	static async create(options: RunOptions): Promise<Run> {
		// an invalid knob throws here, before the run folder exists. The server's defaults are the production ones
		// (gate "all"), not the extension library's (gate "off")
		const knobs = resolveKnobs(options.knobs);
		mkdirSync(options.runDir, { recursive: true });
		const trace = new TraceStore(join(options.runDir, "trace.jsonl"));
		// The extension needs the host before the Run exists, so route its calls through a late-bound reference.
		let run: Run | undefined;
		const host: ModulesHost = {
			// after shutdown's fallback wrote run_ended, work that hung and resumes late adds nothing to the trace
			emit: (event) => {
				if (!run?.sealed) trace.append(event);
			},
			boundary: (request, signal) => (run as Run).gate.wait(request, signal),
			checkpoint: async (request) => {
				// boundary checkpoints keep their label and shape; the others (run_end, …) are labelled by kind
				const label = request.kind ?? request.boundary ?? "checkpoint";
				const commit = await (run as Run).checkpointer.snapshot(
					`${label}${request.attemptId ? `-${request.attemptId}` : ""}-${Date.now()}`,
				);
				return {
					checkpointId: commit.slice(0, 12),
					commit,
					boundary: request.boundary,
					...(request.kind && { kind: request.kind }),
					attemptId: request.attemptId,
					sessionEntryId: request.sessionEntryId,
					planVersion: request.planVersion,
					createdAt: Date.now(),
				};
			},
			diffCheckpoints: (from, to) => (run as Run).checkpointer.diff(from, to),
			rewriteToolResult: makeRewriter(options.variant),
		};
		const extension = createModulesExtension(host, { knobs });
		run = new Run(options, extension, trace, host);

		if (!options.workspace) await prepareWorkspace(options.task, options.variant, run.workspace);
		run.baseline = await run.checkpointer.init();
		const { session, model } = await options.createSession({
			taskId: options.task.id,
			variant: options.variant?.id,
			workspace: run.workspace,
			agentDir: join(options.runDir, ".pi-agent"),
			sessionDir: join(options.runDir, "session"),
			extension: extension.factory,
		});
		run.session = session;
		run.model = model;
		// Tool calls pi rejects before any extension hook (e.g. invalid arguments) never reach the extension;
		// record them from the raw events so the trace has every attempt the agent made (a module tool's: the
		// extension records it as a module_tool_error from its own tool_execution_end).
		const traced = new Set<string>();
		const rawStarts = new Map<string, { args: Record<string, unknown>; attemptId: string | null; at: number }>();
		trace.subscribe((event) => {
			if (event.type === "action_started") traced.add(event.action.actionId);
		});
		session.subscribe((event) => {
			if (event.type === "message_end") run.messageEnded(event.message);
			if (!RAW_EVENTS.has(event.type)) return;
			appendFileSync(run.rawFile, `${JSON.stringify({ t: Date.now(), ...event })}\n`);
			if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
			if (event.parentToolCallId || MODULE_TOOLS.has(event.toolName)) return;
			if (event.type === "tool_execution_start") {
				rawStarts.set(event.toolCallId, {
					args: event.args ?? {},
					attemptId: run.store.activeAttemptId,
					at: Date.now(),
				});
			}
			if (event.type === "tool_execution_end") {
				run.rawToolCalls.add(event.toolCallId);
				const start = rawStarts.get(event.toolCallId);
				rawStarts.delete(event.toolCallId);
				if (traced.has(event.toolCallId) || run.sealed) return;
				const content = event.result?.content;
				const text = stripAnsi(Array.isArray(content) ? contentText(content) : String(event.result ?? ""));
				trace.append({
					type: "action_started",
					action: {
						actionId: event.toolCallId,
						attemptId: start?.attemptId ?? run.store.activeAttemptId,
						tool: event.toolName,
						args: captureArgs(start?.args ?? {}),
						startedAt: start?.at ?? Date.now(),
						source: "host",
					},
				});
				trace.append({
					type: "action_ended",
					actionId: event.toolCallId,
					isError: event.isError,
					resultPreview: preview(text),
				});
			}
		});
		return run;
	}

	get prompt(): string {
		if (this.promptOverride !== undefined) return this.promptOverride;
		const base =
			this.variant?.kind === "prompt_override" && this.variant.prompt ? this.variant.prompt : this.task.prompt;
		return `${base.trim()}\n\nThe repository is in the current directory. Run the tests with \`${this.task.testCommand}\`.`;
	}

	start(): void {
		this.trace.append({
			type: "run_started",
			run: {
				runId: this.runId,
				taskId: this.task.id,
				model: this.model,
				variant: this.variant?.id,
				workspace: this.workspace,
				traceVersion: TRACE_VERSION,
				// the knobs the extension resolved: what the run really used
				protocol: { version: PROTOCOL_VERSION, knobs: this.extension.knobs, ...codeVersion() },
				settings: this.settings,
			},
			prompt: this.prompt,
		});
		this.runPrompt(this.prompt);
	}

	/** Resolves when the current agent work (including any revision) has settled. */
	async settled(): Promise<void> {
		while (this.running) await this.running;
	}

	/** Export the implementation against the initial workspace, including newly created files. */
	async implementationPatch(): Promise<string> {
		const end = await this.checkpointer.snapshot("implementation-result");
		return this.checkpointer.patch(this.baseline, end);
	}

	private runPrompt(text: string): void {
		if (this.finalized) return;
		// a new prompt (the first, a redo's, the one after a goal repair) ends the run again when it is done
		this.endState = "open";
		// deliveries count again: this prompt's branch is the one that continues
		this.notes.reopen();
		const work = (async () => {
			let failure: RunFailure | undefined;
			try {
				// Keep the session and active attempt open while recovering an early final answer.
				// Two extra turns bound recovery; benchmark shutdown still enforces the existing deadline.
				let prompt = text;
				for (let recoveries = 0; ; recoveries++) {
					await this.session.prompt(prompt);
					// A failed model call (after pi's retries) ends the prompt normally with an error message.
					const last = this.session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string };
					if (last?.role === "assistant" && last.stopReason === "error") {
						failure = { reason: "model_error", message: `Model call failed: ${last.errorMessage ?? "unknown error"}` };
						break;
					}
					if (this.halted || this.revising || this.finalized || last?.stopReason === "aborted") break;
					const next = this.store.nextUnfinishedModule();
					if (!next || recoveries >= 2) break;
					const active = this.store.activeAttempt;
					prompt = `The plan is unfinished. Continue with module ${next} using the module tools. ${
						active
							? `Module ${active.moduleId} is already active; finish it with finish_module before starting another.`
							: `Call start_module for ${next} before doing its work.`
					} If the plan contains redundant work, revise it first while preserving all user requirements and necessary validation. Complete every planned leaf with finish_module before returning a final answer.`;
				}
			} catch (e) {
				failure = { reason: "exception", message: e instanceof Error ? e.message : String(e) };
			}
			if (this.revising) return;
			try {
				await this.endRun(failure);
			} catch (e) {
				// endRun survives a failed snapshot, audit or stats; this is the trace itself failing to append
				console.error(`[vcm] ending run ${this.runId} failed:`, e);
			}
		})();
		this.running = work;
		this.notifyControl();
		void work.finally(() => {
			if (this.running === work) this.running = undefined;
			this.notifyControl();
		});
	}

	/**
	 * The one way a run ends. Every path funnels here: the agent ending its turn and a failed prompt (runPrompt),
	 * a Stop (through runPrompt, or a redo or goal repair that sees it), and the host's shutdown. It runs once
	 * per opening (endState) and writes run_ended even when the snapshot, the audit or the stats fail.
	 *
	 * Order (plan X8); the numbered hooks are where later batches add their step:
	 *   1 drop queued notes · 2 run_end checkpoint + close open attempts · 3 reason · 4 audit · 5 stats ·
	 *   6 run_ended · 7 record.json · 8 disarm
	 * When Run.shutdown's fallback ends the run while this one waits for git, it stops at the next step.
	 */
	private async endRun(failure?: RunFailure): Promise<void> {
		if (this.finalized || this.endState !== "open") return;
		this.endState = "ending";
		// a shutdown that begins while this end is being written does not change it
		const shutdown = this.shuttingDown;
		const stopped = this.stopRequested || shutdown;
		// 1. notes and corrections that never reached the agent: the overseer's Stop, or the run ended first (also
		// a shutdown: the overseer did not stop it)
		this.notes.dropAll(this.stopRequested ? "stop" : "run_ended");
		// 2. one run_end checkpoint (also with nothing open); every open attempt ends as abandoned at it
		const cause: AttemptCloseCause = shutdown ? "shutdown" : stopped ? "stop" : failure ? "error" : "unfinished";
		// the plan's first unfinished module, read before the close: nextUnfinishedModule skips abandoned attempts,
		// so a module the agent finished, started again and left open would read as finished after it
		const next = this.store.nextUnfinishedModule();
		const closed = await closeOpenAttempts(this.store, this.host, cause, this.session.sessionManager.getLeafId());
		if (closed.error) console.error(`[vcm] run-end checkpoint failed for ${this.runId}: ${closed.error}`);
		if (this.finalized) return;
		// 3. why it ended
		const ending = this.ending(stopped, shutdown, failure, next);
		// 4. the audit diffs against the run_end commit (it takes no snapshot of its own)
		try {
			const report = await this.audit(closed.checkpoint?.commit);
			if (this.finalized) return;
			this.trace.append({ type: "audit", report });
		} catch (e) {
			console.error(`[vcm] audit failed for ${this.runId}:`, e);
		}
		// 5. stats (never throws)
		this.writeStats();
		// 6.
		const ended = this.appendRunEnded(ending);
		// 7. record.json (never throws), only after this end's run_ended; a redo after the end rewrites it
		if (ended) this.writeRecord();
		// 8. an armed pause belongs to the run that ended: a later redo must not hold at its first boundary
		this.disarm();
	}

	/**
	 * run_ended's fields. A Stop (or shutdown) wins over the error an aborted model call reports. `next`: the plan's
	 * first unfinished module before the open attempts were closed.
	 */
	private ending(
		stopped: boolean,
		shutdown: boolean,
		failure: RunFailure | undefined,
		next: string | undefined,
	): RunEnding {
		const detail = shutdown && this.hostDetail ? { detail: this.hostDetail } : {};
		if (shutdown) return { status: "aborted", reason: "shutdown", ...detail };
		if (stopped) return { status: "aborted", reason: "stopped", ...detail };
		if (failure) return { status: "error", error: failure.message, reason: failure.reason, ...detail };
		if (next) {
			return {
				status: "error",
				error: incompletePlanError(next),
				reason: "incomplete_plan",
				nextModule: next,
				...detail,
			};
		}
		return { status: "completed", reason: "done", ...detail };
	}

	/** Appends run_ended unless this opening already has one (shutdown's fallback may have written it); true if it did. */
	private appendRunEnded(ending: RunEnding): boolean {
		if (this.finalized || this.endState === "ended") return false;
		this.trace.append({ type: "run_ended", ...ending });
		this.endState = "ended";
		return true;
	}

	/**
	 * Ends the run for a Stop that a goal repair or a redo saw, or for a redo that failed after the agent was stopped
	 * (`failure`), while still busy: until run_ended is written another redo or goal change is refused (a redo would
	 * reopen the run under this end, which would then write its run_ended into the redo), and settled() waits for it.
	 */
	private async endWhileBusy(reason: BusyReason, failure?: RunFailure): Promise<void> {
		this.busyState ??= { reason, since: Date.now() };
		this.endingWhileBusy = true;
		const end = this.endRun(failure);
		const tracked = end.catch(() => undefined);
		this.running = tracked;
		try {
			await end;
		} finally {
			if (this.running === tracked) this.running = undefined;
			this.endingWhileBusy = false;
			this.busyState = undefined;
			this.notifyControl();
		}
	}

	private disarm(): void {
		this.gate.pauseAtBoundary = false;
		this.gate.pauseAfterPlan = false;
		this.notifyControl();
	}

	// ---- shutdown -------------------------------------------------------------------------------

	/**
	 * The host ends the run: a server shutdown, an interrupted recording, a benchmark interrupt or time limit.
	 * Like stop(), but no overseer intervention is recorded (the overseer did not stop it), run_ended says
	 * reason "shutdown" with `detail` (the host's words), and it always finishes within `budgetMs`. When nothing
	 * ended the run in time (the abort or the run-end snapshot hung), or nothing was running that would end it,
	 * it writes run_ended itself, without git. From the first call on, handle() refuses every message. Later
	 * calls return the first call's promise. It does not dispose the session (the caller does).
	 *
	 * ended: the run ended during this call · already_ended: nothing was live · timed_out: the fallback ended it.
	 */
	shutdown(detail: string, budgetMs = 4000): Promise<ShutdownOutcome> {
		if (!this.shutdownResult) {
			this.closed = true;
			this.shutdownResult = this.shutDown(detail, budgetMs);
		}
		return this.shutdownResult;
	}

	private async shutDown(detail: string, budgetMs: number): Promise<ShutdownOutcome> {
		if (!this.busyOrLive()) return "already_ended";
		this.shuttingDown = true;
		this.hostDetail = detail;
		this.goalRepairAbort?.abort(new Error(detail));
		this.gate.pauseAtBoundary = false;
		this.gate.pauseAfterPlan = false;
		// as stop() does: a queued note must not reach the conversation after the abort; the end drops it
		this.clearQueue("discard");
		// held at a boundary: boundary_resumed(stop), as an abort does
		const pending = this.gate.current;
		if (pending) this.gate.decide(pending.boundaryId, { action: "stop" });
		this.notifyControl();
		const settled = await settlesWithin(
			(async () => {
				await this.session.abort();
				await this.quiet();
			})(),
			budgetMs,
		);
		if (settled && !isLive(reduceTrace(this.trace.events))) return "ended";
		await this.finalize(settled ? detail : `${detail} (timed out)`);
		return settled ? "ended" : "timed_out";
	}

	/** Whether anything is running (a prompt, a redo or goal revision) or the trace has not ended. */
	private busyOrLive(): boolean {
		return (
			this.running !== undefined || this.revisions.size > 0 || this.revising || isLive(reduceTrace(this.trace.events))
		);
	}

	/** Resolves when no prompt and no redo or goal revision is in flight. */
	private async quiet(): Promise<void> {
		while (this.running || this.revisions.size) {
			await this.running;
			await Promise.all(this.revisions);
		}
	}

	/**
	 * Shutdown's fallback for a run nothing else ended: no git (the snapshot may be what hung), so the open
	 * attempts close without an end state, then stats and run_ended. Once it starts, endRun writes nothing more.
	 */
	private async finalize(detail: string): Promise<void> {
		if (this.finalized || this.endState === "ended") return;
		this.finalized = true;
		this.notes.dropAll(this.stopRequested ? "stop" : "run_ended");
		const closed = await closeOpenAttempts(this.store, this.host, "shutdown", this.leafId(), { snapshot: false });
		if (closed.closed.length)
			console.warn(`[vcm] ${this.runId}: closed ${closed.closed.join(", ")} without a snapshot`);
		this.writeStats();
		this.trace.append({ type: "run_ended", status: "aborted", reason: "shutdown", detail });
		this.endState = "ended";
		this.sealed = true;
		this.writeRecord();
		this.disarm();
	}

	/** The session's current entry, or undefined when the session cannot say (it is being torn down). */
	private leafId(): string | null | undefined {
		try {
			return this.session.sessionManager.getLeafId();
		} catch {
			return undefined;
		}
	}

	/** Keeps `work` (a redo or goal revision) among the revisions in flight until it settles. */
	private tracked(work: Promise<void>): Promise<void> {
		const revision = work.then(
			() => undefined,
			() => undefined,
		);
		this.revisions.add(revision);
		void revision.then(() => this.revisions.delete(revision));
		return work;
	}

	/** A Stop or a shutdown: a redo or goal revision being set up then ends the run instead of prompting. */
	private get halted(): boolean {
		return this.stopRequested || this.shuttingDown;
	}

	/** A redo is being set up or a goal repair runs (busyState). */
	private get revising(): boolean {
		return this.busyState !== undefined;
	}

	/**
	 * What handle() answers a control that needs a settled run while it is busy: a Stop is ending it, a failed redo is
	 * ending it, or busy.
	 */
	private busyError(): ApiError {
		if (this.halted) return new ApiError(409, "not_running", "The run is being stopped.");
		if (this.endingWhileBusy) return new ApiError(409, "not_running", "The run is ending.");
		return new ApiError(409, "busy", busyMessage(this.busyState?.reason ?? "redo"));
	}

	// ---- interventions -------------------------------------------------------------------------

	private intervention(
		kind: InterventionKind,
		fields: { moduleId?: string; attemptId?: string; note?: string } = {},
	): string {
		const interventionId = `i${++this.interventions}`;
		this.trace.append({ type: "intervention", intervention: { interventionId, kind, at: Date.now(), ...fields } });
		return interventionId;
	}

	/**
	 * A message reached the agent's conversation. A steered OVERSEER_MESSAGE delivers its note; a prompt's user
	 * message delivers the notes carried into it (a Redo's, or the one after a goal change); a module tool's
	 * result delivers a note sent with a resume (it goes with the result of the boundary the agent was held at).
	 */
	private messageEnded(message: unknown): void {
		const m = message as {
			role?: string;
			customType?: string;
			details?: OverseerMessageDetails;
			toolName?: string;
			isError?: boolean;
		};
		if (m.role === "custom" && m.customType === OVERSEER_MESSAGE) this.notes.steered(m.details?.interventionId);
		else if (m.role === "user") this.notes.promptDelivered();
		else if (m.role === "toolResult" && MODULE_TOOLS.has(m.toolName ?? "")) this.boundaryResult(m.isError === true);
	}

	/**
	 * A module tool's result reached the conversation: the notes sent with a resume are delivered with it. An error
	 * result (start_module refused after the hold, e.g. its snapshot failed) does not carry them: they are steered
	 * instead, delivered after the agent's current step, unless a Stop, Redo or goal change cleared the queue
	 * since (the ledger then holds them for the next prompt) or the run ended (it dropped them).
	 */
	private boundaryResult(isError: boolean): void {
		const resteer = isError && this.session.isStreaming && !this.revising && !this.halted;
		for (const note of this.notes.boundaryResult(isError, resteer))
			void this.steer(note.text, { kind: "note", interventionId: note.interventionId });
	}

	/** Steers `text` to the agent as an OVERSEER_MESSAGE, delivered after its current step. */
	private steer(text: string, details: OverseerMessageDetails): Promise<void> {
		return this.session.sendCustomMessage(
			{ customType: OVERSEER_MESSAGE, content: text, display: true, details },
			{ deliverAs: "steer" },
		);
	}

	/**
	 * Before a boundary is released with stop or revise, and before an abort: pi polls queued steering after an
	 * abort and would put the first queued note into the conversation unanswered, and the rest into the next
	 * prompt (K-note-queue). The queued notes are then held: carried into the next prompt, or dropped. "discard"
	 * (Stop, Redo): a note pi already took off its queue lands on a branch that never continues, so it is no
	 * delivery. "keep" (goal change): the conversation goes on, so it is. Keep it in the same synchronous
	 * stretch as the decide and the abort that follow.
	 */
	private clearQueue(cut: "discard" | "keep"): void {
		this.session.clearQueue();
		this.notes.cleared(cut);
	}

	/**
	 * A note to the agent, or a correction for the running module. Both are steered (as OVERSEER_MESSAGE custom
	 * messages), after the agent's current step (or when it continues from a boundary). While a redo or a goal
	 * repair is being set up a note is held and carried into the prompt that follows; a correction is refused
	 * (it needs a running module). docs/design.md §7.
	 */
	private async note(text: string, moduleId: string | undefined): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed) throw new ApiError(400, "invalid", "The note is empty");
		// a Stop (also one a redo or goal repair saw), or a failed redo ending the run: no prompt follows, so the note
		// would never be read
		if (this.halted || this.endingWhileBusy)
			throw new ApiError(409, "not_running", "The agent is not running, so it cannot read a note now");
		const waiting = this.revising;
		if (moduleId) {
			if (waiting) throw new ApiError(409, "busy", busyMessage(this.busyState?.reason ?? "redo"));
			if (this.store.activeAttempt?.moduleId !== moduleId) {
				throw new ApiError(
					409,
					"invalid",
					`${moduleId} is not running, so it cannot take a correction; change its instructions instead`,
				);
			}
		}
		if (!waiting && !this.session.isStreaming)
			throw new ApiError(409, "not_running", "The agent is not running, so it cannot read a note now");
		const kind = moduleId ? "correct" : "note";
		const interventionId = this.intervention(kind, { moduleId, note: trimmed });
		const steered = moduleId ? `[Overseer] Correction for ${moduleId}: ${trimmed}` : `[Overseer] Note: ${trimmed}`;
		if (waiting) return this.notes.hold(interventionId, steered);
		// no await between the isStreaming check and the send (sendCustomMessage reads it synchronously): a note
		// is never appended to an idle session
		this.notes.queue(interventionId, steered);
		await this.steer(steered, { kind, interventionId });
	}

	async handle(message: ClientMessage): Promise<void> {
		if (this.closed) throw new ApiError(503, "shutting_down", "The server is shutting down");
		// one guard for the controls that need a settled run (steering §4.2): while a redo is set up or a goal repair
		// runs, a Continue, an edit, a goal change or another redo would race with it. Nothing is recorded
		if (this.busyState && BLOCKED_WHILE_BUSY.has(message.type)) throw this.busyError();
		switch (message.type) {
			case "subscribe":
				return;
			case "set_pause_at_boundary":
				this.gate.pauseAtBoundary = message.value;
				// disarming also drops the automatic pause after the first plan (the panel shows it as armed)
				if (!message.value) this.gate.pauseAfterPlan = false;
				this.intervention(message.value ? "pause" : "resume");
				this.notifyControl();
				return;
			case "resume": {
				// a stale decision card (another tab, a double click): record nothing
				if (this.gate.current?.boundaryId !== message.boundaryId)
					throw new ApiError(409, "stale", "The agent is no longer waiting at that boundary.");
				for (const edit of message.edits ?? []) {
					if (this.store.changes(edit))
						this.intervention("edit_instructions", { moduleId: edit.moduleId, note: edit.note });
				}
				// the note goes with the boundary tool's result: delivered when that result reaches the conversation
				// (start_module first takes its snapshot; a Stop or Redo meanwhile drops or carries it)
				if (message.note) {
					const noteId = this.intervention("note", { note: message.note });
					this.notes.boundary(noteId, `[Overseer] Note: ${message.note.trim()}`);
				}
				this.gate.decide(message.boundaryId, { action: "continue", edits: message.edits, note: message.note });
				return;
			}
			case "edit":
				return this.edit(message.edits, message.note);
			case "edit_goal":
				return this.editGoal(message.edit);
			case "note":
				return this.note(message.text, message.moduleId);
			case "revise":
				return this.revise(message.attemptId, message.edits, message.note);
			case "stop":
				return this.stop();
		}
	}

	private edit(edits: ModuleEdit[], note: string | undefined): void {
		// an edit that changes nothing creates no version, so it is no intervention either
		const real = edits.filter((edit) => this.store.changes(edit));
		for (const edit of real) this.intervention("edit_instructions", { moduleId: edit.moduleId, note: edit.note });
		const created = this.store.applyEdits(real);
		const active = this.store.activeAttempt;
		const activeEdit = created.find((v) => v.moduleId === active?.moduleId);
		const parts: string[] = [];
		if (activeEdit) parts.push(`The overseer updated the active module's instructions:\n${formatModule(activeEdit)}`);
		if (note) parts.push(`Overseer note: ${note}`);
		// not in the note ledger: a Stop, Redo or goal change clears it without carrying it (the new version is
		// authoritative, and start_module returns it). Nor steered while one of them aborts the agent (it may still
		// be streaming): pi would put it into the conversation after the abort, unanswered
		if (parts.length && this.session.isStreaming && !this.revising && !this.halted)
			void this.steer(`[Overseer] ${parts.join("\n\n")}`, { kind: "edit" });
	}

	async stop(): Promise<void> {
		// also seen by a redo that is still setting up: it then ends the run instead of prompting
		this.stopRequested = true;
		this.goalRepairAbort?.abort(new Error("Goal revision stopped"));
		this.intervention("stop");
		this.gate.pauseAtBoundary = false;
		this.gate.pauseAfterPlan = false;
		// before the release and the abort, with no await between them; endRun drops what was queued
		this.clearQueue("discard");
		const pending = this.gate.current;
		if (pending) this.gate.decide(pending.boundaryId, { action: "stop" });
		await this.session.abort();
		await this.settled();
		this.notifyControl();
	}

	/** Replan contracts, retaining files and unrelated completed work rather than rewinding everything. */
	editGoal(edit: GoalEdit): Promise<void> {
		return this.tracked(this.reviseGoal(edit));
	}

	private async reviseGoal(edit: GoalEdit): Promise<void> {
		const plan = this.store.currentPlan;
		if (this.revising) throw new ApiError(409, "busy", REVISION_IN_PROGRESS);
		// a run that is ending (run_ended not yet written) or being stopped takes no goal change: the repair would
		// plan after run_ended and prompt the agent again, undoing the Stop
		if (this.endState !== "open" || this.halted || !isLive(reduceTrace(this.trace.events)))
			throw new ApiError(409, "invalid", "Goal changes require a live run.");
		if (!plan || plan.version !== edit.planVersion)
			throw new ApiError(409, "stale", "The plan changed. Reopen the goal before saving.");
		if (plan.tree && goalEditIsUnchanged(plan.tree, edit)) return;
		this.busyState = { reason: "goal_repair", since: Date.now() };
		this.stopRequested = false;
		const abort = new AbortController();
		this.goalRepairAbort = abort;
		this.notifyControl();
		let failure: unknown;
		// the end state of the attempt the repair interrupted, at the before_goal_repair checkpoint
		let cutEnd: AttemptEnd | undefined;
		try {
			// queued notes wait for the prompt after the repair (carried there); the conversation goes on, so one pi
			// already took off its queue counts as delivered
			this.clearQueue("keep");
			const pending = this.gate.current;
			if (pending) this.gate.decide(pending.boundaryId, { action: "revise" });
			if (this.session.isStreaming) await this.session.abort();
			await this.settled();
			abort.signal.throwIfAborted();
			// the workspace as the repair finds it (the agent is stopped, so it stays valid while the repair plans).
			// A failed snapshot fails the repair: the old plan is kept and the interrupted attempt closes without it
			const cut = this.store.activeAttempt;
			const pre = await takeCheckpoint(this.store, this.host, "before_goal_repair", cut?.attemptId, this.leafId());
			cutEnd = cut && pre ? await attemptEnd(this.host, cut, pre.commit) : undefined;
			await this.extension.reviseGoal(edit, abort.signal, {
				...(pre && { checkpoint: pre.commit }),
				...(cutEnd && { ends: [cutEnd] }),
			});
			this.intervention("edit_instructions", {
				moduleId: edit.nodeId,
				note: legacyGoalEditNote(edit.nodeId),
			});
		} catch (error) {
			failure = error;
		} finally {
			// A repair that did not apply leaves the interrupted module open: close it (its definition and files are
			// kept), with its end state at the before_goal_repair checkpoint. After a Stop or a shutdown, endRun closes
			// it instead, with cause "stop" or "shutdown".
			const active = this.store.activeAttempt;
			if (active && !this.session.isStreaming && !this.halted) {
				const end = cutEnd?.attemptId === active.attemptId ? cutEnd : undefined;
				this.store.endAttempt(active.attemptId, {
					status: "abandoned",
					cause: "goal_revision",
					summary: GOAL_REVISION_SUMMARY,
					...(end && { endCheckpoint: end.endCheckpoint, fileChanges: end.fileChanges }),
				});
			}
			this.goalRepairAbort = undefined;
			// after a Stop or a shutdown it stays busy until the run has ended (endWhileBusy)
			if (!this.halted) {
				this.busyState = undefined;
				this.notifyControl();
			}
		}
		if (this.halted) {
			await this.endWhileBusy("goal_repair");
			return;
		}
		if (!this.session.isStreaming) {
			this.gate.pauseAfterPlan = false;
			this.gate.pauseAtBoundary = true;
			const current = this.store.currentPlan;
			const next = this.store.nextUnfinishedModule();
			// the notes held during the repair (and the ones it took off pi's queue), on success and on failure
			const carried = this.notes.carry(GOAL_REPAIR_CARRY_HEADING);
			this.runPrompt(`[Overseer] ${failure ? "The goal revision failed; keep the previous plan." : "The goal and related workflow have been revised. The new plan is authoritative."}
Current goal: ${current?.tree?.goal ?? this.prompt}
Plan v${current?.version}: ${JSON.stringify(current?.tree)}
The workspace files were retained. Reuse valid work and update or remove obsolete affected artifacts.
Do not repeat completed, unaffected modules. ${next ? `Call start_module with id "${next}" first; it will pause for review.` : "Check the final result."}${carried ? `\n${carried}` : ""}`);
		}
		if (failure) throw failure;
	}

	/**
	 * Conservative revision: rewind the conversation and workspace to just before `attemptId`
	 * started, invalidate it and everything after it, apply the edits, and re-run from there.
	 */
	revise(attemptId: string, edits: ModuleEdit[], note: string | undefined): Promise<void> {
		return this.tracked(this.redo(attemptId, edits, note));
	}

	/**
	 * A redo (docs/design.md §7): stop the agent, snapshot the workspace (before_redo: the discarded work stays
	 * inspectable), invalidate the attempt and the ones after it, restore the plan, the workspace and the
	 * conversation to before it, and prompt it again. A Stop seen before the restore ends the run with the code
	 * kept; a Stop seen after it ends the run unprompted. Anything that throws after the agent was stopped ends the
	 * run as an error ("Redo failed: …", reason exception) and rejects, so the run is never left idle (D13, D15).
	 */
	private async redo(attemptId: string, edits: ModuleEdit[], note: string | undefined): Promise<void> {
		const attempt = this.store.attempt(attemptId);
		if (!attempt) throw new ApiError(400, "invalid", `Unknown attempt ${attemptId}`);
		// a stale redo panel (another tab redid an earlier module) must not rewind to discarded work
		if (attempt.status === "invalidated") {
			throw new ApiError(
				409,
				"stale",
				`${attemptId} was already replaced by a redo; redo ${attempt.moduleId} from its current attempt`,
			);
		}
		const startCheckpoint = attempt.startCheckpoint;
		const startEntryId = attempt.startEntryId;
		if (!startCheckpoint || !startEntryId) {
			throw new ApiError(409, "invalid", `Attempt ${attemptId} has no checkpoint or session entry to rewind to`);
		}
		if (this.revising) throw new ApiError(409, "busy", REVISION_IN_PROGRESS);
		this.busyState = { reason: "redo", since: Date.now() };
		// a Stop before this redo ended the earlier prompt; one pressed from here on cancels the redo
		this.stopRequested = false;
		this.notifyControl();
		// the agent was stopped (the abort settled): from then on a failure ends the run (catch below)
		let stopped = false;
		try {
			// the run is ending (endRun is writing its run_ended): the redo reopens it after that end, so its
			// intervention must come after that run_ended, not under it (a run_ended after the revise would read as
			// ended while the redo runs). A Stop or a shutdown meanwhile cancels the redo before it began: the run stays
			// ended, and a note held meanwhile is dropped
			if (this.endState === "ending") {
				await this.settled();
				if (this.finalized || this.halted) {
					this.notes.dropAll(this.stopRequested ? "stop" : "run_ended");
					return;
				}
			}
			this.intervention("revise", { moduleId: attempt.moduleId, attemptId, note });
			// before the release and the abort: queued notes are carried into the redo prompt below
			this.clearQueue("discard");
			const pending = this.gate.current;
			if (pending) this.gate.decide(pending.boundaryId, { action: "revise" });
			if (this.session.isStreaming) await this.session.abort();
			await this.settled();
			stopped = true;
			// shutdown's fallback ended the run while this waited: rewind nothing
			if (this.finalized) return;
			// the redo continues this run: it ends with its own run_ended, also when a Stop cancels it below
			this.endState = "open";
			// Stop pressed (or a shutdown began) while the agent was being stopped: the run ends, the code is kept
			if (this.halted) {
				await this.endWhileBusy("redo");
				return;
			}

			// the workspace just before the restore, so the discarded work (bash changes included) stays inspectable;
			// a snapshot that fails means the restore would too: the catch below ends the run (D13)
			const pre = await takeCheckpoint(this.store, this.host, "before_redo", attemptId, this.leafId());
			if (!pre) throw new Error("No checkpointer to snapshot the workspace before the redo");
			// the attempt that was running when the redo was asked for gets its end state at that snapshot (D6, D7)
			const cut = this.store.activeAttempt;
			const ends = cut ? [await attemptEnd(this.host, cut, pre.commit)] : [];
			if (this.finalized) return;
			// a Stop while the snapshot was taken: nothing is invalidated or rewound, the code is kept
			if (this.halted) {
				await this.endWhileBusy("redo");
				return;
			}

			const discarded = [attempt, ...this.store.attemptsAfter(attemptId)]
				.filter((a) => a.status !== "invalidated")
				.map((a) => a.attemptId);
			this.store.invalidate(discarded, redoInvalidation(attempt.moduleId), {
				cause: "redo",
				checkpoint: pre.commit,
				ends,
			});
			const checkpoint = this.trace.events.find(
				(e) => e.type === "checkpoint" && e.checkpoint.commit === startCheckpoint,
			);
			if (checkpoint?.type === "checkpoint") {
				const reason = redoRestoreRationale(attempt.moduleId);
				// rewinding past a re-plan: its order and the module definitions it changed go back too
				if (this.store.restorePlan(checkpoint.checkpoint.planVersion, reason, attempt.moduleId)) {
					this.store.restoreVersions(checkpoint.checkpoint.createdAt, reason);
				}
			}
			const created = this.store.applyEdits(edits);
			await this.checkpointer.restore(startCheckpoint);
			const nav = await this.session.navigateTree(startEntryId, { summarize: false });

			const version = created.find((v) => v.moduleId === attempt.moduleId) ?? this.store.latest(attempt.moduleId);
			const message = [
				nav.editorText,
				`[Overseer] I revised module ${attempt.moduleId}${version ? ` (instructions v${version.version})` : ""}. ` +
					`The workspace has been restored to its state before ${attempt.moduleId}, and all later work was discarded.`,
				note ? `Note: ${note}` : undefined,
				// the notes and corrections the agent had not read (a Stop below drops them)
				this.notes.carry(REDO_CARRY_HEADING),
				`Call start_module("${attempt.moduleId}") and follow its instructions, then continue with the remaining modules.`,
			]
				.filter(Boolean)
				.join("\n\n");
			// Stop pressed (or a shutdown began) during the restore: nothing is prompted, the run ends
			if (this.halted) await this.endWhileBusy("redo");
			else {
				this.busyState = undefined;
				this.runPrompt(message);
			}
		} catch (error) {
			// the agent is stopped: end the run instead of leaving it idle (a Stop still ends it as stopped). endRun
			// writes nothing when this opening already ended. If the abort itself failed, the agent's turn may still be
			// running: its prompt ends the run as usual (a run_ended now would come before the rest of its events)
			if (stopped && !this.finalized)
				await this.endWhileBusy("redo", { reason: "exception", message: `Redo failed: ${errorText(error)}` });
			throw error;
		} finally {
			this.busyState = undefined;
			this.notifyControl();
		}
	}

	// ---- audit & state --------------------------------------------------------------------------

	/** `final`: the run_end commit to diff against the baseline; without one the final diff is skipped. */
	private async audit(final: string | undefined): Promise<AuditReport> {
		const state = reduceTrace(this.trace.events);
		const traced = new Set(state.actionOrder);
		const attributedBy = new Map<string | null, Set<string>>();
		const allAttributed = new Set<string>();
		// an edit a Stop interrupted may have written its file before reporting the abort: it still explains it
		const interrupted = new Set(
			state.attemptOrder.flatMap((id) => {
				const attempt = state.attempts[id];
				return attempt ? interruptedEdits(state, attempt).map((a) => a.actionId) : [];
			}),
		);
		for (const id of state.actionOrder) {
			const action = state.actions[id];
			if (!action || (action.isError && !interrupted.has(id))) continue;
			const declared = action.fileChanges ?? [];
			const fallback = interrupted.has(id) && !declared.length ? actionPath(state, action) : undefined;
			for (const change of fallback ? [{ path: fallback }] : declared) {
				const path = normalizePath(state, change.path);
				allAttributed.add(path);
				const set = attributedBy.get(action.attemptId) ?? new Set<string>();
				set.add(path);
				attributedBy.set(action.attemptId, set);
			}
		}
		const unattributedChanges: AuditReport["unattributedChanges"] = [];
		const seen = new Set<string>();
		for (const attemptId of state.attemptOrder) {
			const attempt = state.attempts[attemptId];
			if (!attempt || attempt.status === "invalidated") continue;
			for (const change of attempt.fileChanges ?? []) {
				seen.add(change.path);
				if (!attributedBy.get(attemptId)?.has(change.path)) unattributedChanges.push({ attemptId, path: change.path });
			}
		}
		for (const change of final ? await this.checkpointer.diff(this.baseline, final) : []) {
			if (!seen.has(change.path) && !allAttributed.has(change.path)) {
				unattributedChanges.push({ attemptId: null, path: change.path, patch: change.patch });
			}
		}
		// calls the module gate refused never ran: counted apart, in neither number (D-T5c)
		const blocked = state.actionOrder.filter((id) => state.actions[id]?.blocked).length;
		const unassigned = (state.actionsByAttempt[UNASSIGNED] ?? []).filter((id) => !state.actions[id]?.blocked).length;
		return {
			missingActions: [...this.rawToolCalls].filter((id) => !traced.has(id)),
			unattributedChanges,
			assignedActions: state.actionOrder.length - blocked - unassigned,
			unassignedActions: unassigned,
			blockedActions: blocked,
		};
	}

	/** stats.json: pi's session stats, plus the planner's usage from the trace (runStats). */
	private writeStats(): void {
		try {
			writeFileSync(
				join(this.runDir, "stats.json"),
				JSON.stringify(runStats(this.session.getSessionStats(), this.trace.events), null, 2),
			);
		} catch {
			// Stats are a convenience; never fail a run over them.
		}
	}

	/** record.json (run-record.ts), after run_ended. Session stats pi cannot give are recorded as unknown (null). */
	private writeRecord(): void {
		let stats: ReturnType<AgentSession["getSessionStats"]> | undefined;
		try {
			stats = this.session.getSessionStats();
		} catch {
			stats = undefined;
		}
		try {
			writeRecordFile(this.runDir, buildRunRecord(this.trace.events, stats));
		} catch (e) {
			// like the stats, a record is never worth failing a run over
			console.error(`[vcm] writing record.json for ${this.runId} failed:`, e);
		}
	}

	controlState(): RunControlState {
		return {
			runId: this.runId,
			live: true,
			pauseAtBoundary: this.gate.pauseAtBoundary,
			pauseAfterPlan: this.gate.pauseAfterPlan,
			pending: this.gate.current,
			// a redo is being set up (abort, snapshot, restore, rewind) or a goal repair runs: the controls that need a
			// settled run are refused (handle())
			busy: this.revising,
			...(this.busyState && { busyReason: this.busyState.reason, busySince: this.busyState.since }),
		};
	}

	onControl(listener: (state: RunControlState) => void): () => void {
		this.controlListeners.add(listener);
		return () => this.controlListeners.delete(listener);
	}

	private notifyControl(): void {
		const state = this.controlState();
		for (const listener of this.controlListeners) listener(state);
	}

	summary(): RunSummary {
		return {
			runId: this.runId,
			taskId: this.task.id,
			variant: this.variant?.id,
			model: this.model,
			startedAt: this.startedAt,
			live: true,
			status: reduceTrace(this.trace.events).status,
		};
	}

	/** Idempotent (the manager disposes every run on shutdown; benchmark.ts disposes its own). */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.goalRepairAbort?.abort();
		this.session.dispose();
	}
}
