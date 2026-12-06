import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import {
	allowPort,
	checkAccess,
	exposureProblem,
	hostnameOf,
	isLoopbackHostname,
	isSpecificAddress,
	loopbackPolicy,
	newToken,
	PANEL_PORTS,
	sameSecret,
} from "../src/guard.ts";

/** The host-mode default: loopback names on the API's port and the panel ports. */
const policy = () => loopbackPolicy({ ports: [8787, ...PANEL_PORTS] });
const req = (headers: IncomingHttpHeaders, url = "/api/runs") => ({ headers, url });
const TOKEN = "a-token-of-twenty-four-c";

describe("hostnameOf / isLoopbackHostname / isSpecificAddress", () => {
	it("takes the name out of a Host header", () => {
		expect(hostnameOf("[::1]:8787")).toBe("::1");
		expect(hostnameOf("LOCALHOST:5173")).toBe("localhost");
		expect(hostnameOf("127.0.0.1")).toBe("127.0.0.1");
		expect(hostnameOf("")).toBeUndefined();
		expect(hostnameOf(undefined)).toBeUndefined();
	});

	it("knows loopback names", () => {
		for (const name of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]"])
			expect(isLoopbackHostname(name)).toBe(true);
		for (const name of ["0.0.0.0", "192.168.1.5", "evil.example", "127.0.0.1.nip.io", "localhost.evil.com", "::"])
			expect(isLoopbackHostname(name)).toBe(false);
	});

	it("treats wildcard bind addresses as no specific address", () => {
		expect(isSpecificAddress("0.0.0.0")).toBe(false);
		expect(isSpecificAddress("::")).toBe(false);
		expect(isSpecificAddress("192.168.1.5")).toBe(true);
	});
});

describe("checkAccess: Host", () => {
	it.each(["localhost:8787", "127.0.0.1:8787", "[::1]:8787", "LOCALHOST:5173"])("accepts %s", (host) => {
		expect(checkAccess(req({ host }), policy())).toEqual({ ok: true });
	});

	it.each(["evil.example:8787", "127.0.0.1.nip.io", "localhost.evil.com", "0.0.0.0:8787", "foo.localhost", undefined])(
		"refuses %s with 403 bad_host",
		(host) => {
			const verdict = checkAccess(req(host === undefined ? {} : { host }), policy());
			expect(verdict).toMatchObject({ ok: false, status: 403, code: "bad_host" });
			if (!verdict.ok) expect(verdict.error).toContain("VCM_ALLOWED_HOSTS");
		},
	);

	it("accepts an extra host, and a specific bind address the caller adds", () => {
		const extra = loopbackPolicy({ ports: [8787], hosts: ["lan-box.local", "192.168.1.5"] });
		expect(checkAccess(req({ host: "LAN-BOX.local:8787" }), extra)).toEqual({ ok: true });
		expect(checkAccess(req({ host: "192.168.1.5:8787" }), extra)).toEqual({ ok: true });
	});
});

describe("checkAccess: Origin", () => {
	const host = "127.0.0.1:8787";
	it.each(["http://localhost:5173", "http://127.0.0.1:4173", "http://[::1]:5173", "http://localhost:8787"])(
		"accepts %s",
		(origin) => {
			expect(checkAccess(req({ host, origin }), policy())).toEqual({ ok: true });
		},
	);

	it.each([
		"http://localhost:3000",
		"https://localhost:5173",
		"https://evil.example",
		"null",
		"http://localhost:5173.evil.com",
		"file://",
		"garbage",
		"",
	])("refuses %j with 403 bad_origin", (origin) => {
		const verdict = checkAccess(req({ host, origin }), policy());
		expect(verdict).toMatchObject({ ok: false, status: 403, code: "bad_origin" });
		if (!verdict.ok) expect(verdict.error).toContain("VCM_ALLOWED_ORIGINS");
	});

	it("accepts a request without an Origin (curl, scripts, same-origin GETs)", () => {
		expect(checkAccess(req({ host }), policy())).toEqual({ ok: true });
	});

	it("accepts extra origins and one more port", () => {
		const extra = loopbackPolicy({ ports: [8787], origins: ["http://localhost:3000/"] });
		expect(checkAccess(req({ host, origin: "http://localhost:3000" }), extra)).toEqual({ ok: true });
		expect(checkAccess(req({ host, origin: "http://127.0.0.1:51234" }), extra)).toMatchObject({ ok: false });
		allowPort(extra, 51234);
		expect(checkAccess(req({ host, origin: "http://127.0.0.1:51234" }), extra)).toEqual({ ok: true });
	});

	it("checks the Host before the Origin", () => {
		expect(checkAccess(req({ host: "evil.example", origin: "https://evil.example" }), policy())).toMatchObject({
			code: "bad_host",
		});
	});
});

describe("checkAccess: token", () => {
	const host = "127.0.0.1:8787";
	const withToken = () => loopbackPolicy({ ports: [8787], token: TOKEN });

	it("ignores Authorization when the policy has no token", () => {
		expect(checkAccess(req({ host, authorization: "Bearer whatever" }), policy())).toEqual({ ok: true });
	});

	it("needs the token when the policy has one", () => {
		expect(checkAccess(req({ host }), withToken())).toMatchObject({ ok: false, status: 401, code: "unauthorized" });
		expect(checkAccess(req({ host, authorization: "Bearer wrong" }), withToken())).toMatchObject({
			ok: false,
			status: 401,
		});
		expect(checkAccess(req({ host, authorization: `Bearer ${TOKEN}` }), withToken())).toEqual({ ok: true });
		expect(checkAccess(req({ host, authorization: `bearer ${TOKEN}` }), withToken())).toEqual({ ok: true });
		expect(checkAccess(req({ host }, `/ws?token=${encodeURIComponent(TOKEN)}`), withToken())).toEqual({ ok: true });
		expect(checkAccess(req({ host }, "/ws?token=nope"), withToken())).toMatchObject({ status: 401 });
		expect(checkAccess(req({ host }), withToken(), { needToken: false })).toEqual({ ok: true });
	});

	it("takes a token with spaces or '+' from the Bearer header as from the query (any VCM_TOKEN passes startup)", () => {
		for (const token of ["correct horse battery staple", "k3+/AbCdEfGhIjKlMnOp=="]) {
			const policy = loopbackPolicy({ ports: [8787], token });
			expect(exposureProblem({ host: "0.0.0.0", hosts: [], origins: [], token })).toBeUndefined();
			expect(checkAccess(req({ host, authorization: `Bearer ${token}` }), policy), token).toEqual({ ok: true });
			expect(checkAccess(req({ host, authorization: `Bearer  ${token} ` }), policy), token).toEqual({ ok: true });
			expect(checkAccess(req({ host }, `/ws?token=${encodeURIComponent(token)}`), policy), token).toEqual({ ok: true });
			expect(checkAccess(req({ host, authorization: "Bearer correct horse" }), policy), token).toMatchObject({
				status: 401,
			});
		}
	});

	it("still checks Host and Origin for requests that need no token", () => {
		expect(checkAccess(req({ host: "evil.example" }), withToken(), { needToken: false })).toMatchObject({
			code: "bad_host",
		});
	});

	it("compares secrets of any length without throwing", () => {
		expect(sameSecret("abc", "abc")).toBe(true);
		expect(sameSecret("abc", "abcd")).toBe(false);
		expect(sameSecret("", TOKEN)).toBe(false);
	});

	it("makes long random tokens", () => {
		const a = newToken();
		expect(a.length).toBeGreaterThanOrEqual(32);
		expect(a).not.toBe(newToken());
	});
});

describe("exposureProblem", () => {
	const none = { hosts: [], origins: [] };
	it("allows loopback without a token", () => {
		expect(exposureProblem({ host: "127.0.0.1", ...none })).toBeUndefined();
		expect(exposureProblem({ host: "localhost", ...none })).toBeUndefined();
		expect(exposureProblem({ host: "::1", ...none })).toBeUndefined();
		expect(
			exposureProblem({ host: "127.0.0.1", hosts: ["localhost"], origins: ["http://localhost:3000"] }),
		).toBeUndefined();
	});

	it("refuses another interface without a long enough token", () => {
		expect(exposureProblem({ host: "0.0.0.0", ...none })).toContain("VCM_TOKEN");
		expect(exposureProblem({ host: "0.0.0.0", ...none })).toContain("VCM_HOST=0.0.0.0");
		expect(exposureProblem({ host: "0.0.0.0", ...none, token: "0123456789" })).toContain("VCM_TOKEN");
		expect(exposureProblem({ host: "0.0.0.0", ...none, token: TOKEN })).toBeUndefined();
	});

	it("refuses non-loopback names and origins without a token", () => {
		expect(exposureProblem({ host: "127.0.0.1", hosts: [], origins: ["http://lan-box.local:5173"] })).toContain(
			"VCM_TOKEN",
		);
		expect(exposureProblem({ host: "127.0.0.1", hosts: ["lan-box.local"], origins: [] })).toContain("VCM_TOKEN");
		expect(exposureProblem({ host: "127.0.0.1", hosts: ["lan-box.local"], origins: [], token: TOKEN })).toBeUndefined();
	});

	it("refuses an allowed origin that is no origin", () => {
		expect(exposureProblem({ host: "127.0.0.1", hosts: [], origins: ["not a url"] })).toContain("VCM_ALLOWED_ORIGINS");
	});
});
