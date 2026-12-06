/**
 * Closing attempts that never reached finish_module, and the non-boundary checkpoints that record their end
 * state. Harness-neutral: everything goes through a ModuleStore and a ModulesHost, so the server's Run, a
 * guest-mode pi host and other adapters share it. Imported by subpath, as "@vcm/extension/attempts".
 *
 * When to close is the host's decision (`cause`). In host mode a run end (Stop, an error, the agent ending its
 * turn, a shutdown) closes every open attempt. A guest host where the user may continue a module in the next
 * turn should close only on a real end (session shutdown, the panel's Stop), never on every turn end.
 */

import type { Attempt, AttemptCloseCause, AttemptEnd, Checkpoint, CheckpointKind, FileChange } from "@vcm/protocol";
import type { ModulesHost } from "./host.ts";
import type { ModuleStore } from "./store.ts";

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The end state of `attempt` at `commit`: the commit and the files it changed since its start checkpoint.
 * Never throws: a diff that fails (also one that throws before returning its promise) gives no file list.
 */
export async function attemptEnd(host: ModulesHost, attempt: Attempt, commit: string): Promise<AttemptEnd> {
	let fileChanges: FileChange[] | undefined;
	if (attempt.startCheckpoint && host.diffCheckpoints) {
		try {
			fileChanges = await host.diffCheckpoints(attempt.startCheckpoint, commit);
		} catch {
			fileChanges = undefined;
		}
	}
	return { attemptId: attempt.attemptId, endCheckpoint: commit, fileChanges };
}

/**
 * Takes a checkpoint that is not a module boundary and emits it. Undefined when the host has no checkpointer;
 * throws when the host's checkpoint throws.
 */
export async function takeCheckpoint(
	store: ModuleStore,
	host: ModulesHost,
	kind: Exclude<CheckpointKind, "boundary">,
	attemptId?: string,
	sessionEntryId?: string | null,
): Promise<Checkpoint | undefined> {
	const cp = await host.checkpoint?.({ kind, attemptId, sessionEntryId, planVersion: store.planVersion });
	if (!cp) return undefined;
	// a host that does not copy the kind would make it read as a boundary checkpoint
	const checkpoint = cp.kind === kind ? cp : { ...cp, kind };
	host.emit({ type: "checkpoint", checkpoint });
	return checkpoint;
}

export interface CloseResult {
	/** The run_end checkpoint (absent without a snapshot, without a checkpointer, or when it failed). */
	checkpoint?: Checkpoint;
	/** The attempts it closed, in start order (not those another caller closed while it waited). */
	closed: string[];
	/** Why the run_end checkpoint failed; the attempts were then closed without an end state. */
	error?: string;
}

/**
 * A run end: one `run_end` checkpoint (also with nothing open, so the final workspace is addressable from the
 * trace), then every open attempt ends as "abandoned" with `cause` and that end state. With
 * `snapshot: false` (a host out of time) it takes no checkpoint and closes the attempts without an end state.
 * Never throws for a failed checkpoint or diff: the attempts are closed anyway and the failure is returned.
 * An attempt that another caller closed while this one waited for git (a host's timed-out fallback running
 * next to a slow snapshot) is left alone, so it gets exactly one attempt_ended.
 */
export async function closeOpenAttempts(
	store: ModuleStore,
	host: ModulesHost,
	cause: AttemptCloseCause,
	sessionEntryId?: string | null,
	{ snapshot = true }: { snapshot?: boolean } = {},
): Promise<CloseResult> {
	const open = store.openAttempts();
	let checkpoint: Checkpoint | undefined;
	let error: string | undefined;
	if (snapshot) {
		try {
			checkpoint = await takeCheckpoint(store, host, "run_end", open.at(-1)?.attemptId, sessionEntryId);
		} catch (e) {
			error = message(e);
		}
	}
	const closed: string[] = [];
	for (const attempt of open) {
		if (attempt.status !== "running") continue;
		const end = checkpoint ? await attemptEnd(host, attempt, checkpoint.commit) : undefined;
		if (attempt.status !== "running") continue;
		store.endAttempt(attempt.attemptId, {
			status: "abandoned",
			cause,
			endCheckpoint: end?.endCheckpoint,
			fileChanges: end?.fileChanges,
		});
		closed.push(attempt.attemptId);
	}
	return { checkpoint, closed, error };
}
