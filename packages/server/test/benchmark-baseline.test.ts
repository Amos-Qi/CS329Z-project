import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { createFauxSession } from "@vcm/extension/testing";
import { afterEach, expect, it } from "vitest";
import type { BenchmarkOptions } from "../src/benchmark.ts";
import { runBaselineBenchmark } from "../src/benchmark-baseline.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function paths() {
	const root = mkdtempSync(join(tmpdir(), "pi-baseline-"));
	roots.push(root);
	const workspace = join(root, "repository");
	mkdirSync(workspace);
	return { workspace, outputDir: join(root, "logs") };
}

it("implements the exact instruction without a module plan, exporting patch and session usage", async () => {
	const dirs = paths();
	const instruction = "Implement the feature.\nPreserve this exact instruction.\n";
	const summary = await runBaselineBenchmark({
		...dirs,
		instruction,
		thinking: "low",
		createSession: async ({ extension, workspace: cwd, agentDir, sessionDir }) => {
			const { session } = await createFauxSession(
				extension,
				[
					fauxAssistantMessage(fauxToolCall("write", { path: "feature.py", content: "answer = 42\n" }), {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage(fauxText("Implemented the feature.")),
				],
				{ cwd, agentDir, sessionDir },
			);
			expect(session.systemPrompt).not.toContain("plan_modules");
			expect(session.getActiveToolNames()).not.toContain("start_module");
			return { session, model: "faux/faux-1" };
		},
	});
	expect(summary).toMatchObject({ agent: "baseline", status: "completed", modules: 0, protocol: null });
	expect(summary.usage.planning.calls).toBe(0);
	expect(summary.usage.total).toEqual(summary.usage.session);
	expect(readFileSync(join(dirs.workspace, "feature.py"), "utf8")).toBe("answer = 42\n");
	expect(readFileSync(join(dirs.outputDir, "solution.patch"), "utf8")).toContain("+answer = 42");
	expect(readFileSync(join(dirs.outputDir, "instruction.md"), "utf8")).toBe(instruction);
	expect(readFileSync(join(dirs.outputDir, "raw.jsonl"), "utf8")).toContain("tool_execution_end");
	expect(readFileSync(join(dirs.outputDir, "final.md"), "utf8")).toBe("Implemented the feature.");
	expect(existsSync(join(dirs.outputDir, "plan.json"))).toBe(false);
});

it("records model failures without claiming completion or preventing patch export", async () => {
	const dirs = paths();
	const summary = await runBaselineBenchmark({
		...dirs,
		instruction: "Fix it",
		createSession: async ({ extension, workspace: cwd, agentDir, sessionDir }) => {
			const { session } = await createFauxSession(
				extension,
				[fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider failed" })],
				{ cwd, agentDir, sessionDir },
			);
			return { session, model: "faux/faux-1" };
		},
	});
	expect(summary).toMatchObject({ status: "error", error: "Provider failed" });
	expect(existsSync(join(dirs.outputDir, "solution.patch"))).toBe(true);
});

it("records a time limit and exports partial work when the session is interrupted", async () => {
	const dirs = paths();
	const abort = new AbortController();
	const summary = await runBaselineBenchmark({
		...dirs,
		instruction: "Fix it",
		signal: abort.signal,
		createSession: async () => {
			return {
				model: "fake/model",
				session: {
					subscribe: () => () => {},
					prompt: () => {
						abort.abort(new Error("Benchmark time limit reached"));
						return new Promise<void>(() => {});
					},
					abort: async () => {},
					getSessionStats: () => ({ tokens: {}, cost: 0 }),
					dispose: () => {},
				} as unknown as Awaited<ReturnType<BenchmarkOptions["createSession"]>>["session"],
			};
		},
	});
	expect(summary.status).toBe("aborted");
	expect(summary.error).toContain("time limit");
	expect(existsSync(join(dirs.outputDir, "solution.patch"))).toBe(true);
});
