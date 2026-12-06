/**
 * Honest delivery of the overseer's notes and corrections (K-note-queue, docs/design.md §7). Harness-neutral:
 * the server's Run uses it now, a guest-mode host later. Imported by subpath, as "@vcm/extension/notes".
 *
 * A note reaches the agent in one of three ways, and the trace says which (intervention_delivered.via):
 * - "steer": pi's steering queue put it into the conversation after the agent's current step (its
 *   OVERSEER_MESSAGE custom message reached message_end);
 * - "boundary": it went with the result of the boundary the agent was held at (resume with a note), and that
 *   module tool's result reached message_end;
 * - "prompt": it was carried, in one block, into the prompt that follows a Redo or a goal change.
 * Otherwise it is dropped (intervention_dropped): a Stop, or the run ended first.
 *
 * The host's part: steer notes as OVERSEER_MESSAGE custom messages with their intervention id in `details`,
 * hand a note sent with a resume to boundary() and call boundaryResult() at each module tool result's message_end,
 * call cleared() whenever it clears pi's queue (before releasing a boundary with stop or revise, and before
 * an abort: pi polls queued steering after an abort), reopen() when a new prompt starts, carry() while
 * building a Redo's or goal change's prompt, and dropAll() before the run's audit and run_ended.
 */

import type { NoteDeliveryVia, NoteDropReason, TraceEventBody } from "@vcm/protocol";

/** customType of the custom messages that steer the overseer's notes, corrections and edits to the agent. */
export const OVERSEER_MESSAGE = "vcm-overseer";

/** `details` of an OVERSEER_MESSAGE: what it carries, and the intervention it delivers (notes and corrections). */
export interface OverseerMessageDetails {
	kind: "note" | "correct" | "edit";
	interventionId?: string;
}

/** The first line of the block of unread notes carried into a Redo's prompt. */
export const REDO_CARRY_HEADING =
	"[Overseer] Notes and corrections you had not read yet (written before this redo; apply them where they still fit):";
/** The first line of the block of unread notes carried into the prompt after a goal change. */
export const GOAL_REPAIR_CARRY_HEADING = "[Overseer] Notes and corrections you have not read yet:";

const PREFIX = "[Overseer] ";

interface LedgerNote {
	interventionId: string;
	/** What the agent reads, e.g. "[Overseer] Note: …". */
	text: string;
	/**
	 * queued: in pi's steering queue. boundary: in the result of the boundary tool the agent was held at, which has
	 * not reached the conversation yet. held: waits for the next prompt. carried: in the next prompt's block.
	 */
	state: "queued" | "boundary" | "held" | "carried";
	/** Sent with a resume: boundaryResult() delivers it, also once cleared() held it ("keep"). */
	withResult?: boolean;
}

/** The notes and corrections that have no outcome yet, and the trace events that give them one. */
export class NoteLedger {
	private readonly notes = new Map<string, LedgerNote>();
	/** Every intervention that already has an outcome: it never gets a second one. */
	private readonly settled = new Set<string>();
	/**
	 * Set by cleared() until reopen(). "discard": a delivery now lands on a branch that a Redo navigates away
	 * from, or that never continues after a Stop, so it does not count (the note stays held). "keep": the
	 * conversation goes on on the same branch (a goal change), so a note pi had already taken off its queue
	 * is genuinely delivered.
	 */
	private cut: "discard" | "keep" | undefined;
	private readonly emit: (event: TraceEventBody) => void;

	constructor(emit: (event: TraceEventBody) => void) {
		this.emit = emit;
	}

	/** A note the host just put into pi's steering queue. */
	queue(interventionId: string, text: string): void {
		this.notes.set(interventionId, { interventionId, text, state: "queued" });
	}

	/** A note that waits for the next prompt (the run is busy with a Redo or a goal change). */
	hold(interventionId: string, text: string): void {
		this.notes.set(interventionId, { interventionId, text, state: "held" });
	}

	/**
	 * A note sent with a resume: it goes with the result of the boundary tool the agent was held at, which reaches
	 * the conversation only when that tool returns (start_module first takes its snapshot): boundaryResult().
	 */
	boundary(interventionId: string, text: string): void {
		this.notes.set(interventionId, { interventionId, text, state: "boundary", withResult: true });
	}

	/**
	 * A module tool's result reached message_end: the notes sent with a resume are delivered {via: "boundary"}.
	 * Not while the queue was cleared with "discard" (the result lands on a branch that a Redo leaves, or that
	 * never continues after a Stop: the note stays held). An error result does not carry them: with `resteer`, the
	 * notes still on their way in it (no Stop, Redo or goal change cleared the queue since) are queued again and
	 * returned, for the host to steer; the rest are held. A note with an outcome is never returned.
	 */
	boundaryResult(isError: boolean, resteer = false): LedgerNote[] {
		if (this.cut === "discard") return [];
		const again: LedgerNote[] = [];
		for (const note of [...this.notes.values()]) {
			if (!note.withResult || note.state === "carried") continue;
			if (!isError) {
				this.delivered(note.interventionId, "boundary");
				continue;
			}
			note.withResult = false;
			if (resteer && note.state === "boundary") {
				note.state = "queued";
				again.push({ ...note });
			} else note.state = "held";
		}
		return again;
	}

	/**
	 * pi delivered an OVERSEER_MESSAGE (its message_end): intervention_delivered {via: "steer"}. Ignored for
	 * messages without an intervention id (edits), for notes that already have an outcome, and while the
	 * queue was cleared with "discard".
	 */
	steered(interventionId: string | undefined): void {
		if (interventionId === undefined || !this.notes.has(interventionId) || this.cut === "discard") return;
		this.delivered(interventionId, "steer");
	}

	/**
	 * The host cleared pi's queue: every queued note, and every note in a boundary result that has not reached the
	 * conversation, is held for the next prompt. "discard" wins until reopen().
	 */
	cleared(cut: "discard" | "keep"): void {
		this.cut = this.cut === "discard" ? "discard" : cut;
		for (const note of this.notes.values())
			if (note.state === "queued" || note.state === "boundary") note.state = "held";
	}

	/**
	 * The block for the next prompt (`heading`, then one line per note without its "[Overseer] " prefix), or
	 * undefined when nothing waits. Held notes become carried: promptDelivered() delivers them.
	 */
	carry(heading: string): string | undefined {
		const waiting = [...this.notes.values()].filter((note) => note.state === "held" || note.state === "carried");
		if (!waiting.length) return undefined;
		for (const note of waiting) note.state = "carried";
		const lines = waiting.map(
			(note) => `- ${note.text.startsWith(PREFIX) ? note.text.slice(PREFIX.length) : note.text}`,
		);
		return [heading, ...lines].join("\n");
	}

	/** A new prompt starts: deliveries count again. */
	reopen(): void {
		this.cut = undefined;
	}

	/** A prompt's user message reached the agent: the notes carried into it are delivered {via: "prompt"}. */
	promptDelivered(): void {
		for (const note of [...this.notes.values()]) {
			if (note.state === "carried") this.delivered(note.interventionId, "prompt");
		}
	}

	/** intervention_dropped for every note without an outcome (queued, boundary, held or carried). Call before audit/run_ended. */
	dropAll(reason: NoteDropReason): void {
		for (const interventionId of [...this.notes.keys()]) {
			this.notes.delete(interventionId);
			this.settled.add(interventionId);
			this.emit({ type: "intervention_dropped", interventionId, reason });
		}
	}

	/** intervention_delivered {via}, once per intervention (also for one the ledger never held). */
	delivered(interventionId: string, via: NoteDeliveryVia): void {
		if (this.settled.has(interventionId)) return;
		this.notes.delete(interventionId);
		this.settled.add(interventionId);
		this.emit({ type: "intervention_delivered", interventionId, via });
	}

	/** Notes without an outcome yet. */
	get pending(): number {
		return this.notes.size;
	}
}
