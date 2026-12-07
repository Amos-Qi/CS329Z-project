import { setTimeout as delay } from "node:timers/promises";
import type { Plugin } from "vite";

/** configureServer is awaited before Vite listens or prints its ready banner. Builds/previews are unaffected. */
export function waitForApi(api: string, token?: string, timeoutMs = 120_000): Plugin {
	return {
		name: "vcm-wait-for-api",
		apply: "serve",
		async configureServer(server) {
			const url = `${api}/api/info`;
			const deadline = Date.now() + timeoutMs;
			server.config.logger.info(`[vcm] Server starting; waiting for ${url} before starting the frontend…`);
			let lastError = "No response";
			while (Date.now() < deadline) {
				let status: number | undefined;
				try {
					const response = await fetch(url, {
						headers: token ? { Authorization: `Bearer ${token}` } : {},
						signal: AbortSignal.timeout(Math.max(1, Math.min(1500, deadline - Date.now()))),
						redirect: "error",
					});
					await response.body?.cancel();
					if (response.ok) {
						server.config.logger.info("[vcm] Server connected; starting the frontend.");
						return;
					}
					status = response.status;
					lastError = `HTTP ${status}`;
				} catch (error) {
					lastError = error instanceof Error ? error.message : String(error);
				}
				if (status === 401 || status === 403) {
					throw new Error(`[vcm] Server refused the readiness check (${lastError}). Check VCM_TOKEN and VCM_HOST.`);
				}
				await delay(Math.max(0, Math.min(500, deadline - Date.now())));
			}
			throw new Error(
				`[vcm] Server not ready at ${url} after ${timeoutMs / 1000}s (${lastError}). Check the server logs.`,
			);
		},
	};
}
