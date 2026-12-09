// @vitest-environment happy-dom
/**
 * api.ts: the server token (?token= → sessionStorage → Bearer header and WebSocket query) and error
 * answers (ApiRequestError). Each test loads api.ts afresh, since it reads the token at load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConnection } from "../src/api.ts";

/** Loads api.ts (and study.ts) as the page would, with `url` in the address bar. */
async function load(url: string) {
	history.replaceState(null, "", url);
	vi.resetModules();
	const api = await import("../src/api.ts");
	const study = await import("../src/study.ts");
	return { ...api, httpTransport: study.httpTransport };
}

/** A fetch stub answering `body` (a string as is, anything else as JSON) with `status`. */
function stubFetch(status: number, body: unknown, type = "application/json") {
	const fetch = vi.fn(
		async (_url: string, _init?: RequestInit) =>
			new Response(typeof body === "string" ? body : JSON.stringify(body), {
				status,
				statusText: status === 502 ? "Bad Gateway" : status === 403 ? "Forbidden" : "",
				headers: { "content-type": type },
			}),
	);
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

beforeEach(() => {
	sessionStorage.clear();
});

afterEach(() => {
	vi.unstubAllGlobals();
	history.replaceState(null, "", "/");
});

describe("server token", () => {
	it("takes ?token= into sessionStorage and out of the address, keeping the other parameters", async () => {
		const api = await load("/?run=r1&token=abc&study=1#x");
		expect(api.apiToken()).toBe("abc");
		expect(sessionStorage.getItem(api.TOKEN_KEY)).toBe("abc");
		expect(location.search).toBe("?run=r1&study=1");
		expect(location.hash).toBe("#x");
	});

	it("sends the token as a Bearer header and in the WebSocket address", async () => {
		const api = await load("/?token=abc");
		const fetch = stubFetch(200, { model: "m", hasApiKey: true, pauseAfterPlan: false });
		await api.api.info();
		const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
		expect(headers.get("authorization")).toBe("Bearer abc");
		expect(api.wsUrl()).toBe(`ws://${location.host}/ws?token=abc`);
	});

	it("keeps the content type of a POST next to the token", async () => {
		const api = await load("/?token=abc");
		const fetch = stubFetch(201, { runId: "r1" });
		await api.api.startRun({ taskId: "toy" });
		const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get("authorization")).toBe("Bearer abc");
	});

	it("uses the token stored for the tab after a reload", async () => {
		sessionStorage.setItem("vcm.token", "a b&c");
		const api = await load("/?run=r1");
		expect(api.apiToken()).toBe("a b&c");
		expect(api.wsUrl()).toContain("?token=a%20b%26c");
		expect(location.search).toBe("?run=r1");
	});

	it("keeps a '+' of a token pasted as is, and decodes an escaped one", async () => {
		const plus = await load("/?run=r1&token=k3+/AbCd==");
		expect(plus.apiToken()).toBe("k3+/AbCd==");
		expect(plus.wsUrl()).toContain("?token=k3%2B%2FAbCd%3D%3D");
		expect(location.search).toBe("?run=r1");
		const spaced = await load("/?token=correct%20horse%20battery%20staple");
		expect(spaced.apiToken()).toBe("correct horse battery staple");
		const fetch = stubFetch(200, []);
		await spaced.api.runs();
		expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
			"Bearer correct horse battery staple",
		);
		// a bare '%' is no escape: the token as typed
		expect((await load("/?token=50%off-a-long-token")).apiToken()).toBe("50%off-a-long-token");
	});

	it("sends nothing without a token", async () => {
		const api = await load("/?run=r1");
		const fetch = stubFetch(200, []);
		await api.api.runs();
		expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
		expect(api.wsUrl()).toBe(`ws://${location.host}/ws`);
		expect(api.withToken("/api/study/log")).toBe("/api/study/log");
	});

	it("requests app-only listings without loading Harbor trials", async () => {
		const { api } = await load("/");
		const fetch = stubFetch(200, []);
		await api.runs("app");
		expect(fetch.mock.calls[0]?.[0]).toBe("/api/runs?scope=app");
		await api.runs("all");
		expect(fetch.mock.calls[1]?.[0]).toBe("/api/runs");
	});

	it("puts the token in the study log's address, where sendBeacon cannot set headers", async () => {
		const api = await load("/?token=abc");
		const beacon = vi.fn(() => true);
		vi.stubGlobal("navigator", { sendBeacon: beacon });
		expect(api.httpTransport.beacon("{}")).toBe(true);
		expect(beacon).toHaveBeenCalledWith("/api/study/log?token=abc", expect.any(Blob));
		const fetch = stubFetch(204, "");
		await api.httpTransport.post("{}");
		expect(fetch.mock.calls[0]?.[0]).toBe("/api/study/log?token=abc");
	});
});

describe("error answers", () => {
	it("rejects a proxy's 502 text/plain with its status text, not a JSON SyntaxError", async () => {
		const api = await load("/");
		stubFetch(502, "Bad Gateway: ECONNREFUSED", "text/plain");
		const error = await api.api.runs().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(api.ApiRequestError);
		expect(error).toMatchObject({ status: 502, code: undefined, message: "Bad Gateway" });
	});

	it("rejects a JSON error with the server's message and code", async () => {
		const api = await load("/");
		stubFetch(403, { error: 'Origin "http://localhost:3000" is not allowed.', code: "bad_origin" });
		await expect(api.api.tasks()).rejects.toMatchObject({
			name: "ApiRequestError",
			status: 403,
			code: "bad_origin",
			message: 'Origin "http://localhost:3000" is not allowed.',
		});
	});

	it("says HTTP <status> when there is neither a message nor a status text", async () => {
		const api = await load("/");
		stubFetch(500, "");
		await expect(api.api.info()).rejects.toMatchObject({ status: 500, message: "HTTP 500" });
	});
});

/** Calls `useRun(runId)` and records every value it returned. */
function Probe({
	useRun,
	runId,
	seen,
}: {
	useRun: (id: string) => RunConnection;
	runId: string;
	seen: RunConnection[];
}) {
	seen.push(useRun(runId));
	return null;
}

describe("useRun: a refused WebSocket handshake", () => {
	/** A WebSocket the test opens and closes by hand (a refused handshake closes without opening). */
	class FakeSocket {
		static all: FakeSocket[] = [];
		onopen: (() => void) | null = null;
		onclose: (() => void) | null = null;
		onmessage: ((event: { data: string }) => void) | null = null;
		readyState = 0;
		readonly url: string;
		constructor(url: string) {
			this.url = url;
			FakeSocket.all.push(this);
		}
		send() {}
		close() {}
	}

	/** Renders useRun(runId) with api.ts loaded afresh; `seen` holds every value the hook returned. */
	async function mount(runId: string) {
		const api = await load(`/?run=${runId}`);
		const { act, createElement } = await import("react");
		const { createRoot } = await import("react-dom/client");
		const seen: RunConnection[] = [];
		const root = createRoot(document.createElement("div"));
		await act(async () => root.render(createElement(Probe, { useRun: api.useRun, runId, seen })));
		/** Lets pending promises (the access probe) and React updates settle. */
		const settle = (ms = 0) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
		return { seen, settle, unmount: () => act(async () => root.unmount()) };
	}

	beforeEach(() => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		FakeSocket.all = [];
		vi.stubGlobal("WebSocket", FakeSocket);
	});

	it("shows the server's 401 when the first socket closes without opening, and asks only once", async () => {
		const message = "This server needs its token: open the panel with ?token=<token>.";
		const fetch = stubFetch(401, { error: message, code: "unauthorized" });
		const { seen, settle, unmount } = await mount("r1");
		FakeSocket.all[0]?.onclose?.();
		await settle();
		// a POST, so the server checks the Origin as it does on the handshake
		expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([["/api/info", "POST"]]);
		expect(seen.at(-1)).toMatchObject({ error: message, errorId: 1, connected: false });
		// the reconnect is refused again: no second probe, no second toast
		await settle(600);
		expect(FakeSocket.all).toHaveLength(2);
		FakeSocket.all[1]?.onclose?.();
		await settle();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(seen.at(-1)?.errorId).toBe(1);
		await unmount();
	});

	it("shows nothing when the server allows the page (405) or the socket had opened before", async () => {
		const fetch = stubFetch(405, { error: "/api/info takes GET", code: "method_not_allowed" });
		const allowed = await mount("r1");
		FakeSocket.all[0]?.onclose?.();
		await allowed.settle();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(allowed.seen.at(-1)).toMatchObject({ error: undefined, errorId: 0 });
		await allowed.unmount();

		FakeSocket.all = [];
		const dropped = await mount("r2");
		FakeSocket.all[0]?.onopen?.();
		FakeSocket.all[0]?.onclose?.();
		await dropped.settle();
		expect(fetch).toHaveBeenCalledTimes(1); // no new probe: the server accepted this page before
		expect(dropped.seen.at(-1)).toMatchObject({ error: undefined, errorId: 0 });
		await dropped.unmount();
	});

	it("names the request a server error refused, and the one that could not be sent", async () => {
		stubFetch(405, {});
		const { seen, settle, unmount } = await mount("r1");
		const socket = FakeSocket.all[0]!;
		socket.readyState = 1;
		socket.onopen?.();
		const refusal = {
			type: "error",
			code: "bad_request",
			message: "A revision is already in progress",
			request: "revise",
		};
		await settle();
		socket.onmessage?.({ data: JSON.stringify(refusal) });
		await settle();
		expect(seen.at(-1)).toMatchObject({ error: refusal.message, errorId: 1, errorRequest: "revise" });
		// an error without a request name (an older server) names none
		socket.onmessage?.({ data: JSON.stringify({ type: "error", message: "Malformed message" }) });
		await settle();
		expect(seen.at(-1)).toMatchObject({ errorId: 2, errorRequest: undefined });
		// not connected: the goal change that could not be sent is the refused request
		socket.readyState = 3;
		const { act } = await import("react");
		await act(async () => {
			seen.at(-1)!.send({ type: "edit_goal", runId: "r1", edit: {} } as never);
		});
		expect(seen.at(-1)).toMatchObject({ error: "Not connected to the server", errorId: 3, errorRequest: "edit_goal" });
		await unmount();
	});
});
