import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { lanGuard } from "./vite-guard.ts";
import { skins } from "./vite-skins.ts";
import { waitForApi } from "./vite-wait-for-api.ts";

export default defineConfig(({ mode }) => {
	// The server reads the repo's .env (npm start: --env-file-if-exists=../../.env); read the same VCM_ values
	// here, for this file only. They never reach the client bundle: that is envPrefix (VITE_), which must not
	// include VCM_, or VCM_TOKEN would be bundled.
	const env: Record<string, string | undefined> = {
		...loadEnv(mode, fileURLToPath(new URL("../..", import.meta.url)), "VCM_"),
		...process.env,
	};
	const port = env.VCM_PORT?.trim() || "8787";
	const bind = env.VCM_HOST?.trim();
	// the server listens on 127.0.0.1 (or a specific VCM_HOST); never "localhost", which may resolve to ::1 only
	const host = !bind || bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind;
	const api = `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
	// the API sees every proxied request come from 127.0.0.1, so the proxy itself refuses other machines without a token
	const bypass = lanGuard(env.VCM_TOKEN);
	return {
		plugins: [react(), skins(), waitForApi(`http://${api}`, env.VCM_TOKEN?.trim())],
		server: {
			port: 5173,
			// the API allows 5173 and 4173 as panel origins; moving to 5174 would get 403 on everything
			strictPort: true,
			proxy: {
				// changeOrigin: the API sees Host 127.0.0.1:<port>, independent of how the browser reached Vite.
				"/api": { target: `http://${api}`, changeOrigin: true, bypass },
				// Never set rewriteWsOrigin: it would replace the browser's Origin and switch the API's Origin check off.
				"/ws": { target: `ws://${api}`, ws: true, changeOrigin: true, bypass },
			},
		},
		// the proxy defaults to server.proxy
		preview: { port: 4173, strictPort: true },
	};
});
