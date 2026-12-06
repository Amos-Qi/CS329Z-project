import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ProtocolKnobs, resolveKnobs } from "@vcm/protocol";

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

/** The environment variable of each knob the server reads (the others keep their DEFAULT_KNOBS value). */
const KNOB_ENV = {
	maxDepth: "VCM_PLAN_MAX_DEPTH",
	maxNodes: "VCM_PLAN_MAX_NODES",
	maxDraftModules: "VCM_PLAN_MAX_DRAFTS",
	gate: "VCM_GATE",
	prePlanCalls: "VCM_PREPLAN_CALLS",
	prePlanPolicy: "VCM_PREPLAN_POLICY",
	planNodeRetries: "VCM_PLAN_RETRIES",
	requireCriteria: "VCM_REQUIRE_CRITERIA",
	requireEvidence: "VCM_REQUIRE_EVIDENCE",
	finishRejectLimit: "VCM_FINISH_REJECT_LIMIT",
} as const satisfies Partial<Record<keyof ProtocolKnobs, string>>;

const INTEGER_KNOBS = new Set<keyof ProtocolKnobs>([
	"maxDepth",
	"maxNodes",
	"maxDraftModules",
	"prePlanCalls",
	"planNodeRetries",
	"finishRejectLimit",
]);

/** Boolean knobs: "1" or "true" is true, "0" or "false" is false (case ignored). */
const BOOLEAN_KNOBS = new Set<keyof ProtocolKnobs>(["requireCriteria", "requireEvidence"]);
const BOOLEAN_WORDS = new Map([
	["1", true],
	["true", true],
	["0", false],
	["false", false],
]);

/**
 * The protocol knobs from the environment, over DEFAULT_KNOBS (the production defaults: gate "all", 2 calls
 * before a plan, limits 8 / 200 / 200, 1 retry per planner node, criteria and evidence required, 2 rejected
 * finishes before one is accepted with warnings). An unset or empty variable keeps the default;
 * VCM_GATE unset with VCM_GATE_EDITS=0 gives gate "off" (the older opt-out). Pure. An invalid value throws an
 * Error naming the variable, so a recording is never made under a silently defaulted knob.
 */
export function readProtocolKnobs(source: NodeJS.ProcessEnv): ProtocolKnobs {
	const partial: Record<string, unknown> = {};
	for (const [knob, name] of Object.entries(KNOB_ENV) as [keyof typeof KNOB_ENV, string][]) {
		const raw = source[name]?.trim();
		if (!raw) continue;
		const integer = INTEGER_KNOBS.has(knob);
		if (integer && !/^[+-]?\d+$/.test(raw))
			throw new Error(`Invalid ${name}=${JSON.stringify(raw)}: expected an integer`);
		const boolean = BOOLEAN_KNOBS.has(knob);
		const word = BOOLEAN_WORDS.get(raw.toLowerCase());
		if (boolean && word === undefined)
			throw new Error(`Invalid ${name}=${JSON.stringify(raw)}: expected 1, 0, true or false`);
		const value = integer ? Number(raw) : boolean ? word : raw;
		try {
			resolveKnobs({ [knob]: value });
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			throw new Error(`Invalid ${name}=${JSON.stringify(raw)}: ${why}`);
		}
		partial[knob] = value;
	}
	if (partial.gate === undefined && source.VCM_GATE_EDITS?.trim() === "0") partial.gate = "off";
	return resolveKnobs(partial as Partial<ProtocolKnobs>);
}

/** The longest delay setTimeout keeps (2^31 - 1 ms); Node fires a longer one after 1 ms. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Why a VCM_SHUTDOWN_MS value cannot be used, or undefined: the run budget is the total less 1.5 s (app.close
 * keeps 0.5 s, and 1 s for the study log and sockets), and the deadline is a setTimeout.
 */
export function shutdownMsProblem(ms: number): string | undefined {
	if (Number.isFinite(ms) && ms >= 2000 && ms <= MAX_TIMEOUT_MS) return undefined;
	return `VCM_SHUTDOWN_MS must be a number of milliseconds, from 2000 to ${MAX_TIMEOUT_MS}`;
}

/**
 * The git HEAD of the code in `cwd` and whether tracked files differ from it. Both are absent outside a git
 * checkout (e.g. a Harbor container) or before the first commit; `dirty` alone is absent when git status fails.
 */
export function readCodeVersion(cwd: string): { sha?: string; dirty?: boolean } {
	const git = (args: string[]) =>
		execFileSync("git", ["--no-optional-locks", ...args], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 10_000,
		});
	let sha: string;
	try {
		sha = git(["rev-parse", "HEAD"]).trim();
	} catch {
		return {};
	}
	if (!/^[0-9a-f]{40,64}$/.test(sha)) return {};
	try {
		return { sha, dirty: git(["status", "--porcelain", "--untracked-files=no"]).trim() !== "" };
	} catch {
		return { sha };
	}
}

let codeVersionMemo: { sha?: string; dirty?: boolean } | undefined;

/** readCodeVersion of the repository this server runs from, computed once per process (two git calls). */
export function codeVersion(): { sha?: string; dirty?: boolean } {
	codeVersionMemo ??= Object.freeze(readCodeVersion(repoRoot));
	return codeVersionMemo;
}

const knobs = readProtocolKnobs(process.env);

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
	/**
	 * The protocol knobs runs use (VCM_PLAN_MAX_DEPTH, VCM_PLAN_MAX_NODES, VCM_PLAN_MAX_DRAFTS, VCM_GATE,
	 * VCM_PREPLAN_CALLS, VCM_PREPLAN_POLICY, VCM_PLAN_RETRIES, VCM_REQUIRE_CRITERIA, VCM_REQUIRE_EVIDENCE,
	 * VCM_FINISH_REJECT_LIMIT).
	 */
	knobs,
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
