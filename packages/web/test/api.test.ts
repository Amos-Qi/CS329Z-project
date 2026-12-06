// @vitest-environment happy-dom
/**
 * api.ts: the server token (?token= → sessionStorage → Bearer header and WebSocket query) and error
 * answers (ApiRequestError). Each test loads api.ts afresh, since it reads the token at load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

	it("sends nothing without a token", async () => {
		const api = await load("/?run=r1");
		const fetch = stubFetch(200, []);
		await api.api.runs();
		expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
		expect(api.wsUrl()).toBe(`ws://${location.host}/ws`);
		expect(api.withToken("/api/study/log")).toBe("/api/study/log");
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
