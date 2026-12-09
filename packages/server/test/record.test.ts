/**
 * record.ts interrupted by a Ctrl-C, as a real process (the scripted agent, no network): the record is still
 * printed, alone on stdout, and the process then dies by the signal, so a shell loop of recordings stops instead
 * of starting the next run.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const RECORD = join(import.meta.dirname, "..", "src", "record.ts");

/** Whether a run under `runsDir` has a plan in its trace (the shutdown handlers are installed by then). */
function planned(runsDir: string): boolean {
	for (const runId of existsSync(runsDir) ? readdirSync(runsDir) : []) {
		const trace = join(runsDir, runId, "trace.jsonl");
		if (existsSync(trace) && readFileSync(trace, "utf8").includes('"plan_version"')) return true;
	}
	return false;
}

describe("record.ts on a Ctrl-C", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
	});

	it("prints only the record on stdout, then dies by SIGINT", async () => {
		const root = mkdtempSync(join(tmpdir(), "vcm-record-"));
		dirs.push(root);
		const runsDir = join(root, "runs");
		const child = spawn(process.execPath, [RECORD, "--agent", "scripted", "--json"], {
			// no python: the recording is not graded
			env: { ...process.env, VCM_RUNS_DIR: runsDir, VCM_PYTHON_BIN: root },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
			child.on("exit", (code, signal) => resolve({ code, signal })),
		);
		// Native Node loads the SDK from disk in this child; cold WSL imports can exceed 20 seconds.
		const deadline = Date.now() + 60_000;
		while (!planned(runsDir) && Date.now() < deadline && child.exitCode === null)
			await new Promise((resolve) => setTimeout(resolve, 50));
		child.kill("SIGINT");
		const { code, signal } = await exited;

		expect({ code, signal }).toEqual({ code: null, signal: "SIGINT" });
		const lines = stdout.trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] as string)).toMatchObject({ status: "aborted" });
		expect(stderr).toContain("[vcm] SIGINT: shutting down");
	}, 75_000);
});
