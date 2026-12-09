import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { createFauxSession } from "@vcm/extension/testing";
import { DEFAULT_KNOBS, PROTOCOL_VERSION } from "@vcm/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BENCHMARK_KNOBS, interruptOnSignal, runBenchmark } from "../src/benchmark.ts";
import type { RunRecord } from "../src/run-record.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const call = (name: string, args: object) =>
	fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]), { stopReason: "toolUse" });

/**
 * A completed finish_module with one result and its evidence (protocol 2.2 rejects a completed finish without
 * evidence). A single-criterion module matches the result by position, so it needs no criterion text.
 */
function done(id: string, summary: string, evidence = "checked by the fixture") {
	return call("finish_module", {
		id,
		status: "completed",
		summary,
		validation: [{ criterion: `${id} is done`, met: true, evidence }],
	});
}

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
		thinking: "low",
		createSession: async ({ extension, workspace: cwd, agentDir, sessionDir }) => {
			const faux = await createFauxSession(
				extension,
				[
					call("write", { path: "bypass.txt", content: "must be blocked before planning" }),
					call("plan_modules", { goal: instruction, rationale: "One focused fix" }),
					call("start_module", { id: "M1" }),
					call("write", { path: "original.txt", content: "fixed\n" }),
					done("M1", "Fixed regression"),
					call("start_module", { id: "M2" }),
					call("write", { path: "new.txt", content: "new output\n" }),
					done("M2", "Added output"),
					fauxAssistantMessage(fauxText("Implemented and verified the fix.")),
				],
				{
					cwd,
					agentDir,
					sessionDir,
					planDecisions: [
						{
							splittable: true,
							children: ["Fix regression", "Add output"].map((goal) => ({
								goal,
								description: goal,
								input: [],
								output: [goal],
							})),
						},
						{ splittable: false, validation: ["Original file is fixed"] },
						{ splittable: false, validation: ["New file exists"] },
					],
				},
			);
			return { session: faux.session, model: "faux/faux-1" };
		},
	});
	expect(summary).toMatchObject({ status: "completed", modules: 2, completedModules: 2 });
	expect(readFileSync(join(workspace, "original.txt"), "utf8")).toBe("fixed\n");
	expect(existsSync(join(workspace, "bypass.txt"))).toBe(false);
	expect(existsSync(join(outputDir, "workspace"))).toBe(false);
	expect(readFileSync(join(outputDir, "instruction.md"), "utf8")).toBe(instruction);
	const events = readFileSync(join(outputDir, "trace.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(events[0].prompt).toBe(instruction);
	// the benchmark's own protocol, whatever the environment: a plan before anything but reads, the full gate
	expect(events[0].run.protocol).toMatchObject({ version: PROTOCOL_VERSION, knobs: BENCHMARK_KNOBS });
	expect(events[0].run.protocol.knobs).toEqual({ ...DEFAULT_KNOBS, requirePlan: true, gate: "all" });
	expect(events[0].run.settings).toEqual({
		agent: "benchmark",
		arm: "modules",
		thinking: "low",
		pauseAfterPlan: false,
	});
	// the write before the plan was refused, and recorded as such
	expect(events.filter((event) => event.type === "action_started" && event.action.blocked)).toMatchObject([
		{ action: { tool: "write", blocked: "plan_first" } },
	]);
	expect(events.find((event) => event.type === "plan_version").plan.tree.goal).toBe(instruction);
	expect(readFileSync(join(outputDir, "final.md"), "utf8")).toContain("Implemented and verified");
	const patch = readFileSync(join(outputDir, "solution.patch"), "utf8");
	expect(patch).toContain("new.txt");
	expect(patch).toContain("original.txt");
	execFileSync("git", ["-C", workspace, "apply", "--check", "--reverse", join(outputDir, "solution.patch")]);
	expect(execFileSync("git", ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8" })).toBe(head);

	// usage now covers the planner too (the root goal, assessed as a leaf: one call), and the record is in the run dir
	const written = JSON.parse(readFileSync(join(outputDir, "summary.json"), "utf8"));
	expect(written).toEqual(summary);
	expect(written).not.toHaveProperty("usageScope");
	expect(written.usage.planning).toMatchObject({ calls: 3, cost: 0 });
	expect(written.usage.repair).toMatchObject({ calls: 0 });
	expect(written.usage.session).toMatchObject({ cost: expect.any(Number) });
	expect(written.protocol).toMatchObject({ version: PROTOCOL_VERSION, knobs: BENCHMARK_KNOBS });
	expect(written.wallSeconds).toBeGreaterThan(0);
	const record: RunRecord = JSON.parse(readFileSync(join(outputDir, "record.json"), "utf8"));
	expect(record).toMatchObject({
		runId: "harbor-task",
		agent: "benchmark",
		thinking: "low",
		status: "completed",
		usage: written.usage,
		compliance: { modules: 2, completedModules: 2, blockedCalls: 1, plannings: 1, planningCalls: 3 },
	});
});

it("implements an unsplit root directly and exports a completed benchmark with no module attempts", async () => {
	const root = mkdtempSync(join(tmpdir(), "vcm-direct-benchmark-"));
	roots.push(root);
	const workspace = join(root, "repository");
	execFileSync("git", ["init", "--quiet", workspace]);
	const outputDir = join(root, "logs");
	const summary = await runBenchmark({
		workspace,
		outputDir,
		instruction: "Write the answer",
		createSession: async ({ extension, workspace: cwd, agentDir, sessionDir }) => {
			const { session } = await createFauxSession(
				extension,
				[
					call("plan_modules", { goal: "Write the answer", rationale: "Unsplittable" }),
					call("write", { path: "answer.txt", content: "42\n" }),
					fauxAssistantMessage(fauxText("Done.")),
				],
				{ cwd, agentDir, sessionDir },
			);
			return { session, model: "faux/faux-1" };
		},
	});
	expect(summary).toMatchObject({ status: "completed", execution: "direct", modules: 0, attempts: 0 });
	const plan = JSON.parse(readFileSync(join(outputDir, "plan.json"), "utf8"));
	expect(plan.moduleOrder).toEqual([]);
	expect(plan.tree).toMatchObject({ id: "root", children: [] });
	expect(plan.tree.moduleId).toBeUndefined();
	expect(readFileSync(join(workspace, "answer.txt"), "utf8")).toBe("42\n");
	expect(readFileSync(join(outputDir, "solution.patch"), "utf8")).toContain("+42");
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

describe("benchmark-cli's signals (interruptOnSignal)", () => {
	/** An EventEmitter for process, a spy for exit, a settable clock. */
	function setup(deadlineMs = 15_000) {
		const proc = new EventEmitter();
		const exit = vi.fn<(code: number) => void>();
		const lines: string[] = [];
		const log = {
			log: (s: string) => lines.push(s),
			warn: (s: string) => lines.push(s),
			error: (s: string) => lines.push(s),
		};
		const clock = { now: 0 };
		const abort = new AbortController();
		let finish!: () => void;
		const benchmark = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const uninstall = interruptOnSignal(abort, () => benchmark, {
			proc,
			exit,
			now: () => clock.now,
			log,
			deadlineMs,
		});
		return { proc, exit, lines, clock, abort, finish, uninstall };
	}
	afterEach(() => {
		vi.useRealTimers();
	});

	it("aborts the benchmark once on the first signal, ignores the repeats sent with it, and does not exit when it ends", async () => {
		vi.useFakeTimers();
		const { proc, exit, lines, clock, abort, finish, uninstall } = setup();
		proc.emit("SIGTERM");
		expect(abort.signal.aborted).toBe(true);
		expect((abort.signal.reason as Error).message).toBe("Benchmark interrupted");
		const reason = abort.signal.reason;
		// Harbor or a terminal signalling the whole process group: the same signal again, and the other one
		clock.now = 50;
		proc.emit("SIGTERM");
		proc.emit("SIGINT");
		expect(abort.signal.reason).toBe(reason);
		expect(lines).toEqual([
			expect.stringContaining("SIGTERM: shutting down"),
			expect.stringContaining("already shutting down"),
		]);
		// runBenchmark writes run_ended and its files, then resolves: the CLI goes on to print the summary
		finish();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(exit).not.toHaveBeenCalled();
		uninstall();
		expect(proc.listenerCount("SIGINT") + proc.listenerCount("SIGTERM")).toBe(0);
	});

	it("exits 130 on a second Ctrl-C a second later, and 1 at the deadline", async () => {
		vi.useFakeTimers();
		const forced = setup();
		forced.proc.emit("SIGINT");
		forced.clock.now = 1500;
		forced.proc.emit("SIGINT");
		expect(forced.exit).toHaveBeenCalledWith(130);
		forced.uninstall();

		const overdue = setup(2000);
		overdue.proc.emit("SIGINT");
		await vi.advanceTimersByTimeAsync(1999);
		expect(overdue.exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(overdue.exit).toHaveBeenCalledWith(1);
		overdue.uninstall();
	});
});
