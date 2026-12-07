import type { ViteDevServer } from "vite";
import { afterEach, expect, it, vi } from "vitest";
import { waitForApi } from "../vite-wait-for-api.ts";

afterEach(() => vi.unstubAllGlobals());

function start(timeoutMs = 2000) {
	const plugin = waitForApi("http://127.0.0.1:9876", "test-token", timeoutMs);
	const hook = plugin.configureServer;
	if (typeof hook !== "function") throw new Error("Missing startup hook");
	const info = vi.fn();
	const server = { config: { logger: { info } } } as unknown as ViteDevServer;
	return { ready: hook.call({} as never, server), info };
}

it("holds startup through connection failures until the API responds, using the configured token", async () => {
	let respond!: (response: Response) => void;
	const response = new Promise<Response>((resolve) => {
		respond = resolve;
	});
	const fetch = vi.fn().mockRejectedValueOnce(new Error("ECONNREFUSED")).mockReturnValue(response);
	vi.stubGlobal("fetch", fetch);
	const { ready, info } = start();
	let connected = false;
	const finished = Promise.resolve(ready).then(() => {
		connected = true;
	});
	await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
	expect(connected).toBe(false);
	expect(info).toHaveBeenCalledTimes(1);
	respond(new Response("{}"));
	await finished;
	expect(connected).toBe(true);
	expect(info).toHaveBeenLastCalledWith("[vcm] Server connected; starting the frontend.");
	expect(fetch).toHaveBeenCalledWith(
		"http://127.0.0.1:9876/api/info",
		expect.objectContaining({ headers: { Authorization: "Bearer test-token" } }),
	);
});

it("reports authentication errors instead of declaring the frontend ready", async () => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
	await expect(start().ready).rejects.toThrow("Check VCM_TOKEN and VCM_HOST");
});

it("fails with a useful message if the backend never starts", async () => {
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
	await expect(start(30).ready).rejects.toThrow("Server not ready at http://127.0.0.1:9876/api/info");
});
