/** NoteLedger (notes.ts): which trace event gives a note or correction its outcome, and when. Unit, no pi. */

import type { TraceEventBody } from "@vcm/protocol";
import { describe, expect, it } from "vitest";
import { GOAL_REPAIR_CARRY_HEADING, NoteLedger, OVERSEER_MESSAGE, REDO_CARRY_HEADING } from "../src/notes.ts";

function ledger() {
	const events: TraceEventBody[] = [];
	return { notes: new NoteLedger((event) => events.push(event)), events };
}

const NOTE = "[Overseer] Note: Keep a.txt short.";
const CORRECTION = "[Overseer] Correction for M2: use Decimal for money.";

describe("NoteLedger", () => {
	it("a steered note is delivered via steer, once", () => {
		const { notes, events } = ledger();
		notes.queue("i1", NOTE);
		expect(notes.pending).toBe(1);
		notes.steered("i1");
		notes.steered("i1");
		expect(events).toEqual([{ type: "intervention_delivered", interventionId: "i1", via: "steer" }]);
		expect(notes.pending).toBe(0);
		// an outcome is final: no drop after the delivery
		notes.dropAll("stop");
		expect(events).toHaveLength(1);
	});

	it("ignores messages without an intervention id (edits) and ids it does not hold", () => {
		const { notes, events } = ledger();
		notes.queue("i1", NOTE);
		notes.steered(undefined);
		notes.steered("i9");
		expect(events).toEqual([]);
		expect(notes.pending).toBe(1);
	});

	it("after a discard clear, a late delivery does not count; the note is carried and delivered via prompt", () => {
		const { notes, events } = ledger();
		notes.queue("i1", NOTE);
		notes.queue("i2", CORRECTION);
		notes.cleared("discard");
		// pi had already taken i1 off its queue: it reaches message_end on the branch the redo leaves
		notes.steered("i1");
		expect(events).toEqual([]);
		expect(notes.carry(REDO_CARRY_HEADING)).toBe(
			`${REDO_CARRY_HEADING}\n- Note: Keep a.txt short.\n- Correction for M2: use Decimal for money.`,
		);
		notes.reopen();
		notes.promptDelivered();
		expect(events).toEqual([
			{ type: "intervention_delivered", interventionId: "i1", via: "prompt" },
			{ type: "intervention_delivered", interventionId: "i2", via: "prompt" },
		]);
		expect(notes.pending).toBe(0);
		expect(notes.carry(REDO_CARRY_HEADING)).toBeUndefined();
	});

	it("after a keep clear, a late delivery counts via steer and is not carried", () => {
		const { notes, events } = ledger();
		notes.queue("i1", NOTE);
		notes.queue("i2", CORRECTION);
		notes.cleared("keep");
		notes.steered("i1");
		expect(events).toEqual([{ type: "intervention_delivered", interventionId: "i1", via: "steer" }]);
		expect(notes.carry(GOAL_REPAIR_CARRY_HEADING)).toBe(
			`${GOAL_REPAIR_CARRY_HEADING}\n- Correction for M2: use Decimal for money.`,
		);
	});

	it("a discard clear wins over a later keep clear until reopen()", () => {
		const { notes, events } = ledger();
		notes.queue("i1", NOTE);
		notes.cleared("discard");
		notes.cleared("keep");
		notes.steered("i1");
		expect(events).toEqual([]);
		notes.reopen();
		notes.queue("i2", CORRECTION);
		notes.steered("i2");
		expect(events).toEqual([{ type: "intervention_delivered", interventionId: "i2", via: "steer" }]);
	});

	it("a queued note is not carried: pi still delivers it", () => {
		const { notes } = ledger();
		notes.queue("i1", NOTE);
		expect(notes.carry(REDO_CARRY_HEADING)).toBeUndefined();
		notes.hold("i2", CORRECTION);
		expect(notes.carry(REDO_CARRY_HEADING)).toBe(`${REDO_CARRY_HEADING}\n- Correction for M2: use Decimal for money.`);
	});

	it("a prompt delivers only the notes carried into it", () => {
		const { notes, events } = ledger();
		notes.hold("i1", NOTE);
		// the first prompt's user message: nothing was carried into it
		notes.promptDelivered();
		expect(events).toEqual([]);
		notes.carry(GOAL_REPAIR_CARRY_HEADING);
		notes.promptDelivered();
		notes.promptDelivered();
		expect(events).toEqual([{ type: "intervention_delivered", interventionId: "i1", via: "prompt" }]);
	});

	it("dropAll drops queued, held and carried notes, then nothing more", () => {
		const { notes, events } = ledger();
		notes.queue("i1", NOTE);
		notes.hold("i2", CORRECTION);
		notes.hold("i3", "[Overseer] Note: carried");
		notes.carry(REDO_CARRY_HEADING);
		notes.queue("i4", "[Overseer] Note: queued after the carry");
		notes.dropAll("stop");
		expect(events).toEqual(
			["i1", "i2", "i3", "i4"].map((interventionId) => ({
				type: "intervention_dropped",
				interventionId,
				reason: "stop",
			})),
		);
		notes.dropAll("run_ended");
		notes.steered("i1");
		notes.promptDelivered();
		notes.delivered("i2", "boundary");
		expect(events).toHaveLength(4);
		expect(notes.pending).toBe(0);
	});

	it("delivered() records a note the ledger never held, once", () => {
		const { notes, events } = ledger();
		notes.delivered("i7", "boundary");
		notes.delivered("i7", "boundary");
		expect(events).toEqual([{ type: "intervention_delivered", interventionId: "i7", via: "boundary" }]);
	});

	it("a resume's note is delivered via boundary when the module tool's result arrives, not before", () => {
		const { notes, events } = ledger();
		notes.boundary("i1", NOTE);
		expect(events).toEqual([]);
		// not carried while it rides on the boundary result
		expect(notes.carry(REDO_CARRY_HEADING)).toBeUndefined();
		notes.boundaryResult(false);
		notes.boundaryResult(false);
		expect(events).toEqual([{ type: "intervention_delivered", interventionId: "i1", via: "boundary" }]);
		expect(notes.pending).toBe(0);
	});

	it("a resume's note whose result lands after a discard clear is carried (Redo) or dropped (Stop)", () => {
		const redo = ledger();
		redo.notes.boundary("i1", NOTE);
		redo.notes.cleared("discard");
		// start_module returns after its snapshot, on the branch the redo leaves
		redo.notes.boundaryResult(false);
		expect(redo.events).toEqual([]);
		expect(redo.notes.carry(REDO_CARRY_HEADING)).toBe(`${REDO_CARRY_HEADING}\n- Note: Keep a.txt short.`);
		redo.notes.reopen();
		redo.notes.promptDelivered();
		expect(redo.events).toEqual([{ type: "intervention_delivered", interventionId: "i1", via: "prompt" }]);

		const stop = ledger();
		stop.notes.boundary("i1", NOTE);
		stop.notes.cleared("discard");
		stop.notes.boundaryResult(false);
		stop.notes.dropAll("stop");
		expect(stop.events).toEqual([{ type: "intervention_dropped", interventionId: "i1", reason: "stop" }]);
	});

	it("a resume's note whose result lands after a keep clear is delivered via boundary and not carried", () => {
		const { notes, events } = ledger();
		notes.boundary("i1", NOTE);
		notes.cleared("keep");
		notes.boundaryResult(false);
		expect(events).toEqual([{ type: "intervention_delivered", interventionId: "i1", via: "boundary" }]);
		expect(notes.carry(GOAL_REPAIR_CARRY_HEADING)).toBeUndefined();
	});

	it("a resume's note in an error result is not delivered: it is held", () => {
		const { notes, events } = ledger();
		notes.boundary("i1", NOTE);
		notes.boundaryResult(true);
		// the next module tool's result does not carry it either
		notes.boundaryResult(false);
		expect(events).toEqual([]);
		notes.dropAll("run_ended");
		expect(events).toEqual([{ type: "intervention_dropped", interventionId: "i1", reason: "run_ended" }]);
	});

	it("with resteer, an error result returns the notes still on their way, queued again for the host to steer", () => {
		const { notes, events } = ledger();
		notes.boundary("i1", NOTE);
		notes.boundary("i2", CORRECTION);
		const again = notes.boundaryResult(true, true);
		expect(again.map((note) => [note.interventionId, note.text, note.state])).toEqual([
			["i1", NOTE, "queued"],
			["i2", CORRECTION, "queued"],
		]);
		// queued: pi delivers them via steer, and a later module tool result does not count them
		notes.boundaryResult(false);
		expect(events).toEqual([]);
		notes.steered("i1");
		notes.steered("i2");
		expect(events.map((e) => e.type === "intervention_delivered" && e.via)).toEqual(["steer", "steer"]);
		expect(notes.boundaryResult(true, true)).toEqual([]);
	});

	it("with resteer, an error result returns no note a clear held or the run's end dropped", () => {
		for (const cut of ["discard", "keep"] as const) {
			const { notes } = ledger();
			notes.boundary("i1", NOTE);
			notes.cleared(cut);
			expect(notes.boundaryResult(true, true)).toEqual([]);
			// held for the next prompt
			expect(notes.carry(GOAL_REPAIR_CARRY_HEADING)).toContain("Keep a.txt short.");
		}
		const { notes, events } = ledger();
		notes.boundary("i1", NOTE);
		notes.dropAll("stop");
		expect(notes.boundaryResult(true, true)).toEqual([]);
		expect(events).toEqual([{ type: "intervention_dropped", interventionId: "i1", reason: "stop" }]);
	});

	it("carry() with nothing held returns undefined", () => {
		const { notes } = ledger();
		expect(notes.carry(REDO_CARRY_HEADING)).toBeUndefined();
	});

	it("keeps a text without the [Overseer] prefix as it is", () => {
		const { notes } = ledger();
		notes.hold("i1", "Plain text");
		expect(notes.carry("H")).toBe("H\n- Plain text");
	});

	it("names the custom message type the pin test in pi-queue.test.ts uses", () => {
		expect(OVERSEER_MESSAGE).toBe("vcm-overseer");
	});
});
