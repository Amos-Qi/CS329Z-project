/** Container entry point. Receives Harbor's exact instruction file; never loads a repo-local .env. */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runBenchmark } from "./benchmark.ts";
import { config } from "./config.ts";
import { piSessionFactory } from "./session.ts";

const { values } = parseArgs({
	options: {
		instruction: { type: "string" },
		workspace: { type: "string", default: "/testbed" },
		output: { type: "string", default: "/logs/agent/vcm" },
		provider: { type: "string", default: config.provider },
		model: { type: "string" },
		"timeout-seconds": { type: "string", default: "1800" },
	},
});
if (!values.instruction || !values.model) throw new Error("--instruction and --model are required.");
const seconds = Number(values["timeout-seconds"]);
if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout-seconds must be positive.");
const abort = new AbortController();
const stop = () => abort.abort(new Error("Benchmark interrupted"));
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
const timer = setTimeout(() => abort.abort(new Error("Benchmark time limit reached")), seconds * 1000);
try {
	const summary = await runBenchmark({
		workspace: values.workspace,
		outputDir: values.output,
		instruction: readFileSync(values.instruction, "utf8"),
		signal: abort.signal,
		createSession: piSessionFactory({ ...config, provider: values.provider, model: values.model }),
	});
	console.log(JSON.stringify(summary));
	// Harbor must still run its verifier on the produced patch even if our protocol was incomplete.
	// Protocol status is recorded separately from benchmark correctness in summary.json.
} finally {
	clearTimeout(timer);
	process.removeListener("SIGTERM", stop);
	process.removeListener("SIGINT", stop);
}
