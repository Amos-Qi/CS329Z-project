import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig({
	root,
	plugins: [react()],
	// Enrolled participants may still be using a previous entry page and its hashed assets.
	build: { emptyOutDir: false, rollupOptions: { input: { survey: `${root}index.html`, views: `${root}views.html` } } },
});
