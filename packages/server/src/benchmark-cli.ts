/** Container entry point. Receives Harbor's exact instruction file; never loads a repo-local .env. */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { interruptOnSignal, runBenchmark } from "./benchmark.ts";
import { runBaselineBenchmark } from "./benchmark-baseline.ts";
import { config } from "./config.ts";
import { piSessionFactory } from "./session.ts";

const { values } = parseArgs({
	options: {
		instruction: { type: "string" },
		workspace: { type: "string", default: "/testbed" },
		output: { type: "string", default: "/logs/agent/vcm" },
		provider: { type: "string", default: config.provider },
		model: { type: "string" },
		agent: { type: "string", default: "vcm" },
		thinking: { type: "string", default: config.thinkingLevel },
		"timeout-seconds": { type: "string", default: "1800" },
	},
});
if (!values.instruction || !values.model) throw new Error("--instruction and --model are required.");
if (values.agent !== "vcm" && values.agent !== "baseline") throw new Error("--agent must be vcm or baseline.");
if (!["off", "minimal", "low", "medium", "high"].includes(values.thinking)) throw new Error("Invalid --thinking.");
const thinkingLevel = values.thinking as typeof config.thinkingLevel;
const seconds = Number(values["timeout-seconds"]);
if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout-seconds must be positive.");
const abort = new AbortController();
let benchmark: Promise<unknown> | undefined;
// SIGINT/SIGTERM abort the benchmark once ("Benchmark interrupted"); a repeat sent with it is ignored, so it cannot
// kill the process before run_ended and the summary are written (interruptOnSignal)
const uninstall = interruptOnSignal(abort, () => benchmark);
const timer = setTimeout(() => abort.abort(new Error("Benchmark time limit reached")), seconds * 1000);
try {
	const run = values.agent === "baseline" ? runBaselineBenchmark : runBenchmark;
	benchmark = run({
		workspace: values.workspace,
		outputDir: values.output,
		instruction: readFileSync(values.instruction, "utf8"),
		signal: abort.signal,
		thinking: thinkingLevel,
		createSession: piSessionFactory(
			{ ...config, provider: values.provider, model: values.model, thinkingLevel },
			values.agent !== "baseline",
		),
	});
	const summary = await benchmark;
	console.log(JSON.stringify(summary));
	// Harbor must still run its verifier on the produced patch even if our protocol was incomplete.
	// Protocol status is recorded separately from benchmark correctness in summary.json.
} finally {
	clearTimeout(timer);
	uninstall();
}
