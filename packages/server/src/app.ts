/**
 * The HTTP + WebSocket layer, without a socket of its own until `listen`: access checks (guard.ts),
 * the route table, JSON bodies (http.ts), and the /ws protocol (ClientMessage in, ServerMessage out).
 * It talks to runs only through a RunBackend: RunManager in host mode, and a guest-mode panel server
 * (phase 3) can bring its own. Nothing here reads config.
 *
 * Every request is checked before routing (Host, Origin, token), so a foreign page probing unknown
 * paths gets 403, not 404. The server never sends CORS headers. Every WebSocket frame is checked
 * (checkClientMessage) and handled inside one try/catch, so a malformed frame gets an error back and
 * never takes the process down.
 *
 * `close` is the shutdown (shutdown.ts calls it on a signal): new requests and handshakes get 503, the
 * backend ends its runs, the study log is drained, and the WebSockets close only after the runs ended,
 * so subscribers get the final run_ended.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	type ApiErrorCode,
	type ClientMessage,
	checkClientMessage,
	checkStartRunRequest,
	clientMessageType,
	isRunId,
	type RunControlState,
	type RunSummary,
	type ServerInfo,
	type ServerMessage,
	type StartRunRequest,
	type TaskSummary,
	type TraceEvent,
} from "@vcm/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import { ApiError, toServerError } from "./errors.ts";
import { type AccessPolicy, checkAccess, type Verdict } from "./guard.ts";
import { hasBody, readJson, rejectUpgrade, sendError, sendJson, WS_MAX_BYTES } from "./http.ts";
import { settlesWithin } from "./shutdown.ts";

/** What the HTTP/WS layer needs from a live run. Run implements it. */
export interface LiveRunHandle {
	readonly runId: string;
	readonly trace: { readonly events: TraceEvent[]; subscribe(listener: (event: TraceEvent) => void): () => void };
	controlState(): RunControlState;
	onControl(listener: (state: RunControlState) => void): () => void;
	handle(message: ClientMessage): Promise<void>;
}

/** How a shutdown left one run: ended by it, already over, or ended by the timed-out fallback (no git). */
export type ShutdownOutcome = "ended" | "already_ended" | "timed_out";

export interface RunShutdown {
	runId: string;
	outcome: ShutdownOutcome;
}

/** What App.close did. `forced`: connections still open at the end of the budget were cut. */
export interface ShutdownReport {
	runs: RunShutdown[];
	ms: number;
	forced: boolean;
}

/** What the HTTP/WS layer needs from runs. RunManager implements it; phase 3's guest server supplies its own. */
export interface RunBackend {
	/** App-only listings must skip Harbor discovery, rather than filtering after scanning it. */
	listRuns(scope?: "all" | "app"): RunSummary[];
	/** One run's summary, as listRuns gives it (with `benchmark` for a benchmark trial); undefined: no such run. */
	runSummary(runId: string): RunSummary | undefined;
	/** undefined: no such run, live or recorded. */
	trace(runId: string): TraceEvent[] | undefined;
	live(runId: string): LiveRunHandle | undefined;
	/** Host mode only: absent → GET /api/tasks answers [] and POST /api/runs answers 405. */
	listTasks?(): TaskSummary[];
	startRun?(request: StartRunRequest): Promise<{ summary(): RunSummary }>;
	/**
	 * Ends every live run within about `budgetMs`, each with run_ended{aborted, reason "shutdown", detail
	 * `reason`} (the host's words, e.g. "The server shut down (SIGINT)"), and refuses new runs from then on.
	 * Called once, by App.close.
	 */
	shutdown(reason: string, budgetMs: number): Promise<RunShutdown[]>;
}

/** The study log's handler (study-log.ts): it reads the body and answers itself; `drain` waits for its writes. */
export type StudyLogRoute = ((req: IncomingMessage, res: ServerResponse) => Promise<void>) & {
	drain?(): Promise<void>;
};

export interface AppOptions {
	backend: RunBackend;
	policy: AccessPolicy;
	info: () => ServerInfo;
	/** Host mode only: absent → POST /api/study/log answers 404. */
	studyLog?: StudyLogRoute;
	log?: Pick<Console, "log" | "warn" | "error">;
}

/** Why a WebSocket handshake is refused: access (401/403), no WebSocket at that path (404), or shutting down (503). */
export type UpgradeVerdict = Verdict | { ok: false; status: 404 | 503; code: ApiErrorCode; error: string };

/** One WebSocket client's logic, without the socket. */
export interface ClientSession {
	/** Handles one raw frame; never rejects (errors go back through `send`). */
	message(raw: string): Promise<void>;
	/** The socket closed: drops the subscriptions. */
	close(): void;
}

export interface App {
	readonly server: Server;
	readonly wss: WebSocketServer;
	/** The HTTP handler (tests call it with fake req/res, as study-log.test.ts does). Never rejects. */
	handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
	/** The upgrade decision (tests call it with a fake req). */
	upgradeVerdict(req: Pick<IncomingMessage, "headers" | "url">): UpgradeVerdict;
	/** One socket's logic without a socket: feed raw text, ServerMessages come out through `send`. */
	connect(send: (message: ServerMessage) => void): ClientSession;
	/** Listens on host:port; rejects on a listen error (EADDRINUSE, …). */
	listen(host: string, port: number): Promise<AddressInfo>;
	/**
	 * The shutdown, within about `budgetMs`: refuse new requests and handshakes (503 shutting_down), end the
	 * runs (the backend gets the budget less 1 s, at least 500 ms), drain the study log, close the WebSockets
	 * (1001) once the runs ended, then wait for the server to close, cutting any connection still open when the
	 * budget runs out. Idempotent: later calls return the first call's promise. Never rejects.
	 */
	close(reason: string, budgetMs: number): Promise<ShutdownReport>;
}

type Method = "GET" | "POST";
type Handler = (req: IncomingMessage, res: ServerResponse, params: string[]) => void | Promise<void>;
interface Route {
	path: string | RegExp;
	methods: Partial<Record<Method, Handler>>;
}

/** At most this many distinct refusals are logged (a client cycling Host values cannot grow the set forever). */
const MAX_LOGGED_REFUSALS = 100;

/** How long WebSocket clients get to answer the close frame before they are cut off. */
const WS_CLOSE_GRACE_MS = 250;
/** What the backend's share of the close budget leaves for the study log, the sockets and the server. */
const CLOSE_RESERVE_MS = 1000;
/** The least time the backend gets to end its runs. */
const MIN_RUN_BUDGET_MS = 500;

const SHUTTING_DOWN = "The server is shutting down";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The run id in a URL path segment, decoded and checked (400 bad_run_id) before it reaches the backend. */
function runIdParam(raw: string): string {
	let runId: string;
	try {
		runId = decodeURIComponent(raw);
	} catch {
		throw new ApiError(400, "bad_run_id", "The run id is not valid (a malformed %-escape)");
	}
	if (!isRunId(runId))
		throw new ApiError(400, "bad_run_id", "The run id is not valid (letters, digits, '.', '_', '-')");
	return runId;
}

export function createApp(options: AppOptions): App {
	const { backend, policy, info, studyLog } = options;
	const log = options.log ?? console;

	/** close() was called: new requests and handshakes get 503. */
	let closing = false;
	let closed: Promise<ShutdownReport> | undefined;

	const startRun = backend.startRun?.bind(backend);
	const routes: Route[] = [
		{ path: "/api/info", methods: { GET: (_req, res) => sendJson(res, 200, info()) } },
		{ path: "/api/tasks", methods: { GET: (_req, res) => sendJson(res, 200, backend.listTasks?.() ?? []) } },
		{
			path: "/api/runs",
			methods: {
				GET: (req, res) => {
					const scope = new URL(req.url ?? "/api/runs", "http://localhost").searchParams.get("scope");
					if (scope !== null && scope !== "all" && scope !== "app")
						throw new ApiError(400, "bad_request", "Run scope must be 'all' or 'app'");
					sendJson(res, 200, scope ? backend.listRuns(scope) : backend.listRuns());
				},
				...(startRun
					? {
							POST: async (req, res) => {
								const checked = checkStartRunRequest(await readJson(req));
								if ("error" in checked) throw new ApiError(400, "bad_request", checked.error);
								const run = await startRun(checked.request);
								sendJson(res, 201, run.summary());
							},
						}
					: {}),
			},
		},
		{
			path: /^\/api\/runs\/([^/]+)$/,
			methods: {
				GET: (_req, res, [raw = ""]) => {
					const runId = runIdParam(raw);
					const summary = backend.runSummary(runId);
					if (!summary) throw new ApiError(404, "unknown_run", `No run ${runId}`);
					sendJson(res, 200, summary);
				},
			},
		},
		{
			path: /^\/api\/runs\/([^/]+)\/trace$/,
			methods: {
				GET: (_req, res, [raw = ""]) => {
					const runId = runIdParam(raw);
					const events = backend.trace(runId);
					if (!events) throw new ApiError(404, "unknown_run", `No run ${runId}`);
					sendJson(res, 200, events);
				},
			},
		},
		...(studyLog ? [{ path: "/api/study/log", methods: { POST: studyLog } }] : []),
	];

	function findRoute(path: string): { route: Route; params: string[] } | undefined {
		for (const route of routes) {
			if (typeof route.path === "string") {
				if (route.path === path) return { route, params: [] };
				continue;
			}
			const match = route.path.exec(path);
			if (match) return { route, params: match.slice(1) };
		}
		return undefined;
	}

	const refusals = new Set<string>();
	/** Logs the first refusal per (code, Host or Origin), so the developer sees why the panel got 403. */
	function noteRefusal(req: Pick<IncomingMessage, "headers">, code: ApiErrorCode): void {
		const [what, hint] =
			code === "bad_host"
				? [`Host ${req.headers.host ?? "(none)"}`, "not in the allowlist; add it to VCM_ALLOWED_HOSTS"]
				: code === "bad_origin"
					? [`Origin ${req.headers.origin}`, "not in the allowlist; add it to VCM_ALLOWED_ORIGINS"]
					: ["a request without the right token", "open the panel with ?token=<token>"];
		const key = `${code} ${what}`;
		if (refusals.has(key) || refusals.size >= MAX_LOGGED_REFUSALS) return;
		refusals.add(key);
		log.warn(`[vcm] refused ${what} (${hint})`);
	}

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const method = req.method ?? "GET";
		let path = req.url ?? "/";
		let headers: Record<string, string> = {};
		try {
			const verdict = checkAccess(req, policy);
			if (!verdict.ok) {
				noteRefusal(req, verdict.code);
				throw new ApiError(verdict.status, verdict.code, verdict.error);
			}
			// any body is left unread: the answer closes the connection
			if (closing) throw new ApiError(503, "shutting_down", SHUTTING_DOWN, true);
			try {
				path = new URL(req.url ?? "/", "http://x").pathname;
			} catch {
				throw new ApiError(400, "bad_request", "The request URL is not valid");
			}
			const found = findRoute(path);
			if (!found) throw new ApiError(404, "not_found", "Not found");
			const { methods } = found.route;
			const handler = Object.hasOwn(methods, method) ? methods[method as Method] : undefined;
			if (!handler) {
				const allow = Object.keys(methods).join(", ");
				headers = { allow };
				throw new ApiError(405, "method_not_allowed", `${path} takes ${allow}`);
			}
			await handler(req, res, found.params);
		} catch (error) {
			if (res.headersSent) {
				log.error("[vcm]", method, path, error);
				res.destroy();
				return;
			}
			let apiError: ApiError;
			if (error instanceof ApiError) apiError = error;
			else {
				log.error("[vcm]", method, path, error);
				// loopback only: the message helps debugging
				apiError = new ApiError(500, "internal", errorText(error));
			}
			// a body nobody read (refused before reading it) is cut off, not drained
			if (!apiError.closeConnection && hasBody(req) && !req.readableEnded)
				apiError = new ApiError(apiError.status, apiError.code, apiError.message, true);
			sendError(req, res, apiError, headers);
		}
	}

	function upgradeVerdict(req: Pick<IncomingMessage, "headers" | "url">): UpgradeVerdict {
		let path: string | undefined;
		try {
			path = new URL(req.url ?? "/", "http://x").pathname;
		} catch {
			path = undefined;
		}
		if (path !== "/ws") return { ok: false, status: 404, code: "not_found", error: "The WebSocket endpoint is /ws" };
		const verdict = checkAccess(req, policy);
		if (verdict.ok && closing) return { ok: false, status: 503, code: "shutting_down", error: SHUTTING_DOWN };
		return verdict;
	}

	function connect(send: (message: ServerMessage) => void): ClientSession {
		let unsubscribe: (() => void)[] = [];
		let closed = false;
		const out = (message: ServerMessage) => {
			try {
				send(message);
			} catch (error) {
				log.warn(`[vcm] websocket send: ${errorText(error)}`);
			}
		};
		const drop = () => {
			for (const off of unsubscribe) off();
			unsubscribe = [];
		};
		return {
			async message(raw) {
				let request: ClientMessage["type"] | undefined;
				try {
					let value: unknown;
					try {
						value = JSON.parse(raw);
					} catch {
						out({ type: "error", code: "bad_message", message: "Malformed message" });
						return;
					}
					request = clientMessageType(value);
					const checked = checkClientMessage(value);
					if ("error" in checked) {
						out({
							type: "error",
							code: "bad_message",
							message: `Malformed message: ${checked.error}`,
							...(request ? { request } : {}),
						});
						return;
					}
					const message = checked.message;
					const run = backend.live(message.runId);
					if (message.type === "subscribe") {
						if (closed) return;
						drop();
						out({ type: "events", runId: message.runId, events: backend.trace(message.runId) ?? [] });
						if (run) {
							unsubscribe.push(
								run.trace.subscribe((event) => out({ type: "events", runId: run.runId, events: [event] })),
							);
							unsubscribe.push(run.onControl((state) => out({ type: "control", state })));
							out({ type: "control", state: run.controlState() });
						} else {
							out({
								type: "control",
								state: { runId: message.runId, live: false, pauseAtBoundary: false, busy: false },
							});
						}
						return;
					}
					// a socket opened before the shutdown: it may still watch, but starts nothing (a resume, a redo)
					if (closing) throw new ApiError(503, "shutting_down", SHUTTING_DOWN);
					if (!run) {
						out({
							type: "error",
							code: "not_live",
							message: `Run ${message.runId} is not live`,
							request: message.type,
						});
						return;
					}
					await run.handle(message);
				} catch (error) {
					out(toServerError(error, request));
				}
			},
			close() {
				closed = true;
				drop();
			},
		};
	}

	const server = createServer((req, res) => {
		void handle(req, res);
	});
	// errors after listen (listen's own errors reject listen())
	server.on("error", (error) => {
		if (server.listening) log.error("[vcm] server:", error);
	});

	const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_BYTES });
	const onConnection = (ws: WebSocket) => {
		// without it, an invalid frame (bad UTF-8, too big) would throw and end the process
		ws.on("error", (error) => log.warn(`[vcm] websocket: ${error.message}`));
		const session = connect((message) => {
			if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
		});
		ws.on("message", (data, isBinary) => {
			void session.message(isBinary ? "" : String(data));
		});
		ws.on("close", () => session.close());
	};
	server.on("upgrade", (req: IncomingMessage, socket, head) => {
		// a reset during the handshake must not crash the process
		socket.on("error", () => {});
		const verdict = upgradeVerdict(req);
		if (!verdict.ok) {
			if (verdict.status === 401 || verdict.status === 403) noteRefusal(req, verdict.code);
			rejectUpgrade(socket, verdict.status, { error: verdict.error, code: verdict.code });
			return;
		}
		wss.handleUpgrade(req, socket, head, onConnection);
	});

	/** Closes every WebSocket with 1001, waits a moment for the close handshakes, then cuts the rest off. */
	async function closeSockets(timeLeft: () => number): Promise<void> {
		const clients = [...wss.clients];
		const gone = Promise.all(
			clients.map(
				(ws) =>
					new Promise<void>((resolve) => {
						if (ws.readyState === ws.CLOSED) resolve();
						else ws.once("close", () => resolve());
					}),
			),
		);
		for (const ws of clients) ws.close(1001, "server shutting down");
		if (!(await settlesWithin(gone, Math.min(WS_CLOSE_GRACE_MS, timeLeft()))))
			for (const ws of clients) if (ws.readyState !== ws.CLOSED) ws.terminate();
		wss.close();
	}

	async function shutDown(reason: string, budgetMs: number): Promise<ShutdownReport> {
		const started = Date.now();
		const timeLeft = () => Math.max(0, budgetMs - (Date.now() - started));
		// 1. no new connections (since Node 19 this also drops idle keep-alive sockets); awaited at step 5
		const serverClosed = server.listening
			? new Promise<void>((resolve) => server.close(() => resolve()))
			: Promise.resolve();
		// 2. the runs end in parallel; their subscribers still get run_ended
		let runs: RunShutdown[] = [];
		try {
			runs = await backend.shutdown(reason, Math.max(MIN_RUN_BUDGET_MS, budgetMs - CLOSE_RESERVE_MS));
		} catch (error) {
			log.error("[vcm] ending the runs failed:", error);
		}
		// 3. study entries already accepted reach their file
		if (studyLog?.drain && !(await settlesWithin(studyLog.drain(), timeLeft())))
			log.warn("[vcm] the study log did not finish writing before shutdown");
		// 4. only now: the panels have the final events
		try {
			await closeSockets(timeLeft);
		} catch (error) {
			log.warn(`[vcm] closing the websockets: ${errorText(error)}`);
		}
		// 5. connections still open when the budget runs out are cut
		let forced = false;
		if (!(await settlesWithin(serverClosed, timeLeft()))) {
			server.closeAllConnections();
			forced = true;
		}
		return { runs, ms: Date.now() - started, forced };
	}

	return {
		server,
		wss,
		handle,
		upgradeVerdict,
		connect,
		close: (reason, budgetMs) => {
			if (!closed) {
				closing = true;
				closed = shutDown(reason, budgetMs);
			}
			return closed;
		},
		listen: (host, port) =>
			new Promise<AddressInfo>((resolve, reject) => {
				const onError = (error: Error) => {
					server.off("listening", onListening);
					reject(error);
				};
				const onListening = () => {
					server.off("error", onError);
					resolve(server.address() as AddressInfo);
				};
				server.once("error", onError);
				server.once("listening", onListening);
				server.listen({ host, port });
			}),
	};
}
