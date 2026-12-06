/**
 * HTTP + WebSocket server for the inspection UI (the request handling is in app.ts).
 *
 *   GET  /api/info                configured model, and whether an API key is set
 *   GET  /api/tasks               task list
 *   GET  /api/runs                live and recorded runs, including Harbor trials (harbor.<job>.<trial>)
 *   GET  /api/runs/:id            one RunSummary (title and benchmark for a Harbor trial); 404 for an unknown run
 *   POST /api/runs                StartRunRequest { taskId, variant?, agent?, pauseAfterPlan? } → start a live run
 *   GET  /api/runs/:id/trace      full trace (for replay); 404 for an unknown run
 *   POST /api/study/log           StudyEntry → one line in <studyDir>/<pid>.jsonl (study-log.ts)
 *   WS   /ws                      ClientMessage in, ServerMessage out
 *
 * Security (guard.ts):
 *   - Listens on 127.0.0.1 only (VCM_HOST). Reaching it from anywhere else needs VCM_TOKEN (at least 16
 *     characters), or the server refuses to start.
 *   - Every request and WebSocket handshake is checked before routing: the Host header must name this
 *     machine (DNS-rebinding guard; VCM_ALLOWED_HOSTS adds names), and an Origin, when sent, must be the
 *     panel's (loopback on VCM_PORT, 5173 or 4173; VCM_ALLOWED_ORIGINS adds origins). With VCM_TOKEN set,
 *     /api and /ws also need `Authorization: Bearer <token>` or `?token=<token>`.
 *   - POST bodies must be application/json (so a cross-site form or text/plain post is refused) and at
 *     most 1 MiB (the study log: 8 KiB); WebSocket frames at most 1 MiB, each one checked.
 *   - Run ids are checked (RUN_ID) before they name a folder. Errors are `{ error, code }`.
 *   - No CORS headers, ever.
 *
 * Shutdown (shutdown.ts): on SIGINT, SIGTERM or SIGHUP (Ctrl-C, a `node --watch` restart, closing the
 * terminal) every live run ends with run_ended{aborted, reason "shutdown", detail "The server shut down
 * (<signal>)"}, the study log is drained and the panels' sockets close, within VCM_SHUTDOWN_MS (default
 * 5000). New requests get 503 meanwhile. A second Ctrl-C a second or more after the first exits at once.
 */

import { isAbsolute, relative } from "node:path";
import { createApp } from "./app.ts";
import { config, prepareAgentEnvironment } from "./config.ts";
import { demoSessionFactory } from "./demo-agent.ts";
import { exposureProblem, exposures, isSpecificAddress, loopbackPolicy, PANEL_PORTS, urlHost } from "./guard.ts";
import { RunManager } from "./manager.ts";
import { piSessionFactory } from "./session.ts";
import { installShutdown } from "./shutdown.ts";
import { studyLogHandler } from "./study-log.ts";

const exposure = { host: config.host, hosts: config.allowedHosts, origins: config.allowedOrigins, token: config.token };
const problem = exposureProblem(exposure);
if (problem) {
	console.error(`[vcm] not starting: ${problem}`);
	process.exit(1);
}
// the run budget is the total less 1.5 s (app.close keeps 0.5 s, and 1 s for the study log and sockets)
if (!Number.isFinite(config.shutdownMs) || config.shutdownMs < 2000) {
	console.error("[vcm] not starting: VCM_SHUTDOWN_MS must be a number of milliseconds, at least 2000");
	process.exit(1);
}
const exposed = exposures(exposure);
if (exposed.length) console.warn(`[vcm] warning: ${exposed.join("; ")}. Only clients with VCM_TOKEN get in.`);

prepareAgentEnvironment();
const hasApiKey = config.provider !== "openrouter" || !!process.env.OPENROUTER_API_KEY;
if (!hasApiKey) {
	console.warn(
		"[vcm] OPENROUTER_API_KEY is not set: only the scripted demo agent will work. Copy .env.example to .env.",
	);
}

// Each run picks its agent: the configured model, or the scripted demo agent (paced to be watchable).
const manager = new RunManager(config, { model: piSessionFactory(config), scripted: demoSessionFactory(120, 2500) });

const studyLog = studyLogHandler(config.studyDir);
const inRepo = relative(config.repoRoot, config.studyDir);
if (!inRepo.startsWith("..") && !isAbsolute(inRepo)) {
	console.warn(`[vcm] VCM_STUDY_DIR (${config.studyDir}) is inside the repository: keep participant data out of git.`);
}

const policy = loopbackPolicy({
	ports: [config.port, ...PANEL_PORTS],
	hosts: [...config.allowedHosts, ...(isSpecificAddress(config.host) ? [config.host] : [])],
	origins: config.allowedOrigins,
	token: config.token,
});
const app = createApp({
	backend: manager,
	policy,
	info: () => ({
		model: `${config.provider}/${config.model}`,
		hasApiKey,
		pauseAfterPlan: config.pauseAfterPlan,
		mode: "host",
	}),
	studyLog,
});

installShutdown({
	deadlineMs: config.shutdownMs,
	liveRuns: () => manager.liveRuns(),
	shutdown: async (signal) => {
		const report = await app.close(`The server shut down (${signal})`, config.shutdownMs - 500);
		const stopped = report.runs.filter((r) => r.outcome !== "already_ended").length;
		const timedOut = report.runs.filter((r) => r.outcome === "timed_out").length;
		console.log(
			`[vcm] stopped ${stopped} run(s)${timedOut ? ` (${timedOut} timed out)` : ""}, closed in ${(report.ms / 1000).toFixed(1)} s${report.forced ? " (connections forced)" : ""}`,
		);
	},
});

try {
	const address = await app.listen(config.host, config.port);
	const where = exposed.length ? "REACHABLE FROM THE NETWORK, token required" : "this machine only";
	console.log(
		`[vcm] server on http://${urlHost(address.address)}:${address.port} (${where})  model=${config.provider}/${config.model}`,
	);
	console.log(`[vcm] tasks from ${config.tasksDir}; runs in ${config.runsDir}; study logs in ${config.studyDir}`);
} catch (error) {
	const code = (error as NodeJS.ErrnoException).code;
	console.error(
		code === "EADDRINUSE"
			? `[vcm] port ${config.port} is in use (another vcm server?). Stop it, or set VCM_PORT.`
			: `[vcm] cannot listen on ${urlHost(config.host)}:${config.port}: ${error instanceof Error ? error.message : String(error)}`,
	);
	process.exit(1);
}
