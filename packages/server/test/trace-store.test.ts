/** Reading recorded traces (trace-store.ts): a torn or garbled line is skipped with one warning, never thrown. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceEvent } from "@vcm/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { readTrace, TraceStore } from "../src/trace-store.ts";

const EVENTS = [
	{ type: "run_started", seq: 0, t: 1, run: { runId: "r1", taskId: "toy", model: "m", workspace: "/w" }, prompt: "p" },
	{ type: "assistant_text", seq: 1, t: 2, attemptId: null, text: "hello" },
	{ type: "run_ended", seq: 2, t: 3, status: "completed" },
] as TraceEvent[];

const lines = (events: TraceEvent[]) => events.map((e) => JSON.stringify(e));

let dir: string | undefined;
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

/** A trace file with `text` in a fresh folder (readTrace warns once per file path, so every test gets its own). */
function traceFile(text: string): string {
	dir ??= mkdtempSync(join(tmpdir(), "vcm-trace-"));
	const file = join(dir, `${Math.random().toString(36).slice(2)}.jsonl`);
	writeFileSync(file, text);
	return file;
}

function read(file: string): { events: TraceEvent[]; warnings: string[] } {
	const warnings: string[] = [];
	return { events: readTrace(file, (m) => warnings.push(m)), warnings };
}

describe("readTrace", () => {
	it("reads every event of a clean file, without a warning", () => {
		const { events, warnings } = read(traceFile(`${lines(EVENTS).join("\n")}\n`));
		expect(events).toEqual(EVENTS);
		expect(warnings).toEqual([]);
	});

	it("returns the complete events before a torn last line, with one warning", () => {
		const torn = JSON.stringify({ type: "run_ended", seq: 2, t: 3, status: "completed" }).slice(0, 20);
		const file = traceFile(`${lines(EVENTS.slice(0, 2)).join("\n")}\n${torn}`);
		const { events, warnings } = read(file);
		expect(events).toEqual(EVENTS.slice(0, 2));
		expect(warnings).toEqual([`[vcm] ${file}: skipped 1 unreadable line (torn write?)`]);
	});

	it("warns about a file once, however often it is read", () => {
		const file = traceFile(`${lines(EVENTS.slice(0, 1)).join("\n")}\n{"type":`);
		expect(read(file).warnings).toHaveLength(1);
		const again = read(file);
		expect(again.events).toEqual(EVENTS.slice(0, 1));
		expect(again.warnings).toEqual([]);
	});

	it("skips lines that are not events (garbage, JSON that is no object, an object without a type) and counts them", () => {
		const file = traceFile(
			[lines(EVENTS)[0], "not json", "42", "null", "[1]", '{"seq":1}', lines(EVENTS)[1], lines(EVENTS)[2]].join("\n"),
		);
		const { events, warnings } = read(file);
		// seq values stay as written
		expect(events).toEqual(EVENTS);
		expect(warnings).toEqual([`[vcm] ${file}: skipped 5 unreadable lines (torn write?)`]);
	});

	it("gives [] for an empty file, a file of blank lines and a missing file", () => {
		expect(read(traceFile(""))).toEqual({ events: [], warnings: [] });
		expect(read(traceFile("\n  \n\n"))).toEqual({ events: [], warnings: [] });
		dir ??= mkdtempSync(join(tmpdir(), "vcm-trace-"));
		expect(read(join(dir, "missing.jsonl"))).toEqual({ events: [], warnings: [] });
	});

	it("reads CRLF line ends", () => {
		expect(read(traceFile(`${lines(EVENTS).join("\r\n")}\r\n`)).events).toEqual(EVENTS);
	});

	it("reads back what a TraceStore appended", () => {
		const file = traceFile("");
		const store = new TraceStore(file);
		store.append({ type: "assistant_text", attemptId: null, text: "one" });
		store.append({ type: "assistant_text", attemptId: null, text: "two" });
		expect(read(file).events).toEqual(store.events);
	});
});
