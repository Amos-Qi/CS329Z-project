import type {
	BoundaryKind,
	Checkpoint,
	CheckpointKind,
	FileChange,
	ModuleEdit,
	ModuleId,
	TraceEventBody,
} from "@vcm/protocol";

export interface BoundaryRequest {
	boundaryId: string;
	boundary: BoundaryKind;
	moduleId?: ModuleId;
	attemptId?: string;
}

export type BoundaryDecision =
	| { action: "continue"; edits?: ModuleEdit[]; note?: string }
	/** The host will rewind after the run settles; the tool ends the run. */
	| { action: "revise" }
	| { action: "stop" };

export interface CheckpointRequest {
	/** The module boundary it is taken at: set for boundary checkpoints only. */
	boundary?: BoundaryKind;
	/**
	 * What it is for. Absent: "boundary". The others are not boundaries: "run_end" (the workspace when the run
	 * ended, attempts.ts) and the safety snapshots before a redo or a goal repair. A host copies it into the
	 * Checkpoint it returns (only when set, so boundary checkpoints stay as older traces wrote them).
	 */
	kind?: CheckpointKind;
	attemptId?: string;
	sessionEntryId?: string | null;
	planVersion: number;
}

/**
 * What the extension needs from whoever runs it. The server implements this with a trace store,
 * a boundary gate and a shadow-git checkpointer; the standalone CLI host only writes a file.
 */
export interface ModulesHost {
	emit(event: TraceEventBody): void;
	/**
	 * Resolves immediately unless the user asked to pause at the next boundary.
	 *
	 * Before resolving with `stop` or `revise`, clear the session's message queue
	 * (`AgentSession.clearQueue()`). The tool then aborts the run, and pi polls queued steering after an
	 * abort: it would put the first queued message into the transcript, unanswered, and stream once more
	 * with the aborted signal; the rest would reach the next prompt. The extension cannot do this itself
	 * (its context has no clearQueue). pi's TUI does it in its abort handler; an SDK host must do it here.
	 */
	boundary(request: BoundaryRequest, signal?: AbortSignal): Promise<BoundaryDecision>;
	checkpoint?(request: CheckpointRequest): Promise<Checkpoint | undefined>;
	/** Files changed between two checkpoints, with patches. */
	diffCheckpoints?(fromCommit: string, toCommit: string): Promise<FileChange[]>;
	/** Seeded-failure hook: return replacement text for a tool result, or undefined to keep it. */
	rewriteToolResult?(toolName: string, input: Record<string, unknown>, text: string): string | undefined;
}

export interface ModulesExtensionOptions {
	/** Benchmarks may require a plan even when the agent judges the request simple. */
	requirePlan?: boolean;
	/**
	 * A bash command is recorded as a test run when one of its simple commands (quoted strings and heredoc
	 * bodies removed) matches this. Default: TEST_COMMAND (pytest or `python -m pytest`, `node --test`, or a
	 * package's test script such as `npm test`).
	 */
	testCommandPattern?: RegExp;
	/** Remind about unassigned changes after planning and shell writes. Default: true. */
	remindUnassigned?: boolean;
	/**
	 * After planning, block work tools (including shell commands) while no module is
	 * active. Simple requests may use up to two direct tool calls without a plan. Default: false.
	 */
	gateEdits?: boolean;
}
