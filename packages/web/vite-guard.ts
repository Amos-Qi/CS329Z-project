/**
 * The Vite proxy's own access rule (vite.config.ts). The proxy rewrites Host (changeOrigin) and connects
 * to the API from 127.0.0.1, so the API cannot tell a client on another machine from one on this machine.
 * Once Vite is reachable from the network (`vite --host`, `vite preview --host`), a curl or WebSocket
 * client on the LAN, which sends no Origin, would get the API with no Host check and no token. So the
 * proxy refuses clients on other machines itself unless the server has a token (VCM_TOKEN), which the
 * API then asks of them. This keeps the server's rule: beyond this machine, a token is required.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

/** 127.0.0.0/8 and ::1, also IPv4-mapped (::ffff:127.0.0.1), as a socket's remoteAddress gives them. */
export function isLoopbackAddress(address: string | undefined): boolean {
	const a = address
		?.trim()
		.toLowerCase()
		.replace(/^::ffff:/, "");
	if (!a) return false;
	if (a === "::1") return true;
	const parts = a.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/**
 * A proxy `bypass` for /api and /ws: undefined (proxy as usual) for a client on this machine, or for any
 * client when the server has a token. A client on another machine without one gets false (not proxied):
 * over HTTP it is answered 401 with the reason first (the panel shows it, and Vite's own 404 for a false
 * bypass then finds the answer sent); a WebSocket handshake gets Vite's 404.
 */
export function lanGuard(token: string | undefined, warn: (message: string) => void = console.warn) {
	const warned = new Set<string>();
	return (req: IncomingMessage, res?: ServerResponse): false | undefined => {
		if (token?.trim()) return undefined;
		const address = req.socket?.remoteAddress;
		if (isLoopbackAddress(address)) return undefined;
		const error =
			`The panel was reached from another machine (${address ?? "unknown address"}), and the server has no VCM_TOKEN. ` +
			"Set VCM_TOKEN (at least 16 characters) for the server and Vite, add this page's origin to VCM_ALLOWED_ORIGINS, then open the panel with ?token=<token>.";
		const key = address ?? "";
		if (!warned.has(key) && warned.size < 100) {
			warned.add(key);
			warn(`[vcm] proxy refused ${req.url ?? ""} from ${address ?? "an unknown address"}: no VCM_TOKEN is set`);
		}
		if (res && !res.headersSent) {
			res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error, code: "unauthorized" }));
		}
		return false;
	};
}
