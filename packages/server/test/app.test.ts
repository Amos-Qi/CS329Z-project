/**
 * The HTTP + WebSocket layer (app.ts) without a socket (the sandbox the tests run in may not allow one):
 * createApp over a fake RunBackend, called with fake requests and responses as node:http would.
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type {
	AgentKind,
	ClientMessage,
	RunControlState,
	RunSummary,
	ServerInfo,
	ServerMessage,
	StartRunRequest,
	TraceEvent,
} from "@vcm/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import {
	type AppOptions,
	createApp,
	type LiveRunHandle,
	type RunBackend,
	type RunShutdown,
	type StudyLogRoute,
} from "../src/app.ts";
import { config } from "../src/config.ts";
import { ApiError, toServerError } from "../src/errors.ts";
import { loopbackPolicy, PANEL_PORTS } from "../src/guard.ts";
import { MAX_JSON_BYTES, WS_MAX_BYTES } from "../src/http.ts";
import { RunManager } from "../src/manager.ts";
import type { SessionFactory } from "../src/session.ts";
import { studyLogHandler } from "../src/study-log.ts";

const TOKEN = "a-token-of-twenty-four-c";
const INFO: ServerInfo = { model: "test/model", hasApiKey: false, pauseAfterPlan: false, mode: "host" };
const SUMMARY: RunSummary = { runId: "r1", taskId: "toy", model: "m", startedAt: 1, live: true, status: "running" };
const EVENTS = [
	{
		type: "run_started",
		seq: 0,
		t: 1,
		run: { runId: "r1", taskId: "toy", model: "m", workspace: "/tmp/w" },
		prompt: "p",
	},
] as TraceEvent[];

/** A live run whose `handle` records messages, or throws `fail`. */
function liveRun(fail?: Error): LiveRunHandle & { handled: ClientMessage[]; listeners: number } {
	const run = {
		runId: "r1",
		handled: [] as ClientMessage[],
		listeners: 0,
		trace: {
			events: EVENTS,
			subscribe: () => {
				run.listeners++;
				return () => {
					run.listeners--;
				};
			},
		},
		controlState: (): RunControlState => ({ runId: "r1", live: true, pauseAtBoundary: false, busy: false }),
		onControl: () => () => {},
		handle: async (message: ClientMessage) => {
			if (fail) throw fail;
			run.handled.push(message);
		},
	};
	return run;
}

/** A backend with one recorded run (r1) and the given live runs; `startRun` records its requests. */
function fakeBackend(over: Partial<RunBackend> = {}, live: Record<string, LiveRunHandle> = {}) {
	const started: StartRunRequest[] = [];
	const backend: RunBackend = {
		listRuns: () => [SUMMARY],
		runSummary: (runId) => (runId === "r1" ? SUMMARY : undefined),
		shutdown: async () => [],
		trace: (runId) => (runId === "r1" ? EVENTS : undefined),
		live: (runId) => (Object.hasOwn(live, runId) ? live[runId] : undefined),
		listTasks: () => [{ id: "toy", title: "Toy", split: "dev", variants: [], scripted: true }],
		startRun: async (request) => {
			started.push(request);
			return { summary: () => SUMMARY };
		},
		...over,
	};
	return { backend, started };
}

const warnings: string[] = [];
const quiet: AppOptions["log"] = { log: () => {}, warn: (m: string) => warnings.push(m), error: () => {} };

function makeApp(over: Partial<AppOptions> = {}) {
	return createApp({
		backend: fakeBackend().backend,
		policy: loopbackPolicy({ ports: [8787, ...PANEL_PORTS] }),
		info: () => INFO,
		log: quiet,
		...over,
	});
}

/** What the handler answered. */
interface Reply {
	status: number;
	headers: Record<string, string>;
	text: string;
	json(): any;
	req: IncomingMessage;
}

/** A response as node:http gives one, enough for the handlers: it emits `finish` when it ends. */
function response() {
	let status = 0;
	let headers: Record<string, string> = {};
	let text = "";
	let sent = false;
	const res = Object.assign(new EventEmitter(), {
		get headersSent() {
			return sent;
		},
		writeHead(code: number, h: Record<string, string> = {}) {
			status = code;
			headers = h;
			sent = true;
			return res;
		},
		end(chunk?: string) {
			text = chunk ?? "";
			queueMicrotask(() => res.emit("finish"));
			return res;
		},
		destroy() {},
	});
	return { res: res as unknown as ServerResponse, answer: () => ({ status, headers, text }) };
}

interface Call {
	method?: string;
	url: string;
	headers?: IncomingHttpHeaders;
	body?: string;
	/** No content-length: a chunked body. */
	chunked?: boolean;
}

/** Calls the app's handler with a request whose body arrives in 64 KB chunks. */
async function call(app: ReturnType<typeof makeApp>, c: Call | IncomingMessage): Promise<Reply> {
	let req: IncomingMessage;
	if (c instanceof Readable) req = c;
	else {
		const bytes = c.body === undefined ? undefined : Buffer.from(c.body, "utf8");
		const chunks: Buffer[] = [];
		for (let i = 0; bytes && i < bytes.length; i += 65536) chunks.push(bytes.subarray(i, i + 65536));
		req = Readable.from(chunks) as unknown as IncomingMessage;
		req.method = c.method ?? "GET";
		req.url = c.url;
		req.headers = {
			host: "127.0.0.1:8787",
			...(bytes === undefined
				? {}
				: c.chunked
					? { "transfer-encoding": "chunked" }
					: { "content-length": String(bytes.length) }),
			...c.headers,
		};
	}
	const { res, answer } = response();
	await app.handle(req, res);
	await new Promise((r) => setTimeout(r, 0));
	const { text, ...rest } = answer();
	return { ...rest, text, json: () => JSON.parse(text), req };
}

const JSON_TYPE = { "content-type": "application/json" };
const post = (body: unknown, headers: IncomingHttpHeaders = JSON_TYPE): Call => ({
	method: "POST",
	url: "/api/runs",
	headers,
	body: typeof body === "string" ? body : JSON.stringify(body),
});

/** Every error answer: JSON, not sniffable, not cached, `{ error, code }`. */
function expectError(res: Reply, status: number, code: string): void {
	expect(res.status).toBe(status);
	expect(res.headers["content-type"]).toBe("application/json");
	expect(res.headers["x-content-type-options"]).toBe("nosniff");
	expect(res.headers["cache-control"]).toBe("no-store");
	expect(res.json()).toEqual({ error: expect.any(String), code });
	expect(Object.keys(res.headers).some((h) => h.startsWith("access-control-"))).toBe(false);
}

describe("HTTP: starting runs", () => {
	it("refuses a cross-site text/plain POST with 403 before reading it, and starts nothing", async () => {
		const { backend, started } = fakeBackend();
		const app = makeApp({ backend });
		const res = await call(
			app,
			post('{"taskId":"toy"}', { "content-type": "text/plain", origin: "https://evil.example" }),
		);
		expectError(res, 403, "bad_origin");
		expect(res.headers.connection).toBe("close");
		expect(started).toEqual([]);
	});

	it("refuses a same-site POST that is not JSON with 415 and closes the connection", async () => {
		const { backend, started } = fakeBackend();
		const app = makeApp({ backend });
		const plain = await call(app, post('{"taskId":"toy"}', { "content-type": "text/plain" }));
		expectError(plain, 415, "unsupported_media_type");
		expect(plain.headers.connection).toBe("close");
		const form = await call(app, post("taskId=toy", { "content-type": "application/x-www-form-urlencoded" }));
		expectError(form, 415, "unsupported_media_type");
		const none = await call(app, post('{"taskId":"toy"}', {}));
		expectError(none, 415, "unsupported_media_type");
		expect(started).toEqual([]);
	});

	it("starts a run from a JSON body with a charset, passing the checked request", async () => {
		const { backend, started } = fakeBackend();
		const app = makeApp({ backend });
		const res = await call(
			app,
			post(
				{ taskId: "toy", variant: "", agent: "scripted", pauseAfterPlan: true, extra: 1 },
				{ "content-type": "Application/JSON; charset=utf-8", origin: "http://localhost:5173" },
			),
		);
		expect(res.status).toBe(201);
		expect(res.json()).toEqual(SUMMARY);
		expect(started).toEqual([{ taskId: "toy", agent: "scripted", pauseAfterPlan: true }]);
		expect(started[0]).not.toHaveProperty("variant");
	});

	it.each([
		["a missing taskId", { agent: "scripted" }],
		["an unknown agent (never falls back to the model)", { taskId: "toy", agent: "Scripted" }],
		["pauseAfterPlan that is not a boolean", { taskId: "toy", pauseAfterPlan: "yes" }],
		["an array", [{ taskId: "toy" }]],
	])("refuses %s with 400 bad_request", async (_what, body) => {
		const { backend, started } = fakeBackend();
		const res = await call(makeApp({ backend }), post(body));
		expectError(res, 400, "bad_request");
		expect(started).toEqual([]);
	});

	it.each([
		["an empty body", ""],
		["truncated JSON", '{"taskId":'],
	])("refuses %s with 400 bad_json", async (_what, body) => {
		const { backend, started } = fakeBackend();
		const res = await call(makeApp({ backend }), post(body));
		expectError(res, 400, "bad_json");
		expect(res.headers.connection).toBeUndefined();
		expect(started).toEqual([]);
	});

	it("refuses a body over the limit by its length with 413, without reading it", async () => {
		const { backend, started } = fakeBackend();
		const app = makeApp({ backend });
		const req = Readable.from([]) as unknown as IncomingMessage;
		req.method = "POST";
		req.url = "/api/runs";
		req.headers = { host: "127.0.0.1:8787", ...JSON_TYPE, "content-length": String(MAX_JSON_BYTES + 1) };
		const res = await call(app, req);
		expectError(res, 413, "body_too_large");
		expect(res.headers.connection).toBe("close");
		expect(req.destroyed).toBe(true);
		expect(started).toEqual([]);
	});

	it("stops reading an endless body past the limit with 413, and destroys the request", async () => {
		const app = makeApp();
		let pushed = 0;
		const chunk = 64 * 1024;
		const endless = new Readable({
			highWaterMark: chunk,
			read() {
				pushed++;
				this.push(Buffer.alloc(chunk, " "));
			},
		}) as unknown as IncomingMessage;
		endless.method = "POST";
		endless.url = "/api/runs";
		endless.headers = { host: "127.0.0.1:8787", ...JSON_TYPE, "transfer-encoding": "chunked" };
		const res = await call(app, endless);
		expectError(res, 413, "body_too_large");
		expect(res.headers.connection).toBe("close");
		expect(endless.destroyed).toBe(true);
		expect(pushed * chunk).toBeLessThanOrEqual(MAX_JSON_BYTES + 2 * chunk);
	});

	it("ends the handler when the client goes away mid-body, and starts nothing", async () => {
		const { backend, started } = fakeBackend();
		const app = makeApp({ backend });
		const gone = new Readable({
			read() {
				this.push(Buffer.from('{"taskId":'));
				this.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
			},
		}) as unknown as IncomingMessage;
		gone.method = "POST";
		gone.url = "/api/runs";
		gone.headers = { host: "127.0.0.1:8787", ...JSON_TYPE, "transfer-encoding": "chunked" };
		// a body read that never settled would hang here
		await call(app, gone);
		expect(started).toEqual([]);
	});

	it("answers a backend ApiError with its status and code, and anything else with 500 internal", async () => {
		const unknown = fakeBackend({
			startRun: async () => {
				throw new ApiError(404, "unknown_task", "Unknown task nope");
			},
		});
		const res = await call(makeApp({ backend: unknown.backend }), post({ taskId: "nope" }));
		expectError(res, 404, "unknown_task");
		expect(res.json().error).toBe("Unknown task nope");

		const broken = fakeBackend({
			startRun: async () => {
				throw new Error("disk full");
			},
		});
		const crash = await call(makeApp({ backend: broken.backend }), post({ taskId: "toy" }));
		expectError(crash, 500, "internal");
		expect(crash.json().error).toBe("disk full");
	});

	it("answers 405 to POST /api/runs when the backend cannot start runs", async () => {
		const { backend } = fakeBackend({ startRun: undefined, listTasks: undefined });
		const app = makeApp({ backend });
		const res = await call(app, post({ taskId: "toy" }));
		expectError(res, 405, "method_not_allowed");
		expect(res.headers.allow).toBe("GET");
		expect((await call(app, { url: "/api/tasks" })).json()).toEqual([]);
	});
});

describe("HTTP: reading", () => {
	it("forwards app-only run listings and rejects unknown scopes", async () => {
		const { backend } = fakeBackend();
		const listRuns = vi.spyOn(backend, "listRuns");
		const app = makeApp({ backend });
		expect((await call(app, { url: "/api/runs?scope=app" })).status).toBe(200);
		expect(listRuns).toHaveBeenLastCalledWith("app");
		expectError(await call(app, { url: "/api/runs?scope=unknown" }), 400, "bad_request");
		expect(listRuns).toHaveBeenCalledTimes(1);
	});

	it("serves info, tasks and runs", async () => {
		const app = makeApp();
		const info = await call(app, { url: "/api/info" });
		expect(info.status).toBe(200);
		expect(info.json()).toEqual(INFO);
		expect(info.headers["x-content-type-options"]).toBe("nosniff");
		expect(info.headers["cache-control"]).toBe("no-store");
		expect((await call(app, { url: "/api/tasks" })).json()).toEqual([expect.objectContaining({ id: "toy" })]);
		expect((await call(app, { url: "/api/runs" })).json()).toEqual([SUMMARY]);
	});

	it("checks run ids in trace URLs", async () => {
		const app = makeApp();
		expectError(await call(app, { url: "/api/runs/..%2F..%2Fpackage/trace" }), 400, "bad_run_id");
		expectError(await call(app, { url: "/api/runs/..%2f..%2fpackage/trace" }), 400, "bad_run_id");
		expectError(await call(app, { url: "/api/runs/%E0%A4%A/trace" }), 400, "bad_run_id");
		// URL normalisation turns it into /api/trace
		expectError(await call(app, { url: "/api/runs/%2e%2e/trace" }), 404, "not_found");
		expectError(await call(app, { url: "/api/runs/missing-run/trace" }), 404, "unknown_run");
		const known = await call(app, { url: "/api/runs/r1/trace" });
		expect(known.status).toBe(200);
		expect(known.json()).toEqual(EVENTS);
	});

	it("serves one run's summary at /api/runs/:id, checking the id the same way", async () => {
		const app = makeApp();
		const known = await call(app, { url: "/api/runs/r1" });
		expect(known.status).toBe(200);
		expect(known.json()).toEqual(SUMMARY);
		expect(known.headers["cache-control"]).toBe("no-store");
		expectError(await call(app, { url: "/api/runs/missing-run" }), 404, "unknown_run");
		expectError(await call(app, { url: "/api/runs/..%2F..%2Fpackage" }), 400, "bad_run_id");
		expectError(await call(app, { url: "/api/runs/%E0%A4%A" }), 400, "bad_run_id");
		expectError(await call(app, { url: "/api/runs/a%20b" }), 400, "bad_run_id");
		// URL normalisation turns it into /api/
		expectError(await call(app, { url: "/api/runs/%2e%2e" }), 404, "not_found");
		expectError(await call(app, { url: "/api/runs/r1/other" }), 404, "not_found");
		const post = await call(app, { method: "POST", url: "/api/runs/r1", headers: JSON_TYPE, body: "{}" });
		expectError(post, 405, "method_not_allowed");
		expect(post.headers.allow).toBe("GET");
	});

	it("answers 404 for unknown paths and 405 with Allow for the wrong method", async () => {
		const app = makeApp();
		expectError(await call(app, { url: "/api/nope" }), 404, "not_found");
		const del = await call(app, { method: "DELETE", url: "/api/runs" });
		expectError(del, 405, "method_not_allowed");
		expect(del.headers.allow).toBe("GET, POST");
		expectError(await call(app, { method: "constructor", url: "/api/runs" }), 405, "method_not_allowed");
	});

	it("refuses another Host (DNS rebinding) and a foreign Origin before routing", async () => {
		const app = makeApp();
		expectError(await call(app, { url: "/api/runs", headers: { host: "evil.example:8787" } }), 403, "bad_host");
		expectError(await call(app, { url: "/api/nope", headers: { origin: "https://evil.example" } }), 403, "bad_origin");
		expect(warnings.some((w) => w.includes("refused Host evil.example:8787"))).toBe(true);
	});

	it("logs each refused Host or Origin once", async () => {
		warnings.length = 0;
		const app = makeApp();
		for (let i = 0; i < 3; i++) await call(app, { url: "/api/runs", headers: { origin: "http://localhost:3000" } });
		expect(warnings.filter((w) => w.includes("http://localhost:3000"))).toHaveLength(1);
		expect(warnings[0]).toContain("VCM_ALLOWED_ORIGINS");
	});

	it("needs the token when the policy has one", async () => {
		const app = makeApp({ policy: loopbackPolicy({ ports: [8787], token: TOKEN }) });
		expectError(await call(app, { url: "/api/info" }), 401, "unauthorized");
		const ok = await call(app, { url: "/api/info", headers: { authorization: `Bearer ${TOKEN}` } });
		expect(ok.status).toBe(200);
		expect(ok.json()).toMatchObject({ mode: "host" });
		expect((await call(app, { url: `/api/info?token=${TOKEN}` })).status).toBe(200);
	});
});

describe("HTTP: study log", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	const entry = {
		pid: "P03",
		trace: "T2",
		probe: 4,
		run: "r1",
		kind: "open",
		t: 10,
		at: "2026-12-05T14:02:03.456Z",
		detail: {},
	};

	it("refuses text/plain with 415 and writes nothing; takes a valid entry with 204", async () => {
		dir = mkdtempSync(join(tmpdir(), "vcm-app-study-"));
		const app = makeApp({ studyLog: studyLogHandler(dir) });
		const study = (headers: IncomingHttpHeaders): Call => ({
			method: "POST",
			url: "/api/study/log",
			headers: { origin: "http://localhost:4173", ...headers },
			body: JSON.stringify(entry),
		});
		expectError(await call(app, study({ "content-type": "text/plain" })), 415, "unsupported_media_type");
		expect(readdirSync(dir)).toEqual([]);
		const ok = await call(app, study(JSON_TYPE));
		expect(ok.status).toBe(204);
		expect(JSON.parse(readFileSync(join(dir, "P03.jsonl"), "utf8"))).toMatchObject(entry);
	});

	it("answers 404 when the app has no study log (guest mode)", async () => {
		const res = await call(makeApp(), { method: "POST", url: "/api/study/log", headers: JSON_TYPE, body: "{}" });
		expectError(res, 404, "not_found");
		expect(existsSync(join(tmpdir(), "P03.jsonl"))).toBe(false);
	});
});

describe("WebSocket handshake", () => {
	const upgrade = (url: string, headers: IncomingHttpHeaders = {}) => ({
		url,
		headers: { host: "127.0.0.1:8787", ...headers },
	});

	it("refuses a foreign origin, another path, and a missing token", () => {
		const app = makeApp();
		expect(app.upgradeVerdict(upgrade("/ws", { origin: "http://localhost:5173" }))).toEqual({ ok: true });
		expect(app.upgradeVerdict(upgrade("/ws", { origin: "https://evil.example" }))).toMatchObject({
			ok: false,
			status: 403,
			code: "bad_origin",
		});
		expect(app.upgradeVerdict(upgrade("/other"))).toMatchObject({ ok: false, status: 404, code: "not_found" });
		const tokened = makeApp({ policy: loopbackPolicy({ ports: [8787], token: TOKEN }) });
		expect(tokened.upgradeVerdict(upgrade("/ws"))).toMatchObject({ ok: false, status: 401, code: "unauthorized" });
		expect(tokened.upgradeVerdict(upgrade(`/ws?token=${TOKEN}`))).toEqual({ ok: true });
	});

	it("caps frames at WS_MAX_BYTES", () => {
		expect(makeApp().wss.options.maxPayload).toBe(WS_MAX_BYTES);
		expect(WS_MAX_BYTES).toBe(1024 * 1024);
	});
});

describe("WebSocket messages", () => {
	function session(backend = fakeBackend().backend) {
		const sent: ServerMessage[] = [];
		const app = makeApp({ backend });
		return { sent, client: app.connect((m) => sent.push(m)) };
	}

	it.each([
		"null",
		"[]",
		'"x"',
		"42",
		'{"type":"subscribe"}',
		'{"type":"subscribe","runId":"../x"}',
		'{"type":"bogus","runId":"r1"}',
		'{"type":"note","runId":"r1"}',
		'{"type":"set_pause_at_boundary","runId":"r1","value":"yes"}',
		"{not json",
		"",
	])("answers %j with one bad_message error and does not throw", async (raw) => {
		const { sent, client } = session(fakeBackend({}, { r1: liveRun() }).backend);
		await expect(client.message(raw)).resolves.toBeUndefined();
		expect(sent).toEqual([{ type: "error", code: "bad_message", message: expect.any(String), ...extraRequest(raw) }]);
	});

	/** A malformed message of a known type says which request it answers. */
	function extraRequest(raw: string): { request?: string } {
		try {
			const type = JSON.parse(raw)?.type;
			return ["subscribe", "note", "set_pause_at_boundary"].includes(type) ? { request: type } : {};
		} catch {
			return {};
		}
	}

	it("subscribes to a recorded run, and to an unknown valid id with no events", async () => {
		const { sent, client } = session();
		await client.message(JSON.stringify({ type: "subscribe", runId: "r1" }));
		expect(sent).toEqual([
			{ type: "events", runId: "r1", events: EVENTS },
			{ type: "control", state: { runId: "r1", live: false, pauseAtBoundary: false, busy: false } },
		]);
		sent.length = 0;
		await client.message(JSON.stringify({ type: "subscribe", runId: "brand-new" }));
		expect(sent).toEqual([
			{ type: "events", runId: "brand-new", events: [] },
			{ type: "control", state: { runId: "brand-new", live: false, pauseAtBoundary: false, busy: false } },
		]);
	});

	it("subscribes to a live run, and drops the subscription on close", async () => {
		const run = liveRun();
		const { sent, client } = session(fakeBackend({ trace: () => run.trace.events }, { r1: run }).backend);
		await client.message(JSON.stringify({ type: "subscribe", runId: "r1" }));
		expect(sent.map((m) => m.type)).toEqual(["events", "control"]);
		expect(sent[1]).toMatchObject({ state: { live: true } });
		expect(run.listeners).toBe(1);
		client.close();
		expect(run.listeners).toBe(0);
		await client.message(JSON.stringify({ type: "subscribe", runId: "r1" }));
		expect(run.listeners).toBe(0);
	});

	it("passes a checked message to the live run, without unknown fields", async () => {
		const run = liveRun();
		const { sent, client } = session(fakeBackend({}, { r1: run }).backend);
		await client.message(
			JSON.stringify({
				type: "edit",
				runId: "r1",
				edits: [{ moduleId: "M1", changes: { instructions: "x", colour: "red" }, extra: true }],
				junk: 1,
			}),
		);
		expect(sent).toEqual([]);
		expect(run.handled).toEqual([
			{ type: "edit", runId: "r1", edits: [{ moduleId: "M1", changes: { instructions: "x" } }] },
		]);
	});

	it("answers a message to a run that is not live with not_live", async () => {
		const { sent, client } = session();
		await client.message(JSON.stringify({ type: "note", runId: "r1", text: "hi" }));
		expect(sent).toEqual([{ type: "error", code: "not_live", message: "Run r1 is not live", request: "note" }]);
	});

	it("answers a run's error with run_error, or its ApiError code, naming the request", async () => {
		const plain = session(fakeBackend({}, { r1: liveRun(new Error("The note is empty")) }).backend);
		await plain.client.message(JSON.stringify({ type: "note", runId: "r1", text: " " }));
		expect(plain.sent).toEqual([{ type: "error", code: "run_error", message: "The note is empty", request: "note" }]);

		const busy = session(fakeBackend({}, { r1: liveRun(new ApiError(409, "busy", "Wait")) }).backend);
		await busy.client.message(JSON.stringify({ type: "stop", runId: "r1" }));
		expect(busy.sent).toEqual([{ type: "error", code: "busy", message: "Wait", request: "stop" }]);
	});

	it("keeps going when sending fails", async () => {
		const app = makeApp();
		const client = app.connect(() => {
			throw new Error("socket gone");
		});
		await expect(client.message("null")).resolves.toBeUndefined();
	});
});

describe("RunManager as the backend", () => {
	let runsDir: string | undefined;
	afterEach(() => {
		if (runsDir) rmSync(runsDir, { recursive: true, force: true });
		runsDir = undefined;
	});

	/** A manager over the repo's tasks and a fresh runs folder (one per test). */
	function manager(agents: Partial<Record<AgentKind, SessionFactory>> = {}): { m: RunManager; dir: string } {
		runsDir ??= mkdtempSync(join(tmpdir(), "vcm-app-runs-"));
		return {
			m: new RunManager({ ...config, runsDir, tasksDir: join(config.repoRoot, "tasks") }, agents),
			dir: runsDir,
		};
	}

	function record(dir: string, runId: string): void {
		mkdirSync(join(dir, runId));
		writeFileSync(join(dir, runId, "trace.jsonl"), `${EVENTS.map((e) => JSON.stringify(e)).join("\n")}\n`);
	}

	it("reads a recorded trace; no run, or a folder without a trace, is undefined; a bad id throws 400", () => {
		const { m, dir } = manager();
		record(dir, "r1");
		mkdirSync(join(dir, "harbor"));
		expect(m.trace("r1")).toEqual(EVENTS);
		expect(m.trace("missing")).toBeUndefined();
		expect(m.trace("harbor")).toBeUndefined();
		let thrown: unknown;
		try {
			m.trace("../x");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ status: 400, code: "bad_run_id" });
	});

	it("lists only runs it can open: a folder whose name is no run id (a Finder copy) is left out, with one warning", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { m, dir } = manager();
			record(dir, "r1");
			record(dir, "r1 copy");
			mkdirSync(join(dir, "not a run")); // no trace: no warning either
			expect(m.listRuns().map((r) => r.runId)).toEqual(["r1"]);
			expect(m.listRuns().map((r) => r.runId)).toEqual(["r1"]);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toContain("runs/r1 copy is not listed");
			const app = makeApp({ backend: m });
			for (const { runId } of m.listRuns()) {
				const sent: ServerMessage[] = [];
				await app.connect((message) => sent.push(message)).message(JSON.stringify({ type: "subscribe", runId }));
				expect(sent[0]).toEqual({ type: "events", runId, events: EVENTS });
			}
		} finally {
			warn.mockRestore();
		}
	});

	it("answers 404 unknown_run over HTTP for a folder without a trace, and [] over the WebSocket", async () => {
		const { m, dir } = manager();
		mkdirSync(join(dir, "harbor"));
		const app = makeApp({ backend: m });
		expectError(await call(app, { url: "/api/runs/harbor/trace" }), 404, "unknown_run");
		expectError(await call(app, { url: "/api/runs/harbor" }), 404, "unknown_run");
		const sent: ServerMessage[] = [];
		await app.connect((message) => sent.push(message)).message(JSON.stringify({ type: "subscribe", runId: "harbor" }));
		expect(sent[0]).toEqual({ type: "events", runId: "harbor", events: [] });
	});

	it("lists a Harbor trial and serves its summary, trace and subscription by its harbor.<job>.<trial> id", async () => {
		const { m, dir } = manager();
		const trialDir = join(dir, "harbor", "job1", "trial1");
		mkdirSync(join(trialDir, "agent", "vcm"), { recursive: true });
		const harborEvents = [
			{ ...EVENTS[0], run: { runId: "harbor-task", taskId: "harbor-task", model: "m", workspace: "/testbed" } },
		] as TraceEvent[];
		writeFileSync(join(trialDir, "agent", "vcm", "trace.jsonl"), `${JSON.stringify(harborEvents[0])}\n`);
		writeFileSync(
			join(trialDir, "result.json"),
			JSON.stringify({ task_name: "django__django-11099", verifier_result: { rewards: { reward: 1 } } }),
		);
		const app = makeApp({ backend: m });
		const benchmark = {
			dataset: "swebench",
			job: "job1",
			trial: "trial1",
			instance: "django__django-11099",
			reward: 1,
		};
		const runs = await call(app, { url: "/api/runs" });
		expect(runs.json()).toEqual([
			expect.objectContaining({ runId: "harbor.job1.trial1", title: "django__django-11099", benchmark }),
		]);
		const one = await call(app, { url: "/api/runs/harbor.job1.trial1" });
		expect(one.status).toBe(200);
		expect(one.json()).toMatchObject({ runId: "harbor.job1.trial1", status: "incomplete", benchmark });
		expect((await call(app, { url: "/api/runs/harbor.job1.trial1/trace" })).json()).toEqual(harborEvents);
		expectError(await call(app, { url: "/api/runs/harbor.job1.trial1%2F..%2F../trace" }), 400, "bad_run_id");
		expectError(await call(app, { url: "/api/runs/harbor.job1../trace" }), 404, "unknown_run");
		const sent: ServerMessage[] = [];
		await app
			.connect((message) => sent.push(message))
			.message(JSON.stringify({ type: "subscribe", runId: "harbor.job1.trial1" }));
		expect(sent[0]).toEqual({ type: "events", runId: "harbor.job1.trial1", events: harborEvents });
	});

	it("refuses an agent that is not configured, an unknown task and an unknown variant, and creates nothing", async () => {
		const none = manager().m;
		const task = "toy-shop-discounts";
		// "constructor": an inherited key must not be taken for a configured agent
		const agents: (AgentKind | undefined)[] = ["scripted", "model", undefined, "constructor" as AgentKind];
		for (const agent of agents)
			expect(await none.startRun({ taskId: task, agent }).catch((e: unknown) => e)).toMatchObject({
				status: 400,
				code: "agent_unavailable",
			});
		const neverCalled: SessionFactory = async () => {
			throw new Error("this test starts no session");
		};
		const { m, dir } = manager({ scripted: neverCalled });
		expect(await m.startRun({ taskId: "nope", agent: "scripted" }).catch((e: unknown) => e)).toMatchObject({
			status: 404,
			code: "unknown_task",
		});
		expect(
			await m.startRun({ taskId: task, variant: "nope", agent: "scripted" }).catch((e: unknown) => e),
		).toMatchObject({ status: 404, code: "unknown_variant" });
		expect(readdirSync(dir)).toEqual([]);
	});
});

/** A promise with its resolve. */
function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

/** A WebSocket client as App.close sees one; `answers`: it completes the close handshake. */
function fakeSocket(answers: boolean) {
	const ws = Object.assign(new EventEmitter(), {
		CLOSED: 3,
		readyState: 1,
		closedWith: undefined as [number, string] | undefined,
		terminated: false,
		close(code: number, reason: string) {
			ws.closedWith = [code, reason];
			if (!answers) return;
			ws.readyState = 3;
			queueMicrotask(() => ws.emit("close"));
		},
		terminate() {
			ws.terminated = true;
			ws.readyState = 3;
			ws.emit("close");
		},
	});
	return ws;
}

describe("close (shutdown)", () => {
	const upgrade = (url: string, headers: IncomingHttpHeaders = {}) => ({
		url,
		headers: { host: "127.0.0.1:8787", ...headers },
	});

	it("ends the runs with the reason and the budget less 1 s (at least 500 ms), and reports them", async () => {
		const calls: [string, number][] = [];
		const runs: RunShutdown[] = [{ runId: "r1", outcome: "ended" }];
		const shutdown = async (reason: string, budgetMs: number) => {
			calls.push([reason, budgetMs]);
			return runs;
		};
		const report = await makeApp({ backend: fakeBackend({ shutdown }).backend }).close(
			"The server shut down (SIGINT)",
			2000,
		);
		expect(calls).toEqual([["The server shut down (SIGINT)", 1000]]);
		expect(report).toEqual({ runs, ms: expect.any(Number), forced: false });
		expect(report.ms).toBeLessThan(1000);
		await makeApp({ backend: fakeBackend({ shutdown }).backend }).close("x", 800);
		expect(calls[1]).toEqual(["x", 500]);
	});

	it("answers 503 shutting_down to requests and handshakes while the runs end, after the access check", async () => {
		const pending = deferred<RunShutdown[]>();
		const { backend, started } = fakeBackend({ shutdown: () => pending.promise });
		const app = makeApp({ backend });
		const closing = app.close("x", 2000);
		const list = await call(app, { url: "/api/runs" });
		expectError(list, 503, "shutting_down");
		expect(list.headers.connection).toBe("close");
		const start = await call(app, post({ taskId: "toy" }, { ...JSON_TYPE, origin: "http://localhost:5173" }));
		expectError(start, 503, "shutting_down");
		expect(started).toEqual([]);
		expectError(await call(app, { url: "/api/nope" }), 503, "shutting_down");
		// a foreign page still learns nothing but 403
		expectError(await call(app, { url: "/api/runs", headers: { origin: "https://evil.example" } }), 403, "bad_origin");
		expect(app.upgradeVerdict(upgrade("/ws", { origin: "http://localhost:5173" }))).toEqual({
			ok: false,
			status: 503,
			code: "shutting_down",
			error: expect.any(String),
		});
		expect(app.upgradeVerdict(upgrade("/ws", { origin: "https://evil.example" }))).toMatchObject({ status: 403 });
		expect(app.upgradeVerdict(upgrade("/other"))).toMatchObject({ status: 404 });
		pending.resolve([]);
		await closing;
		expectError(await call(app, { url: "/api/info" }), 503, "shutting_down");
	});

	it("refuses every message but subscribe on a WebSocket that is already open, before the runs are told", async () => {
		const pending = deferred<RunShutdown[]>();
		const run = liveRun();
		const app = makeApp({ backend: fakeBackend({ shutdown: () => pending.promise }, { r1: run }).backend });
		const sent: ServerMessage[] = [];
		const client = app.connect((m) => sent.push(m));
		const closing = app.close("x", 2000);
		await client.message(JSON.stringify({ type: "resume", runId: "r1", boundaryId: "b1" }));
		expect(run.handled).toEqual([]);
		expect(sent).toEqual([{ type: "error", code: "shutting_down", message: expect.any(String), request: "resume" }]);
		sent.length = 0;
		// the panel still gets the run's last events
		await client.message(JSON.stringify({ type: "subscribe", runId: "r1" }));
		expect(sent.map((m) => m.type)).toEqual(["events", "control"]);
		pending.resolve([]);
		await closing;
	});

	it("waits for the study log to drain", async () => {
		const drained = deferred();
		let draining = false;
		const studyLog: StudyLogRoute = Object.assign(async () => {}, {
			drain: () => {
				draining = true;
				return drained.promise;
			},
		});
		let done = false;
		const closing = makeApp({ studyLog })
			.close("x", 2000)
			.then(() => {
				done = true;
			});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(draining).toBe(true);
		expect(done).toBe(false);
		drained.resolve();
		await closing;
		expect(done).toBe(true);
	});

	it("returns the same promise to a second call, and shuts the backend down once", async () => {
		const shutdown = vi.fn(async () => []);
		const app = makeApp({ backend: fakeBackend({ shutdown }).backend });
		const first = app.close("a", 1000);
		expect(app.close("b", 3000)).toBe(first);
		await first;
		expect(shutdown).toHaveBeenCalledTimes(1);
	});

	it("closes the WebSockets with 1001 only after the runs ended, and cuts off a client that does not answer", async () => {
		const pending = deferred<RunShutdown[]>();
		const app = makeApp({ backend: fakeBackend({ shutdown: () => pending.promise }).backend });
		const polite = fakeSocket(true);
		const deaf = fakeSocket(false);
		for (const ws of [polite, deaf]) app.wss.clients.add(ws as unknown as WebSocket);
		const closing = app.close("x", 2000);
		await new Promise((resolve) => setTimeout(resolve, 10));
		// the panels still get the runs' last events
		expect(polite.closedWith).toBeUndefined();
		pending.resolve([]);
		const report = await closing;
		expect(polite.closedWith).toEqual([1001, "server shutting down"]);
		expect(polite.terminated).toBe(false);
		expect(deaf.closedWith).toEqual([1001, "server shutting down"]);
		expect(deaf.terminated).toBe(true);
		expect(report.forced).toBe(false);
	});

	it("still closes when ending the runs fails, and never rejects", async () => {
		const errors: unknown[] = [];
		const app = makeApp({
			backend: fakeBackend({
				shutdown: async () => {
					throw new Error("disk full");
				},
			}).backend,
			log: { ...quiet, error: (...args: unknown[]) => errors.push(args) } as AppOptions["log"],
		});
		await expect(app.close("x", 1000)).resolves.toMatchObject({ runs: [], forced: false });
		expect(JSON.stringify(errors)).toContain("ending the runs failed");
	});

	it("over RunManager: no run starts once it closed", async () => {
		const runsDir = mkdtempSync(join(tmpdir(), "vcm-app-close-"));
		try {
			const neverCalled: SessionFactory = async () => {
				throw new Error("this test starts no session");
			};
			const m = new RunManager(
				{ ...config, runsDir, tasksDir: join(config.repoRoot, "tasks") },
				{ scripted: neverCalled },
			);
			const app = makeApp({ backend: m });
			expect(await app.close("x", 1000)).toMatchObject({ runs: [], forced: false });
			expect(
				await m.startRun({ taskId: "toy-shop-discounts", agent: "scripted" }).catch((e: unknown) => e),
			).toMatchObject({ status: 503, code: "shutting_down" });
			expect(readdirSync(runsDir)).toEqual([]);
		} finally {
			rmSync(runsDir, { recursive: true, force: true });
		}
	});
});

describe("toServerError", () => {
	it("keeps an ApiError's code and names the request", () => {
		expect(toServerError(new ApiError(409, "stale", "x"), "edit_goal")).toEqual({
			type: "error",
			message: "x",
			code: "stale",
			request: "edit_goal",
		});
		expect(toServerError("boom")).toEqual({ type: "error", message: "boom", code: "run_error" });
	});
});
