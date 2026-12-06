/**
 * vite-guard.ts: the Vite proxy forwards every request from 127.0.0.1 with Host rewritten, so the API
 * cannot see a client on another machine. The proxy refuses such clients itself unless the server has
 * a token (`vite --host` would otherwise give the LAN the API with no token).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConfigEnv, ProxyOptions, UserConfig } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isLoopbackAddress, lanGuard } from "../vite-guard.ts";

function request(remoteAddress: string | undefined, url = "/api/runs"): IncomingMessage {
	return { url, socket: { remoteAddress } } as unknown as IncomingMessage;
}

/** A response that records what was sent. */
function response() {
	const sent: { status?: number; headers?: Record<string, string>; body?: string } = {};
	const res = {
		headersSent: false,
		writeHead(status: number, headers: Record<string, string>) {
			sent.status = status;
			sent.headers = headers;
			res.headersSent = true;
			return res;
		},
		end(body?: string) {
			sent.body = body;
			return res;
		},
	};
	return { res: res as unknown as ServerResponse, sent };
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("isLoopbackAddress", () => {
	it("accepts 127.0.0.0/8 and ::1, also IPv4-mapped, and nothing else", () => {
		for (const a of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1", "::FFFF:127.0.0.1"])
			expect(isLoopbackAddress(a), a).toBe(true);
		for (const a of ["192.168.1.20", "10.0.0.5", "::ffff:192.168.1.20", "fe80::1", "0.0.0.0", "::", "", undefined])
			expect(isLoopbackAddress(a), String(a)).toBe(false);
	});
});

describe("lanGuard", () => {
	it("proxies clients on this machine without a token", () => {
		const bypass = lanGuard(undefined, () => {});
		for (const a of ["127.0.0.1", "::1", "::ffff:127.0.0.1"])
			expect(bypass(request(a), response().res)).toBeUndefined();
	});

	it("refuses a client on another machine without a token: 401 with the reason over HTTP, false on the upgrade", () => {
		const warn = vi.fn();
		const bypass = lanGuard(undefined, warn);
		const { res, sent } = response();
		expect(bypass(request("192.168.1.20"), res)).toBe(false);
		expect(sent.status).toBe(401);
		expect(JSON.parse(sent.body ?? "{}")).toMatchObject({
			code: "unauthorized",
			error: expect.stringContaining("VCM_TOKEN"),
		});
		// the WebSocket upgrade has no response object; false makes Vite answer 404 and close the socket
		expect(bypass(request("192.168.1.20", "/ws"), undefined)).toBe(false);
		expect(bypass(request(undefined), undefined)).toBe(false);
		// one warning per address
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("proxies every client once the server has a token (the API then asks them for it)", () => {
		const bypass = lanGuard("a-token-of-twenty-four-c", () => {});
		expect(bypass(request("192.168.1.20"), response().res)).toBeUndefined();
		expect(bypass(request("192.168.1.20", "/ws"), undefined)).toBeUndefined();
		// a blank token is no token
		expect(lanGuard("   ", () => {})(request("192.168.1.20"), undefined)).toBe(false);
	});
});

describe("vite.config.ts", () => {
	async function proxies(): Promise<Record<string, ProxyOptions>> {
		const { default: config } = await import("../vite.config.ts");
		const env: ConfigEnv = { mode: "test", command: "serve", isSsrBuild: false, isPreview: false };
		const resolved = (config as (env: ConfigEnv) => UserConfig)(env);
		return resolved.server?.proxy as Record<string, ProxyOptions>;
	}

	it("puts the guard on both /api and /ws", async () => {
		vi.stubEnv("VCM_TOKEN", "");
		const proxy = await proxies();
		for (const path of ["/api", "/ws"]) {
			const bypass = proxy[path]?.bypass;
			expect(bypass, path).toBeTypeOf("function");
			const lan = await bypass?.(request("192.168.1.20", path), undefined, proxy[path] as ProxyOptions);
			expect(lan, path).toBe(false);
			const local = await bypass?.(request("127.0.0.1", path), undefined, proxy[path] as ProxyOptions);
			expect(local, path).toBeUndefined();
		}
	});

	it("lets other machines through to the API when VCM_TOKEN is set", async () => {
		vi.stubEnv("VCM_TOKEN", "a-token-of-twenty-four-c");
		const proxy = await proxies();
		const bypass = proxy["/api"]?.bypass;
		expect(await bypass?.(request("192.168.1.20"), undefined, proxy["/api"] as ProxyOptions)).toBeUndefined();
	});
});
