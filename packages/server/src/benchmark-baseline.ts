/** Pi's normal coding loop: no VCM prompt, planner, module tools, gates, or completion rules. */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BenchmarkOptions } from "./benchmark.ts";
import { Checkpointer } from "./checkpointer.ts";
import { sessionUsage } from "./run-record.ts";

export async function runBaselineBenchmark(options: BenchmarkOptions) {
	const workspace = resolve(options.workspace);
	const outputDir = resolve(options.outputDir);
	const inside = relative(workspace, outputDir);
	if (!inside || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside)))
		throw new Error("Benchmark output must be outside the task repository.");
	if (!options.instruction.trim()) throw new Error("Benchmark instruction is empty.");
	options.signal?.throwIfAborted();
	mkdirSync(outputDir, { recursive: true });
	const save = (name: string, data: unknown) =>
		writeFileSync(join(outputDir, name), `${JSON.stringify(data, null, 2)}\n`);
	writeFileSync(join(outputDir, "instruction.md"), options.instruction);
	writeFileSync(join(outputDir, "raw.jsonl"), "");
	const started = Date.now();
	const snapshots = new Checkpointer(join(outputDir, "snapshots.git"), workspace, { ownsWorkspace: false });
	const initial = await snapshots.init();
	const { session, model } = await options.createSession({
		taskId: "harbor-task",
		workspace,
		agentDir: join(outputDir, ".pi-agent"),
		sessionDir: join(outputDir, "session"),
		// No-op for injected test factories; the production baseline factory loads no extensions.
		extension: () => {},
	});
	let final = "";
	let error: string | undefined;
	const unsubscribe = session.subscribe((event) => {
		appendFileSync(join(outputDir, "raw.jsonl"), `${JSON.stringify(event)}\n`);
		if (event.type === "message_end" && event.message.role === "assistant") {
			final = event.message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			if (event.message.stopReason === "error" || event.message.stopReason === "aborted")
				error = event.message.errorMessage || event.message.stopReason;
		}
	});
	let interrupted: (() => void) | undefined;
	const stopped = new Promise<void>((done) => {
		interrupted = done;
	});
	const abort = () => {
		void session
			.abort()
			.catch(() => undefined)
			.finally(interrupted);
		// Bound shutdown even if a tool ignores cancellation, as in the VCM runner.
		void delay(4000, undefined, { ref: false }).then(interrupted);
	};
	options.signal?.addEventListener("abort", abort, { once: true });
	try {
		if (options.signal?.aborted) {
			abort();
			await stopped;
		} else await Promise.race([session.prompt(options.instruction), stopped]);
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause);
	} finally {
		options.signal?.removeEventListener("abort", abort);
	}
	try {
		const stats = session.getSessionStats();
		const usage = sessionUsage(stats);
		const zero = { calls: 0, cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const summary = {
			agent: "baseline",
			status: options.signal?.aborted ? "aborted" : error ? "error" : "completed",
			error: options.signal?.aborted ? String(options.signal.reason) : error,
			model,
			execution: "direct",
			thinking: options.thinking,
			modules: 0,
			attempts: 0,
			completedModules: 0,
			protocol: null,
			usage: { session: usage, planning: zero, repair: zero, total: usage, planningShare: 0 },
			wallSeconds: (Date.now() - started) / 1000,
			verifier: "Harbor evaluates the modified task repository after agent execution.",
		};
		save("stats.json", stats);
		save("summary.json", summary);
		writeFileSync(join(outputDir, "final.md"), final);
		const end = await snapshots.snapshot("implementation-result");
		writeFileSync(join(outputDir, "solution.patch"), await snapshots.patch(initial, end));
		return summary;
	} finally {
		unsubscribe();
		session.dispose();
	}
}
