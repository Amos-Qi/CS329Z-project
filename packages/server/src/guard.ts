/**
 * Who may talk to the server (HTTP /api and the /ws WebSocket).
 *
 * Threat model. Three attacks: (a) a web page in the user's browser posting to 127.0.0.1:8787 (CSRF:
 * starts paid runs, stops or redoes live runs); (b) DNS rebinding (evil.example resolves to 127.0.0.1,
 * so the page becomes "same-origin" with the API and can read traces); (c) other machines on the
 * network (wifi at the venue). The defences: bind to loopback (c), check the Host allowlist (b), check
 * the Origin allowlist plus require a JSON content type (a), validate run ids (path traversal), and cap
 * body sizes (memory). Local processes are trusted in host mode. In guest mode (phase 3) a per-session
 * token is added, because the server then runs inside the user's own session next to other local
 * software.
 *
 * Nothing here reads config, the run manager or runs, so a guest-mode panel server can reuse it.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { ApiErrorCode } from "@vcm/protocol";

export const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "::1"] as const;
/** Vite dev and preview ports, allowed as panel origins next to the API's own port. */
export const PANEL_PORTS = [5173, 4173] as const;
/** The shortest token accepted when the server is reachable beyond loopback. */
export const MIN_TOKEN_LENGTH = 16;

export interface AccessPolicy {
	/** Hostnames accepted in Host: lowercase, no port, IPv6 without brackets. */
	hosts: Set<string>;
	/** Exact origins accepted in Origin, normalised with new URL(o).origin. */
	origins: Set<string>;
	/** When set, /api and /ws need it (Authorization: Bearer <t>, or ?token=<t>). Host mode: unset. Guest mode: newToken(). */
	token?: string;
}

export type Verdict = { ok: true } | { ok: false; status: 401 | 403; code: ApiErrorCode; error: string };

/** "[::1]:8787" → "::1", "LOCALHOST:5173" → "localhost", "" / undefined → undefined. */
export function hostnameOf(host: string | undefined): string | undefined {
	const h = host?.trim().toLowerCase();
	if (!h) return undefined;
	if (h.startsWith("[")) {
		const end = h.indexOf("]");
		return end > 1 ? h.slice(1, end) : undefined;
	}
	const colon = h.indexOf(":");
	// more than one colon: an IPv6 address without brackets (not valid in Host, but not a name either)
	if (colon < 0 || h.indexOf(":", colon + 1) >= 0) return h;
	return h.slice(0, colon) || undefined;
}

/** localhost, ::1 and 127.0.0.0/8 (brackets around IPv6 are ignored). */
export function isLoopbackHostname(name: string): boolean {
	const n = name
		.trim()
		.toLowerCase()
		.replace(/^\[(.*)\]$/, "$1");
	if (n === "localhost" || n === "::1") return true;
	const parts = n.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** False for the wildcard addresses (all interfaces), which are no name a client uses. */
export function isSpecificAddress(host: string): boolean {
	const h = host.trim();
	return h !== "" && h !== "0.0.0.0" && h !== "::" && h !== "[::]";
}

/** `name` as it appears in a URL or a Host header: brackets around an IPv6 address (two colons or more). */
export function urlHost(name: string): string {
	return name.indexOf(":") !== name.lastIndexOf(":") && !name.startsWith("[") ? `[${name}]` : name;
}

/** The normalised origin, or undefined when `value` is none (unparsable, or an opaque origin such as file://). */
function originOf(value: string): string | undefined {
	try {
		const origin = new URL(value).origin;
		return origin === "null" ? undefined : origin;
	} catch {
		return undefined;
	}
}

/** Loopback names on `ports` (http), plus extras. Specific non-wildcard bind addresses are added to hosts by the caller. */
export function loopbackPolicy(o: {
	ports: number[];
	hosts?: string[];
	origins?: string[];
	token?: string;
}): AccessPolicy {
	const policy: AccessPolicy = { hosts: new Set<string>(LOOPBACK_NAMES), origins: new Set(), token: o.token };
	for (const host of o.hosts ?? []) {
		const name = hostnameOf(urlHost(host));
		if (name) policy.hosts.add(name);
	}
	for (const port of o.ports) allowPort(policy, port);
	for (const value of o.origins ?? []) {
		const origin = originOf(value);
		if (origin) policy.origins.add(origin);
	}
	return policy;
}

/** Adds the loopback origins for one more port (guest mode listens on port 0 and learns its port after listen). */
export function allowPort(policy: AccessPolicy, port: number): void {
	for (const name of LOOPBACK_NAMES) {
		const origin = originOf(`http://${urlHost(name)}:${port}`);
		if (origin) policy.origins.add(origin);
	}
}

/**
 * The token a request carries: `Authorization: Bearer <t>`, else the `token` query parameter. Everything
 * after "Bearer " counts, spaces included: VCM_TOKEN may hold any characters (a passphrase).
 */
function tokenOf(req: { headers: IncomingHttpHeaders; url?: string }): string | undefined {
	const header = req.headers.authorization ?? "";
	const scheme = /^bearer\s+/i.exec(header);
	const given = scheme ? header.slice(scheme[0].length).trim() : "";
	if (given) return given;
	try {
		return new URL(req.url ?? "/", "http://x").searchParams.get("token") ?? undefined;
	} catch {
		return undefined;
	}
}

/** Host, then Origin, then token. `needToken: false` is for static files (phase 3). */
export function checkAccess(
	req: { headers: IncomingHttpHeaders; url?: string },
	policy: AccessPolicy,
	options: { needToken?: boolean } = {},
): Verdict {
	const host = hostnameOf(req.headers.host);
	if (!host || host === "0.0.0.0" || host === "::" || !policy.hosts.has(host)) {
		return {
			ok: false,
			status: 403,
			code: "bad_host",
			error: `Host "${req.headers.host ?? ""}" is not allowed (DNS-rebinding guard). If you meant to reach the server by that name, add it to VCM_ALLOWED_HOSTS.`,
		};
	}
	const origin = req.headers.origin;
	if (origin !== undefined) {
		const normalised = originOf(origin);
		if (!normalised || !policy.origins.has(normalised)) {
			return {
				ok: false,
				status: 403,
				code: "bad_origin",
				error: `Origin "${origin}" is not allowed. If this is your panel, add it to VCM_ALLOWED_ORIGINS.`,
			};
		}
	}
	if (policy.token && options.needToken !== false) {
		const given = tokenOf(req);
		if (!given || !sameSecret(given, policy.token)) {
			return {
				ok: false,
				status: 401,
				code: "unauthorized",
				error: "This server needs its token: open the panel with ?token=<token>.",
			};
		}
	}
	return { ok: true };
}

/** Constant-time comparison: sha256 both sides, then timingSafeEqual (so different lengths do not throw). */
export function sameSecret(given: string, expected: string): boolean {
	const a = createHash("sha256").update(given).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

/** A fresh random token (guest mode: one per session). */
export function newToken(): string {
	return randomBytes(32).toString("base64url");
}

/** What makes the server reachable beyond loopback, one phrase each (empty: this machine only). */
export function exposures(o: { host: string; hosts: string[]; origins: string[] }): string[] {
	const out: string[] = [];
	if (!isLoopbackHostname(o.host)) out.push(`VCM_HOST=${o.host} makes the server reachable from other machines`);
	const hosts = o.hosts.filter((h) => !isLoopbackHostname(hostnameOf(urlHost(h)) ?? h));
	if (hosts.length) out.push(`VCM_ALLOWED_HOSTS=${hosts.join(",")} lets other machines' names reach the server`);
	const origins = o.origins.filter((v) => {
		const origin = originOf(v);
		return !origin || !isLoopbackHostname(new URL(origin).hostname);
	});
	if (origins.length)
		out.push(`VCM_ALLOWED_ORIGINS=${origins.join(",")} lets pages on other machines drive the server`);
	return out;
}

/** Why this exposure is refused (non-loopback bind, host or origin without a token of >= 16 chars), else undefined. */
export function exposureProblem(o: {
	host: string;
	hosts: string[];
	origins: string[];
	token?: string;
}): string | undefined {
	const bad = o.origins.filter((v) => !originOf(v));
	if (bad.length)
		return `VCM_ALLOWED_ORIGINS: ${bad.map((v) => `"${v}"`).join(", ")} is not an origin like http://localhost:3000.`;
	const what = exposures(o);
	if (!what.length || (o.token && o.token.length >= MIN_TOKEN_LENGTH)) return undefined;
	const tokenNote = o.token ? ` (VCM_TOKEN has only ${o.token.length} characters)` : "";
	return `${what.join("; ")}, and anyone who reaches it can start runs on your API key. Set VCM_TOKEN to a random string of at least ${MIN_TOKEN_LENGTH} characters${tokenNote} (for example: node -e "console.log(crypto.randomBytes(24).toString('base64url'))"), then open the panel with ?token=<it>.`;
}
