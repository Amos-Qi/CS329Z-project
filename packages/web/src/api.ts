/**
 * Talking to the server: REST for tasks/runs/info, one run's summary and starting runs, one WebSocket per
 * open run for its trace and control state (packages/server/src/main.ts, app.ts).
 *
 * A server started with VCM_TOKEN needs its token on every request: open the panel once with
 * `?token=<token>`. The token is kept for the tab (sessionStorage) and taken out of the address, then
 * sent as `Authorization: Bearer` on REST calls and as `?token=` where no header can be set (the
 * WebSocket, sendBeacon).
 */

import type {
	ApiErrorCode,
	BenchmarkInfo,
	ClientMessage,
	RunControlState,
	RunSummary,
	ServerInfo,
	ServerMessage,
	StartRunRequest,
	TaskSummary,
	TraceEvent,
} from "@vcm/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

export type { ServerInfo, StartRunRequest };

/** sessionStorage key of the server token. */
export const TOKEN_KEY = "vcm.token";

let token: string | undefined;

/**
 * The `token` parameter of `search`, percent-decoded but with '+' kept: URLSearchParams would turn the '+'
 * of a base64 token pasted as is into a space.
 */
function tokenParam(search: string): string | null {
	for (const part of search.replace(/^\?/, "").split("&")) {
		if (!part.startsWith("token=")) continue;
		const raw = part.slice("token=".length);
		try {
			return decodeURIComponent(raw);
		} catch {
			return raw; // a bare '%' (not an escape): the token as typed
		}
	}
	return null;
}

/**
 * Reads the server token: `?token=` in the address (stored for the tab and removed from the address,
 * keeping the other parameters), else the one stored for the tab. Runs once at load; returns the token.
 */
export function readToken(): string | undefined {
	if (typeof location === "undefined") return token;
	const params = new URLSearchParams(location.search);
	const given = tokenParam(location.search);
	if (given) {
		token = given;
		try {
			sessionStorage.setItem(TOKEN_KEY, given);
		} catch {
			// private mode: the token lasts until the page reloads
		}
		params.delete("token");
		const query = params.toString();
		try {
			history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
		} catch {
			// browsers throttle history updates; the token then just stays visible
		}
		return token;
	}
	try {
		token = sessionStorage.getItem(TOKEN_KEY) ?? token;
	} catch {
		// no storage: no stored token
	}
	return token;
}

readToken();

/** The server token for this tab, if the panel was opened with one. */
export function apiToken(): string | undefined {
	return token;
}

/** `path` with `?token=` (or `&token=`) added when there is a token, for requests that cannot carry a header. */
export function withToken(path: string): string {
	return token ? `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : path;
}

/** The WebSocket address of the server (through the page's own host, as Vite proxies it). */
export function wsUrl(): string {
	const protocol = location.protocol === "https:" ? "wss" : "ws";
	return withToken(`${protocol}://${location.host}/ws`);
}

/** A non-2xx answer: the server's message, its HTTP status, and its machine-readable code when it sent one. */
export class ApiRequestError extends Error {
	readonly status: number;
	readonly code: ApiErrorCode | undefined;

	constructor(status: number, code: ApiErrorCode | undefined, message: string) {
		super(message);
		this.name = "ApiRequestError";
		this.status = status;
		this.code = code;
	}
}

async function getJson<T>(path: string, init: RequestInit = {}): Promise<T> {
	const headers = new Headers(init.headers);
	if (token) headers.set("authorization", `Bearer ${token}`);
	const res = await fetch(path, { ...init, headers });
	// a proxy error (Vite answers 502 text/plain while the server restarts) has no JSON body
	const body: unknown = await res.json().catch(() => undefined);
	if (!res.ok) {
		// an error body is ApiErrorBody when the server sent it; anything else falls back to the status
		const fields: { error?: unknown; code?: unknown } = typeof body === "object" && body !== null ? body : {};
		const message = typeof fields.error === "string" ? fields.error : res.statusText || `HTTP ${res.status}`;
		const code = typeof fields.code === "string" ? (fields.code as ApiErrorCode) : undefined;
		throw new ApiRequestError(res.status, code, message);
	}
	if (body === undefined) throw new ApiRequestError(res.status, undefined, "The server's answer is not JSON");
	return body as T;
}

export const api = {
	/** GET /api/info: the configured model, whether an API key is set, the pauseAfterPlan default. */
	info: () => getJson<ServerInfo>("/api/info"),
	/** GET /api/tasks */
	tasks: () => getJson<TaskSummary[]>("/api/tasks"),
	/** App-only requests skip Harbor scans; all includes SWE-bench trials. */
	runs: (scope: "all" | "app" = "all") => getJson<RunSummary[]>(scope === "app" ? "/api/runs?scope=app" : "/api/runs"),
	/** GET /api/runs/:id: one run's summary (a benchmark trial's carries `benchmark`); 404 for a run the server does not list. */
	run: (runId: string) => getJson<RunSummary>(`/api/runs/${encodeURIComponent(runId)}`),
	/** POST /api/runs: starts a live run; rejects with the server's error message. */
	startRun: (request: StartRunRequest) =>
		getJson<RunSummary>("/api/runs", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(request),
		}),
};

/**
 * Why the server refuses this page (its 401/403 message), else undefined. A refused WebSocket handshake
 * shows only as a close, so useRun asks over HTTP. It asks with a POST, because a same-origin GET carries
 * no Origin while a handshake always does. The server checks access before routing, and /api/info takes
 * only GET, so a page it allows gets 405 and nothing runs.
 */
export async function accessProblem(): Promise<string | undefined> {
	try {
		await getJson("/api/info", { method: "POST" });
	} catch (error) {
		if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) return error.message;
	}
	return undefined;
}

/** One open run: its trace so far, the server's control state, and a way to send control messages. */
export interface RunConnection {
	/** Events indexed by seq (may briefly have holes while a batch arrives; filter(Boolean) before reducing). */
	events: TraceEvent[];
	/** Live control state; undefined for recorded runs the server no longer holds. */
	control: RunControlState | undefined;
	/** The latest server error message (cleared when you send a message). */
	error: string | undefined;
	/** Increments with every server error, so the same message twice still toasts twice. */
	errorId: number;
	/** The request the latest server error refused, when the server names it (e.g. "edit_goal"). */
	errorRequest: ClientMessage["type"] | undefined;
	connected: boolean;
	/** Sends a control message; false (and an error) when not connected. */
	send: (message: ClientMessage) => boolean;
}

/** Reconnect delays after the socket drops (the server restarts under `node --watch`), ms. */
const RECONNECT_MS = [500, 1000, 2000, 4000, 8000];

/**
 * Subscribes to one run over the WebSocket: full trace first, then live events and control state.
 * When the socket drops, the control state is cleared (no controls, no ticking clock: nothing can be
 * sent) and it reconnects with backoff; the server then sends the full trace and control state again.
 * When the first socket closes without ever opening, it asks once why (accessProblem): a server that
 * refuses the page (no token, an origin outside its allowlist) is shown as an error, not as a run that
 * never starts.
 */
export function useRun(runId: string | undefined): RunConnection {
	const [events, setEvents] = useState<TraceEvent[]>([]);
	const [control, setControl] = useState<RunControlState>();
	const [error, setError] = useState<string>();
	const [errorId, setErrorId] = useState(0);
	const [errorRequest, setErrorRequest] = useState<ClientMessage["type"]>();
	const [connected, setConnected] = useState(false);
	const socketRef = useRef<WebSocket | null>(null);

	useEffect(() => {
		setEvents([]);
		setControl(undefined);
		setError(undefined);
		if (!runId) return;
		let closed = false;
		let opened = false;
		let asked = false;
		let attempt = 0;
		let timer = 0;
		const connect = () => {
			const socket = new WebSocket(wsUrl());
			socketRef.current = socket;
			socket.onopen = () => {
				opened = true;
				attempt = 0;
				setConnected(true);
				socket.send(JSON.stringify({ type: "subscribe", runId } satisfies ClientMessage));
			};
			socket.onclose = () => {
				if (socketRef.current === socket) socketRef.current = null;
				setConnected(false);
				// the server may hold the run no longer (or anything else may have changed): nothing is live until it says so
				setControl(undefined);
				if (closed) return;
				if (!opened && !asked) {
					asked = true;
					void accessProblem().then((problem) => {
						if (!problem || closed || opened) return;
						setError(problem);
						setErrorRequest(undefined);
						setErrorId((n) => n + 1);
					});
				}
				timer = window.setTimeout(connect, RECONNECT_MS[Math.min(attempt++, RECONNECT_MS.length - 1)]);
			};
			socket.onmessage = (raw) => {
				const message = JSON.parse(String(raw.data)) as ServerMessage;
				if (message.type === "events" && message.runId === runId) {
					setEvents((prev) => {
						const next = prev.slice();
						for (const event of message.events) next[event.seq] = event;
						return next;
					});
				} else if (message.type === "control" && message.state.runId === runId) {
					setControl(message.state);
				} else if (message.type === "error") {
					setError(message.message);
					setErrorRequest(message.request);
					setErrorId((n) => n + 1);
				}
			};
		};
		connect();
		return () => {
			closed = true;
			clearTimeout(timer);
			socketRef.current?.close();
		};
	}, [runId]);

	const send = useCallback((message: ClientMessage): boolean => {
		setError(undefined);
		const socket = socketRef.current;
		if (!socket || socket.readyState !== WebSocket.OPEN) {
			setError("Not connected to the server");
			// the request that could not be sent is the one refused
			setErrorRequest(message.type);
			setErrorId((n) => n + 1);
			return false;
		}
		socket.send(JSON.stringify(message));
		return true;
	}, []);

	return { events, control, error, errorId, errorRequest, connected, send };
}

/**
 * A run summary's benchmark facts, checked (the answer is the server's JSON, not a typed value): undefined
 * unless it names its instance; a reward that is not a number reads as no verifier result (null).
 */
export function benchmarkOf(run: unknown): BenchmarkInfo | undefined {
	if (typeof run !== "object" || run === null) return undefined;
	const info: unknown = (run as { benchmark?: unknown }).benchmark;
	if (typeof info !== "object" || info === null) return undefined;
	const { job, trial, instance, reward } = info as Record<string, unknown>;
	if (typeof instance !== "string" || !instance) return undefined;
	return {
		// the only dataset BenchmarkInfo has
		dataset: "swebench",
		job: typeof job === "string" ? job : "",
		trial: typeof trial === "string" ? trial : "",
		instance,
		reward: typeof reward === "number" && !Number.isNaN(reward) ? reward : null,
	};
}

/**
 * The benchmark facts of one run (GET /api/runs/:id), fetched once: undefined for an app run, for a run the
 * server does not list (404, also from a server without the route) and when the request fails. The run
 * panel works the same without them.
 */
export function useBenchmark(runId: string | undefined): BenchmarkInfo | undefined {
	const [benchmark, setBenchmark] = useState<BenchmarkInfo>();
	useEffect(() => {
		setBenchmark(undefined);
		if (!runId) return;
		let alive = true;
		api
			.run(runId)
			.then((run) => {
				if (alive) setBenchmark(benchmarkOf(run));
			})
			.catch(() => {
				// 404: not a listed run, so no benchmark; any other failure only loses the verifier line
			});
		return () => {
			alive = false;
		};
	}, [runId]);
	return benchmark;
}
