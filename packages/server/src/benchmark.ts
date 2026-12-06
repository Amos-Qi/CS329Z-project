/** Run the real module workflow in Harbor's prepared repository, keeping verifier execution in Harbor. */
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { reduceTrace } from "@vcm/protocol";
import { Run } from "./run.ts";
import type { SessionFactory } from "./session.ts";

export interface BenchmarkOptions {
	workspace: string;
	outputDir: string;
	instruction: string;
	createSession: SessionFactory;
	signal?: AbortSignal;
}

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
		requirePlan: true,
		gateEdits: true,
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
		const summary = {
			status: state.status === "completed" && !plan ? "error" : state.status,
			error: !plan && state.status === "completed" ? "Agent did not produce a module plan." : state.error,
			model: run.model,
			modules: plan?.moduleOrder.length ?? 0,
			attempts: state.attemptOrder.length,
			completedModules:
				plan?.moduleOrder.filter(
					(id) =>
						state.attemptOrder
							.map((key) => state.attempts[key])
							.filter(
								(attempt) =>
									attempt?.moduleId === id && attempt.status !== "invalidated" && attempt.status !== "abandoned",
							)
							.at(-1)?.status === "completed",
				).length ?? 0,
			verifier: "Harbor evaluates the modified task repository after agent execution.",
			usageScope: "stats.json contains execution-session usage; planning calls are not included.",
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
