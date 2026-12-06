import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function env(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

/** A comma-separated list from the environment: trimmed, empty entries dropped. */
function list(name: string): string[] {
	return (env(name) ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

/** A path from the environment; relative paths are relative to the repo root (not to the cwd of npm -w). */
function envPath(name: string): string | undefined {
	const value = env(name);
	return value ? resolve(repoRoot, value) : undefined;
}

const defaultPythonBin = join(repoRoot, "tasks", ".venv", "bin");

export const config = {
	repoRoot,
	port: Number(env("VCM_PORT") ?? 8787),
	/** Interface to listen on. Default loopback only; another value is the explicit opt-in (see guard.exposureProblem). */
	host: env("VCM_HOST") ?? "127.0.0.1",
	/** Extra hostnames accepted in the Host header (comma-separated), e.g. a LAN name when VCM_HOST is not loopback. */
	allowedHosts: list("VCM_ALLOWED_HOSTS"),
	/** Extra exact origins accepted in Origin (comma-separated), e.g. http://localhost:3000 for a panel on another port. */
	allowedOrigins: list("VCM_ALLOWED_ORIGINS"),
	/** Shared secret for /api and /ws. Unset in normal host mode. Required when anything is reachable beyond loopback. */
	token: env("VCM_TOKEN"),
	/** Total time a SIGINT/SIGTERM shutdown may take before the process exits anyway (H-shutdown). */
	shutdownMs: Number(env("VCM_SHUTDOWN_MS") ?? 5000),
	provider: env("VCM_PROVIDER") ?? "openrouter",
	model: env("VCM_MODEL") ?? "anthropic/claude-sonnet-5.5",
	thinkingLevel: (env("VCM_THINKING") ?? "medium") as "off" | "minimal" | "low" | "medium" | "high",
	runsDir: envPath("VCM_RUNS_DIR") ?? join(repoRoot, "runs"),
	tasksDir: envPath("VCM_TASKS_DIR") ?? join(repoRoot, "tasks"),
	/** Study-mode logs, one `<pid>.jsonl` per participant: outside the repository, so participant data never lands in git. */
	studyDir: envPath("VCM_STUDY_DIR") ?? join(homedir(), "vcm-study-logs"),
	/** Prepended to PATH so the agent's bash tool finds python/pytest for the task repos. */
	pythonBin: envPath("VCM_PYTHON_BIN") ?? (existsSync(defaultPythonBin) ? defaultPythonBin : undefined),
	/** Pause automatically after the agent's first plan, so the overseer can review it. */
	pauseAfterPlan: env("VCM_PAUSE_AFTER_PLAN") === "1",
	/** After planning, require an active module for work tools. Set VCM_GATE_EDITS=0 for diagnostic capture only. */
	gateEdits: env("VCM_GATE_EDITS") !== "0",
};

export type Config = typeof config;

/**
 * The agent's commands inherit this process's environment: put the task's python/pytest on PATH and
 * turn off terminal colours (dev tools such as concurrently set FORCE_COLOR), so tool output stays plain.
 */
export function prepareAgentEnvironment(): void {
	if (config.pythonBin) process.env.PATH = `${config.pythonBin}${delimiter}${process.env.PATH ?? ""}`;
	delete process.env.FORCE_COLOR;
	process.env.NO_COLOR = "1";
	process.env.PY_COLORS = "0";
}
