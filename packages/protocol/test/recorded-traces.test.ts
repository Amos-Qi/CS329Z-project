/**
 * Every trace recorded in this checkout's `runs/` (git-ignored, so absent in a fresh clone: then skipped) still
 * reduces and derives without throwing, and keeps the invariants the views rely on.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	activePlanning,
	computeFlags,
	criteria,
	currentAction,
	decision,
	describeEvent,
	displayStatus,
	endedInAttempt,
	fileStats,
	isLive,
	noteDelivery,
	openGoalRepair,
	pauseSlot,
	queuedNotes,
	reduceTrace,
	type TraceEvent,
} from "../src/index.ts";

const RUNS = fileURLToPath(new URL("../../../runs", import.meta.url));

/** runs/<id>/trace.jsonl, in name order. */
function traceFiles(): string[] {
	if (!existsSync(RUNS)) return [];
	return readdirSync(RUNS)
		.sort()
		.map((dir) => join(RUNS, dir, "trace.jsonl"))
		.filter((file) => existsSync(file));
}

/** The events of one trace; a torn last line (the process died mid-write) is left out. */
function readTrace(file: string): TraceEvent[] {
	const lines = readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	return lines.flatMap((line, i) => {
		try {
			return [JSON.parse(line) as TraceEvent];
		} catch (error) {
			if (i === lines.length - 1) return [];
			throw error;
		}
	});
}

const files = traceFiles();

describe.skipIf(files.length === 0)("recorded traces in runs/", () => {
	it("reduce, derive and describe without throwing", () => {
		const failures: string[] = [];
		for (const file of files) {
			try {
				const events = readTrace(file);
				const state = reduceTrace(events);
				for (const id of state.moduleOrder) {
					displayStatus(state, id);
					criteria(state, id);
				}
				computeFlags(state);
				currentAction(state);
				decision(state);
				pauseSlot(state);
				endedInAttempt(state);
				openGoalRepair(state);
				activePlanning(state);
				for (const i of state.interventions) noteDelivery(state, i);
				for (const attempt of Object.values(state.attempts)) fileStats(state, attempt);
				for (const event of events) expect(typeof describeEvent(event, state).summary).toBe("string");
				// a finished run has no queued note and no running planner
				if (!isLive(state)) {
					expect(queuedNotes(state)).toEqual([]);
					expect(state.planning.filter((p) => p.status === "running")).toEqual([]);
				}
			} catch (error) {
				failures.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		expect(failures).toEqual([]);
	});
});
