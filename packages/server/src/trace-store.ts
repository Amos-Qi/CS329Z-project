import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { TraceEvent, TraceEventBody } from "@vcm/protocol";

/** Append-only trace, persisted as JSONL and broadcast to subscribers. */
export class TraceStore {
	readonly events: TraceEvent[] = [];
	private listeners = new Set<(event: TraceEvent) => void>();
	private readonly file: string | undefined;

	constructor(file?: string) {
		this.file = file;
	}

	append(body: TraceEventBody): TraceEvent {
		const event = { ...body, seq: this.events.length, t: Date.now() } as TraceEvent;
		this.events.push(event);
		if (this.file) appendFileSync(this.file, `${JSON.stringify(event)}\n`);
		for (const listener of this.listeners) listener(event);
		return event;
	}

	subscribe(listener: (event: TraceEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}

/** Files readTrace has warned about: Home lists runs every few seconds, and one warning per file is enough. */
const warned = new Set<string>();

/** One trace line as an event, or undefined when it is not one (not JSON, or not an object with a type). */
function parseEvent(line: string): TraceEvent | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"
			? (value as TraceEvent)
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The events in a trace file, [] when there is none. A line that is not an event (an unclean exit can
 * leave a torn last line) is skipped, and the first read of such a file warns once; the other events
 * keep their `seq` as written.
 */
export function readTrace(file: string, warn: (message: string) => void = console.warn): TraceEvent[] {
	if (!existsSync(file)) return [];
	return parseTrace(file, readFileSync(file, "utf8"), warn);
}

/** The events in `text`, the contents of the trace file `file`, as readTrace reads them. */
export function parseTrace(file: string, text: string, warn: (message: string) => void = console.warn): TraceEvent[] {
	const events: TraceEvent[] = [];
	let skipped = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const event = parseEvent(line);
		if (event) events.push(event);
		else skipped++;
	}
	if (skipped && !warned.has(file)) {
		warned.add(file);
		warn(`[vcm] ${file}: skipped ${skipped} unreadable line${skipped === 1 ? "" : "s"} (torn write?)`);
	}
	return events;
}
