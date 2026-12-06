import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { STUDY_KINDS, STUDY_MAX_BYTES, type StudyEntry } from "@vcm/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { studyLogHandler } from "../src/study-log.ts";

/** While `hold` is set, the handler's appendFile waits for it (to catch a write in flight); `entered` counts calls. */
const writes = vi.hoisted(() => ({ hold: undefined as Promise<void> | undefined, entered: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...real,
		appendFile: async (...args: Parameters<typeof real.appendFile>) => {
			writes.entered++;
			await writes.hold;
			return real.appendFile(...args);
		},
	};
});

let root: string;
/** The log folder: not there yet (the handler creates it). */
let dir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "vcm-study-"));
	dir = join(root, "nested", "study-logs");
});

afterEach(() => {
	writes.hold = undefined;
	writes.entered = 0;
	rmSync(root, { recursive: true, force: true });
});

/** What the handler answered. */
interface Reply {
	status: number;
	headers: Record<string, string>;
	json(): Promise<any>;
}

/** A response as node:http gives one, enough for the handler: it emits `finish` when it ends. */
function response(): { res: ServerResponse; answer(): Omit<Reply, "json"> & { text: string } } {
	let status = 0;
	let headers: Record<string, string> = {};
	let text = "";
	const res = Object.assign(new EventEmitter(), {
		writeHead(code: number, h: Record<string, string> = {}) {
			status = code;
			headers = h;
			return res;
		},
		end(chunk?: string) {
			text = chunk ?? "";
			queueMicrotask(() => res.emit("finish"));
			return res;
		},
	});
	return { res: res as unknown as ServerResponse, answer: () => ({ status, headers, text }) };
}

/** Calls the handler with `req`, as node:http would. */
async function handle(req: IncomingMessage): Promise<Reply> {
	const { res, answer } = response();
	await studyLogHandler(dir)(req, res);
	await new Promise((r) => setTimeout(r, 0));
	const { text, ...rest } = answer();
	return { ...rest, json: async () => JSON.parse(text) };
}

/**
 * Calls the handler as node:http would (no socket: the sandbox the tests run in may not allow one): the
 * body arrives in 1 KB chunks, with a content-length unless `chunked`.
 */
async function request(body: string, type: string | undefined, chunked = false): Promise<Reply> {
	return handle(studyRequest(body, type, chunked));
}

/** A request as node:http gives one, with `body` in 1 KB chunks. */
function studyRequest(body: string, type: string | undefined, chunked = false): IncomingMessage {
	const bytes = Buffer.from(body, "utf8");
	const chunks: Buffer[] = [];
	for (let i = 0; i < bytes.length; i += 1024) chunks.push(bytes.subarray(i, i + 1024));
	const req = Readable.from(chunks) as unknown as IncomingMessage;
	req.method = "POST";
	req.url = "/api/study/log";
	req.headers = {
		...(type === undefined ? {} : { "content-type": type }),
		...(chunked ? { "transfer-encoding": "chunked" } : { "content-length": String(bytes.length) }),
	};
	return req;
}

const entry = (over: Partial<Record<keyof StudyEntry, unknown>> = {}): Record<string, unknown> => ({
	pid: "P03",
	trace: "T2",
	probe: 41,
	run: "20261106-210005-toy-shop-discounts-misleading-doc",
	kind: "error_flag",
	t: 12345,
	at: "2026-12-05T14:02:03.456Z",
	detail: { view: "modules", seq: 41, sel: "M2" },
	...over,
});

function post(body: unknown, type = "application/json", chunked = false): Promise<Reply> {
	return request(typeof body === "string" ? body : JSON.stringify(body), type, chunked);
}

/** The lines written to <dir>/<pid>.jsonl, parsed. */
function lines(pid = "P03"): Record<string, unknown>[] {
	const file = join(dir, `${pid}.jsonl`);
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.map((l) => JSON.parse(l));
}

describe("POST /api/study/log", () => {
	it("appends one JSON line per event to <pid>.jsonl, creating the folder", async () => {
		expect(existsSync(dir)).toBe(false);
		const first = await post(entry({ kind: "open", t: 80, detail: { view: "log" } }));
		expect(first.status).toBe(204);
		const second = await post(entry());
		expect(second.status).toBe(204);
		await post(entry({ pid: "P04", kind: "close" }));

		const written = lines();
		expect(written).toHaveLength(2);
		expect(written[0]).toMatchObject({
			pid: "P03",
			trace: "T2",
			probe: 41,
			kind: "open",
			t: 80,
			detail: { view: "log" },
		});
		expect(written[1]).toMatchObject({ ...entry(), received: expect.any(String) });
		expect(Number.isFinite(Date.parse(written[1]?.received as string))).toBe(true);
		expect(lines("P04").map((l) => l.kind)).toEqual(["close"]);
		expect(readdirSync(dir).sort()).toEqual(["P03.jsonl", "P04.jsonl"]);
	});

	it("takes every kind, a JSON content type with a charset, and a missing detail as {}", async () => {
		for (const kind of STUDY_KINDS) expect((await post(entry({ kind }))).status).toBe(204);
		expect((await post(entry(), "application/json; charset=utf-8")).status).toBe(204);
		const { detail: _, ...bare } = entry();
		expect((await post(bare)).status).toBe(204);
		const written = lines();
		expect(written.map((l) => l.kind)).toEqual([...STUDY_KINDS, "error_flag", "error_flag"]);
		expect(written.at(-1)?.detail).toEqual({});
	});

	it("keeps only the entry's fields", async () => {
		await post({ ...entry(), extra: "x", received: "forged" });
		const [line] = lines();
		expect(Object.keys(line ?? {}).sort()).toEqual(
			["at", "detail", "kind", "pid", "probe", "received", "run", "t", "trace"].sort(),
		);
		expect(line?.received).not.toBe("forged");
	});

	const big = entry({ detail: { pad: "x".repeat(STUDY_MAX_BYTES) } });
	/** Refused before the body is read: by its content type (415) or its size (413). */
	const unread: [string, number, string, () => Promise<Reply>][] = [
		["a content type other than JSON", 415, "unsupported_media_type", () => post(entry(), "text/plain")],
		["no content type", 415, "unsupported_media_type", () => request(JSON.stringify(entry()), undefined)],
		["a form body", 415, "unsupported_media_type", () => post("pid=P03", "application/x-www-form-urlencoded")],
		["a body over 8 KB", 413, "body_too_large", () => post(big)],
		["a body over 8 KB sent without a length", 413, "body_too_large", () => post(big, "application/json", true)],
	];
	for (const [what, status, code, send] of unread) {
		it(`rejects ${what} with ${status} and writes nothing`, async () => {
			const res = await send();
			expect(res.status).toBe(status);
			expect(await res.json()).toEqual({ error: expect.any(String), code });
			expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
		});
	}

	const rejected: [string, () => Promise<Reply>][] = [
		["malformed JSON", () => post('{"pid": "P03",')],
		["an array", () => post([entry()])],
		["a missing pid", () => post(entry({ pid: undefined }))],
		...["P3", "P003", "p03", "Q03", "../P03", "P03/x", 3].map((pid): [string, () => Promise<Reply>] => [
			`pid ${JSON.stringify(pid)}`,
			() => post(entry({ pid })),
		]),
		...["T", "T123", "t2", "2", "T2a", 2].map((trace): [string, () => Promise<Reply>] => [
			`trace ${JSON.stringify(trace)}`,
			() => post(entry({ trace })),
		]),
		...[4.5, "41", -1, null, undefined].map((probe): [string, () => Promise<Reply>] => [
			`probe ${JSON.stringify(probe)}`,
			() => post(entry({ probe })),
		]),
		...["flag", "", "OPEN", 1].map((kind): [string, () => Promise<Reply>] => [
			`kind ${JSON.stringify(kind)}`,
			() => post(entry({ kind })),
		]),
		["a missing run", () => post(entry({ run: undefined }))],
		["a run id with a slash", () => post(entry({ run: "../runs" }))],
		["t that is not a number", () => post(entry({ t: "12" }))],
		["at that is not an ISO time", () => post(entry({ at: "yesterday" }))],
		["detail that is not an object", () => post(entry({ detail: ["x"] }))],
	];
	for (const [what, send] of rejected) {
		it(`rejects ${what} with 400 and writes nothing`, async () => {
			const res = await send();
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({
				error: expect.any(String),
				code: expect.stringMatching(/^(bad_json|bad_request)$/),
			});
			expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
		});
	}

	it("closes the connection when it refuses a body it has not read to the end", async () => {
		expect((await post(entry(), "text/plain")).headers.connection).toBe("close");
		expect((await post(big)).headers.connection).toBe("close");
		expect((await post(big, "application/json", true)).headers.connection).toBe("close");
		// a body it has read whole: the connection can stay open
		expect((await post('{"pid": "P03",')).headers.connection).toBeUndefined();
	});

	it("stops reading an endless body once it passes 8 KB, and destroys the request", async () => {
		let pushed = 0;
		const endless = new Readable({
			// (buffering ahead one chunk at most, so what was pulled is what was read)
			highWaterMark: 1024,
			read() {
				pushed++;
				this.push(Buffer.alloc(1024, "x"));
			},
		}) as unknown as IncomingMessage;
		endless.method = "POST";
		endless.url = "/api/study/log";
		endless.headers = { "content-type": "application/json", "transfer-encoding": "chunked" };
		const res = await handle(endless);
		expect(res.status).toBe(413);
		expect(res.headers.connection).toBe("close");
		expect(endless.destroyed).toBe(true);
		// the limit, the chunk past it, and the one buffered ahead
		expect(pushed * 1024).toBeLessThanOrEqual(STUDY_MAX_BYTES + 2 * 1024);
		expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
	});
});

describe("drain (shutdown)", () => {
	/** Holds every appendFile until the returned function is called. */
	function holdWrites(): () => void {
		let release!: () => void;
		writes.hold = new Promise((resolve) => {
			release = resolve;
		});
		return release;
	}

	it("waits until every entry it accepted is in the file", async () => {
		const release = holdWrites();
		const handler = studyLogHandler(dir);
		const { res, answer } = response();
		const handled = handler(studyRequest(JSON.stringify(entry()), "application/json"), res);
		// the body is read and the folder made: the line itself is waiting
		await vi.waitFor(() => expect(writes.entered).toBe(1));
		let drained = false;
		const draining = handler.drain().then(() => {
			drained = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(drained).toBe(false);
		expect(lines()).toEqual([]);
		release();
		await draining;
		expect(lines()).toHaveLength(1);
		await handled;
		expect(answer().status).toBe(204);
		// nothing in flight: it resolves at once
		await handler.drain();
	});

	it("resolves when a write in flight fails (the request fails with it)", async () => {
		// the log file's place is taken by a folder: the append fails
		mkdirSync(join(dir, "P03.jsonl"), { recursive: true });
		const release = holdWrites();
		const handler = studyLogHandler(dir);
		const { res } = response();
		const handled = handler(studyRequest(JSON.stringify(entry()), "application/json"), res);
		const failed = expect(handled).rejects.toThrow();
		await vi.waitFor(() => expect(writes.entered).toBe(1));
		const draining = handler.drain();
		release();
		await expect(draining).resolves.toBeUndefined();
		await failed;
	});
});
