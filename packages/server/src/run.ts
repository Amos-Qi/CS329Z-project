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
import { closeOpenAttempts } from "@vcm/extension/attempts";
import {
	type AttemptCloseCause,
	type AuditReport,
	actionPath,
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
	private revising = false;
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
	/** Steered notes and corrections not yet delivered to the agent: intervention id → steered text. */
	private readonly steered = new Map<string, string>();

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
		// record them from the raw events so the trace has every attempt the agent made.
		const traced = new Set<string>();
		const rawStarts = new Map<string, { args: Record<string, unknown>; attemptId: string | null; at: number }>();
		trace.subscribe((event) => {
			if (event.type === "action_started") traced.add(event.action.actionId);
		});
		session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "user") run.markDelivered(event.message.content);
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
		const work = (async () => {
			let failure: RunFailure | undefined;
			try {
				await this.session.prompt(text);
				// A failed model call (after pi's retries) ends the prompt normally with an error message.
				const last = this.session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string };
				if (last?.role === "assistant" && last.stopReason === "error") {
					failure = { reason: "model_error", message: `Model call failed: ${last.errorMessage ?? "unknown error"}` };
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
		// 1. hook (K-note-queue): this.notes.dropAll(stopped ? "stop" : "run_ended")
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
	 * Ends the run for a Stop that a goal repair or a redo saw, while still busy: until run_ended is written another
	 * redo or goal change is refused (a redo would reopen the run under this end, which would then write its
	 * run_ended into the redo), and settled() waits for it.
	 */
	private async endWhileBusy(): Promise<void> {
		this.revising = true;
		const end = this.endRun(undefined);
		const tracked = end.catch(() => undefined);
		this.running = tracked;
		try {
			await end;
		} finally {
			if (this.running === tracked) this.running = undefined;
			this.revising = false;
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
		// hook (K-note-queue): this.notes.dropAll("stop")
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

	// ---- interventions -------------------------------------------------------------------------

	private intervention(
		kind: InterventionKind,
		fields: { moduleId?: string; attemptId?: string; note?: string } = {},
	): string {
		const interventionId = `i${++this.interventions}`;
		this.trace.append({ type: "intervention", intervention: { interventionId, kind, at: Date.now(), ...fields } });
		return interventionId;
	}

	/** A steered message reached the agent: pi appends it to the conversation as a user message. */
	private markDelivered(content: unknown): void {
		if (this.steered.size === 0) return;
		const text = typeof content === "string" ? content : JSON.stringify(content);
		for (const [interventionId, steered] of this.steered) {
			if (!text.includes(JSON.stringify(steered).slice(1, -1)) && !text.includes(steered)) continue;
			this.steered.delete(interventionId);
			this.trace.append({ type: "intervention_delivered", interventionId });
		}
	}

	/**
	 * A note to the agent, or a correction for the running module. Both are delivered with steer(),
	 * after the agent's current step (or when it continues from a boundary). docs/design.md §7.
	 */
	private async note(text: string, moduleId: string | undefined): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed) throw new Error("The note is empty");
		if (!this.session.isStreaming) throw new Error("The agent is not running, so it cannot read a note now");
		if (moduleId && this.store.activeAttempt?.moduleId !== moduleId) {
			throw new Error(`${moduleId} is not running, so it cannot take a correction; change its instructions instead`);
		}
		const interventionId = this.intervention(moduleId ? "correct" : "note", { moduleId, note: trimmed });
		const steered = moduleId ? `[Overseer] Correction for ${moduleId}: ${trimmed}` : `[Overseer] Note: ${trimmed}`;
		this.steered.set(interventionId, steered);
		await this.session.steer(steered);
	}

	async handle(message: ClientMessage): Promise<void> {
		if (this.closed) throw new ApiError(503, "shutting_down", "The server is shutting down");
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
			case "resume":
				if (this.goalRepairAbort) throw new Error("Wait for the current goal revision before continuing.");
				for (const edit of message.edits ?? []) {
					if (this.store.changes(edit))
						this.intervention("edit_instructions", { moduleId: edit.moduleId, note: edit.note });
				}
				if (message.note) this.intervention("note", { note: message.note });
				this.gate.decide(message.boundaryId, { action: "continue", edits: message.edits, note: message.note });
				return;
			case "edit":
				if (this.goalRepairAbort) throw new Error("Wait for the current goal revision before editing instructions.");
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
		if (parts.length && this.session.isStreaming) void this.session.steer(`[Overseer] ${parts.join("\n\n")}`);
	}

	async stop(): Promise<void> {
		// also seen by a redo that is still setting up: it then ends the run instead of prompting
		this.stopRequested = true;
		this.goalRepairAbort?.abort(new Error("Goal revision stopped"));
		this.intervention("stop");
		this.gate.pauseAtBoundary = false;
		this.gate.pauseAfterPlan = false;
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
		if (this.revising) throw new Error("A revision is already in progress.");
		// a run that is ending (run_ended not yet written) or being stopped takes no goal change: the repair would
		// plan after run_ended and prompt the agent again, undoing the Stop
		if (this.endState !== "open" || this.halted || !isLive(reduceTrace(this.trace.events)))
			throw new Error("Goal changes require a live run.");
		if (!plan || plan.version !== edit.planVersion) throw new Error("The plan changed. Reopen the goal before saving.");
		if (plan.tree && goalEditIsUnchanged(plan.tree, edit)) return;
		this.revising = true;
		this.stopRequested = false;
		const abort = new AbortController();
		this.goalRepairAbort = abort;
		this.notifyControl();
		let failure: unknown;
		try {
			const pending = this.gate.current;
			if (pending) this.gate.decide(pending.boundaryId, { action: "revise" });
			if (this.session.isStreaming) await this.session.abort();
			await this.settled();
			abort.signal.throwIfAborted();
			await this.extension.reviseGoal(edit, abort.signal);
			this.intervention("edit_instructions", {
				moduleId: edit.nodeId,
				note: legacyGoalEditNote(edit.nodeId),
			});
		} catch (error) {
			failure = error;
		} finally {
			// A repair that did not apply leaves the interrupted module open: close it (its definition and files are
			// kept). After a Stop or a shutdown, endRun closes it instead, with cause "stop" or "shutdown".
			const active = this.store.activeAttempt;
			if (active && !this.session.isStreaming && !this.halted)
				this.store.endAttempt(active.attemptId, {
					status: "abandoned",
					cause: "goal_revision",
					summary: GOAL_REVISION_SUMMARY,
				});
			this.goalRepairAbort = undefined;
			// after a Stop or a shutdown it stays busy until the run has ended (endWhileBusy)
			if (!this.halted) {
				this.revising = false;
				this.notifyControl();
			}
		}
		if (this.halted) {
			await this.endWhileBusy();
			return;
		}
		if (!this.session.isStreaming) {
			this.gate.pauseAfterPlan = false;
			this.gate.pauseAtBoundary = true;
			const current = this.store.currentPlan;
			const next = this.store.nextUnfinishedModule();
			this.runPrompt(`[Overseer] ${failure ? "The goal revision failed; keep the previous plan." : "The goal and related workflow have been revised. The new plan is authoritative."}
Current goal: ${current?.tree?.goal ?? this.prompt}
Plan v${current?.version}: ${JSON.stringify(current?.tree)}
The workspace files were retained. Reuse valid work and update or remove obsolete affected artifacts.
Do not repeat completed, unaffected modules. ${next ? `Call start_module with id "${next}" first; it will pause for review.` : "Check the final result."}`);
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

	private async redo(attemptId: string, edits: ModuleEdit[], note: string | undefined): Promise<void> {
		const attempt = this.store.attempt(attemptId);
		if (!attempt) throw new Error(`Unknown attempt ${attemptId}`);
		// a stale redo panel (another tab redid an earlier module) must not rewind to discarded work
		if (attempt.status === "invalidated") {
			throw new Error(`${attemptId} was already replaced by a redo; redo ${attempt.moduleId} from its current attempt`);
		}
		if (!attempt.startCheckpoint || !attempt.startEntryId) {
			throw new Error(`Attempt ${attemptId} has no checkpoint or session entry to rewind to`);
		}
		if (this.revising) throw new Error("A revision is already in progress");
		this.revising = true;
		// a Stop before this redo ended the earlier prompt; one pressed from here on cancels the redo
		this.stopRequested = false;
		this.notifyControl();
		try {
			this.intervention("revise", { moduleId: attempt.moduleId, attemptId, note });
			const pending = this.gate.current;
			if (pending) this.gate.decide(pending.boundaryId, { action: "revise" });
			if (this.session.isStreaming) await this.session.abort();
			await this.settled();
			// shutdown's fallback ended the run while this waited: rewind nothing
			if (this.finalized) return;
			// the redo continues this run: it ends with its own run_ended, also when a Stop cancels it below
			this.endState = "open";

			const discarded = [attempt, ...this.store.attemptsAfter(attemptId)]
				.filter((a) => a.status !== "invalidated")
				.map((a) => a.attemptId);
			this.store.invalidate(discarded, redoInvalidation(attempt.moduleId));
			const checkpoint = this.trace.events.find(
				(e) => e.type === "checkpoint" && e.checkpoint.commit === attempt.startCheckpoint,
			);
			if (checkpoint?.type === "checkpoint") {
				const reason = redoRestoreRationale(attempt.moduleId);
				// rewinding past a re-plan: its order and the module definitions it changed go back too
				if (this.store.restorePlan(checkpoint.checkpoint.planVersion, reason)) {
					this.store.restoreVersions(checkpoint.checkpoint.createdAt, reason);
				}
			}
			const created = this.store.applyEdits(edits);
			await this.checkpointer.restore(attempt.startCheckpoint);
			const nav = await this.session.navigateTree(attempt.startEntryId, { summarize: false });

			const version = created.find((v) => v.moduleId === attempt.moduleId) ?? this.store.latest(attempt.moduleId);
			const message = [
				nav.editorText,
				`[Overseer] I revised module ${attempt.moduleId}${version ? ` (instructions v${version.version})` : ""}. ` +
					`The workspace has been restored to its state before ${attempt.moduleId}, and all later work was discarded.`,
				note ? `Note: ${note}` : undefined,
				`Call start_module("${attempt.moduleId}") and follow its instructions, then continue with the remaining modules.`,
			]
				.filter(Boolean)
				.join("\n\n");
			// Stop pressed (or a shutdown began) while the redo was set up: nothing is prompted, the run ends
			if (this.halted) await this.endWhileBusy();
			else {
				this.revising = false;
				this.runPrompt(message);
			}
		} finally {
			this.revising = false;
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
			// a redo is being set up (abort, restore, rewind): another redo would be refused
			busy: this.revising,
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
