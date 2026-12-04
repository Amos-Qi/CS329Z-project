import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { createFauxSession } from "@vcm/extension/testing";
import { afterEach, expect, it } from "vitest";
import { runBenchmark } from "../src/benchmark.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const call = (name: string, args: object) =>
	fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]), { stopReason: "toolUse" });

it("passes the exact benchmark prompt, plans and implements in place, and exports a usable patch", async () => {
	const root = mkdtempSync(join(tmpdir(), "vcm-benchmark-"));
	roots.push(root);
	const workspace = join(root, "repository");
	execFileSync("git", ["init", "--quiet", workspace]);
	writeFileSync(join(workspace, "original.txt"), "old\n");
	execFileSync("git", ["-C", workspace, "add", "."]);
	execFileSync("git", [
		"-C",
		workspace,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--quiet",
		"-m",
		"baseline",
	]);
	const head = execFileSync("git", ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8" });
	const instruction = "Fix the reported regression.\nKeep this instruction exact.\n";
	const outputDir = join(root, "logs");
	const summary = await runBenchmark({
		workspace,
		outputDir,
		instruction,
		createSession: async ({ extension, workspace: cwd, agentDir, sessionDir }) => {
			const faux = await createFauxSession(
				extension,
				[
					call("write", { path: "bypass.txt", content: "must be blocked before planning" }),
					call("plan_modules", { goal: instruction, rationale: "One focused fix" }),
					call("start_module", { id: "M1" }),
					call("write", { path: "original.txt", content: "fixed\n" }),
					call("write", { path: "new.txt", content: "new output\n" }),
					call("finish_module", { id: "M1", status: "completed", summary: "Fixed regression" }),
					fauxAssistantMessage(fauxText("Implemented and verified the fix.")),
				],
				{ cwd, agentDir, sessionDir },
			);
			return { session: faux.session, model: "faux/faux-1" };
		},
	});
	expect(summary).toMatchObject({ status: "completed", modules: 1, completedModules: 1 });
	expect(readFileSync(join(workspace, "original.txt"), "utf8")).toBe("fixed\n");
	expect(existsSync(join(workspace, "bypass.txt"))).toBe(false);
	expect(existsSync(join(outputDir, "workspace"))).toBe(false);
	expect(readFileSync(join(outputDir, "instruction.md"), "utf8")).toBe(instruction);
	const events = readFileSync(join(outputDir, "trace.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(events[0].prompt).toBe(instruction);
	expect(events.find((event) => event.type === "plan_version").plan.tree.goal).toBe(instruction);
	expect(readFileSync(join(outputDir, "final.md"), "utf8")).toContain("Implemented and verified");
	const patch = readFileSync(join(outputDir, "solution.patch"), "utf8");
	expect(patch).toContain("new.txt");
	expect(patch).toContain("original.txt");
	execFileSync("git", ["-C", workspace, "apply", "--check", "--reverse", join(outputDir, "solution.patch")]);
	expect(execFileSync("git", ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8" })).toBe(head);
});

it("rejects outputs inside the task repository before creating a session", async () => {
	await expect(
		runBenchmark({
			workspace: "/tmp/task",
			outputDir: "/tmp/task/logs",
			instruction: "Fix bug",
			createSession: async () => {
				throw new Error("must not run");
			},
		}),
	).rejects.toThrow("outside");
});
