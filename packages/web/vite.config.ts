import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { skins } from "./vite-skins.ts";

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
	return {
		plugins: [react(), skins()],
		server: {
			port: 5173,
			// the API allows 5173 and 4173 as panel origins; moving to 5174 would get 403 on everything
			strictPort: true,
			proxy: {
				// the string form is changeOrigin: true (the API sees Host 127.0.0.1:<port>)
				"/api": `http://${api}`,
				// changeOrigin keeps the API's Host check independent of how the browser reached Vite.
				// Never set rewriteWsOrigin: it would replace the browser's Origin and switch the API's Origin check off.
				"/ws": { target: `ws://${api}`, ws: true, changeOrigin: true },
			},
		},
		// the proxy defaults to server.proxy
		preview: { port: 4173, strictPort: true },
	};
});
