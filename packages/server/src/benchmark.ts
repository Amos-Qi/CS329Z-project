/** Run the real module workflow in Harbor's prepared repository, keeping verifier execution in Harbor. */
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_KNOBS, reduceTrace } from "@vcm/protocol";
import { Run } from "./run.ts";
import { buildRunRecord, readStats } from "./run-record.ts";
import type { SessionFactory } from "./session.ts";
import { installShutdown, type ShutdownOptions } from "./shutdown.ts";

export interface BenchmarkOptions {
	workspace: string;
	outputDir: string;
	instruction: string;
	createSession: SessionFactory;
	signal?: AbortSignal;
	/** The model's thinking level, for run_started.settings. */
	thinking?: string;
}

/**
 * The benchmark's protocol: a plan before anything but reads, and the full gate. Independent of the server's
 * environment (a Harbor container has no repo .env), so every benchmark run uses the same rules.
 */
export const BENCHMARK_KNOBS = Object.freeze({ ...DEFAULT_KNOBS, requirePlan: true, gate: "all" as const });

export async function runBenchmark(options: BenchmarkOptions) {
	const workspace = resolve(options.workspace);
	const outputDir = resolve(options.outputDir);
	const inside = relative(workspace, outputDir);
	if (!inside || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside)))
		throw new Error("Benchmark output must be outside the task repository.");
	if (!options.instruction.trim()) throw new Error("Benchmark instruction is empty.");
	options.signal?.throwIfAborted();
	mkdirSync(outputDir, { recursive: true });
	writeFileSync(resolve(outputDir, "instruction.md"), options.instruction);
	const run = await Run.create({
		runId: "harbor-task",
		runDir: outputDir,
		workspace,
		prompt: options.instruction,
		knobs: BENCHMARK_KNOBS,
		settings: { agent: "benchmark", thinking: options.thinking },
		pauseAfterPlan: false,
		task: {
			id: "harbor-task",
			title: "Harbor benchmark task",
			split: "eval",
			source: { type: "local", path: workspace },
			prompt: options.instruction,
			testCommand: "",
			variants: [],
			dir: workspace,
		},
		createSession: options.createSession,
	});
	// An interrupt or the time limit ends the run as the host (no overseer Stop), naming why in run_ended.detail.
	// The shutdown resolves within its budget even when the aborted work hangs, where settled() would wait for it.
	let interrupted: Promise<unknown> | undefined;
	const stop = () => {
		const reason = options.signal?.reason;
		interrupted ??= run.shutdown(reason instanceof Error && reason.message ? reason.message : "Benchmark interrupted");
	};
	options.signal?.addEventListener("abort", stop, { once: true });
	try {
		if (options.signal?.aborted) options.signal.throwIfAborted();
		const ended = new Promise<void>((done) => {
			const off = run.trace.subscribe((event) => {
				if (event.type === "run_ended") {
					off();
					done();
				}
			});
		});
		run.start();
		await ended;
		await (interrupted ?? run.settled());
		const state = reduceTrace(run.trace.events);
		const plan = run.store.currentPlan;
		// the same record endRun wrote to record.json (the output dir is the run dir)
		const record = buildRunRecord(run.trace.events, readStats(outputDir));
		const summary = {
			agent: "vcm",
			thinking: options.thinking,
			status: state.status === "completed" && !plan ? "error" : state.status,
			error: !plan && state.status === "completed" ? "Agent did not produce a module plan." : state.error,
			model: run.model,
			execution: plan?.tree && plan.tree.children.length === 0 && plan.moduleOrder.length === 0 ? "direct" : "modules",
			modules: plan?.moduleOrder.length ?? 0,
			attempts: state.attemptOrder.length,
			completedModules: record.compliance.completedModules,
			verifier: "Harbor evaluates the modified task repository after agent execution.",
			/** Session, planning and repair usage, and their total (record.json's usage block). */
			usage: record.usage,
			protocol: record.protocol,
			wallSeconds: record.wallSeconds,
		};
		writeFileSync(resolve(outputDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
		writeFileSync(resolve(outputDir, "plan.json"), `${JSON.stringify(plan ?? null, null, 2)}\n`);
		const texts = run.trace.events.filter((e) => e.type === "assistant_text");
		writeFileSync(resolve(outputDir, "final.md"), texts.at(-1)?.text ?? "");
		writeFileSync(resolve(outputDir, "solution.patch"), await run.implementationPatch());
		return summary;
	} finally {
		options.signal?.removeEventListener("abort", stop);
		run.dispose();
	}
}

/**
 * benchmark-cli's signals (SIGINT, SIGTERM): the first one aborts the benchmark ("Benchmark interrupted"), which
 * ends the run as the host (run_ended{aborted, reason "shutdown", detail}), and waits for runBenchmark to write its
 * files. Repeats that arrive with it (Harbor or a terminal signalling the whole process group) are ignored; a
 * second Ctrl-C a second or more later, or the deadline, exits at once (130, 1). A clean interrupt does not exit:
 * the CLI prints the summary and ends as usual. Returns a function that removes the handlers.
 */
export function interruptOnSignal(
	abort: AbortController,
	benchmark: () => Promise<unknown> | undefined,
	options: Pick<ShutdownOptions, "proc" | "exit" | "now" | "log"> & { deadlineMs?: number } = {},
): () => void {
	const exit = options.exit ?? ((code: number) => process.exit(code));
	return installShutdown({
		signals: ["SIGINT", "SIGTERM"],
		// Run.shutdown's budget (4 s) plus the summary, plan and patch export
		deadlineMs: options.deadlineMs ?? 15_000,
		shutdown: async () => {
			abort.abort(new Error("Benchmark interrupted"));
			await benchmark()?.catch(() => undefined);
		},
		exit: (code) => {
			if (code !== 0) exit(code);
		},
		...(options.proc && { proc: options.proc }),
		...(options.now && { now: options.now }),
		...(options.log && { log: options.log }),
	});
}
