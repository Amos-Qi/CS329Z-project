/**
 * Records one run into runs/ without the UI, then prints protocol compliance (docs/design.md §3),
 * flags, cost and the grade. Use it for the model bake-off (docs/milestone.md) and to make traces
 * for replay.
 *
 *   npm run record -- [--task <id>] [--variant <id>] [--agent model|scripted] [--model <openrouter id>] [--suite <name>] [--json]
 *   npm run demo:record [-- --variant misleading-doc]      the scripted agent (no API key)
 *
 * The protocol knobs come from the environment (VCM_GATE, VCM_PLAN_*, VCM_PREPLAN_*; config.ts). The run's
 * record (run-record.ts) is in runs/<id>/record.json; this adds the grade to it, prints it (--json: as one
 * line of JSON), and with --suite appends it to results/<suite>.jsonl.
 *
 * Ctrl-C (or SIGTERM) while the run is going ends it as the host (Run.shutdown): run_ended{aborted,
 * reason "shutdown", detail "Recording interrupted (SIGINT)"}, and the record is still printed; then the
 * process dies by that signal, as an uncaught Ctrl-C would, so a shell loop or an `&&` chain of recordings
 * stops. The duplicate SIGINT npm forwards right after the terminal's is ignored; a second Ctrl-C a second
 * or more later kills it at once (by SIGINT). Its messages go to stderr: with --json, stdout is the record.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { parseArgs, promisify } from "node:util";
import { config, prepareAgentEnvironment } from "./config.ts";
import { DEMO_TASK, demoSessionFactory } from "./demo-agent.ts";
import { RunManager } from "./manager.ts";
import {
	appendToSuite,
	buildRunRecord,
	costLine,
	type Grade,
	isSuiteName,
	parseGrade,
	RECORD_FILE,
	readStats,
	writeRecordFile,
} from "./run-record.ts";
import { piSessionFactory } from "./session.ts";
import { EXIT_FORCED, installShutdown } from "./shutdown.ts";

const { values } = parseArgs({
	options: {
		task: { type: "string", default: DEMO_TASK },
		variant: { type: "string" },
		agent: { type: "string", default: "model" },
		model: { type: "string" },
		suite: { type: "string" },
		json: { type: "boolean", default: false },
	},
});
// before the run, so a bad name never costs a run
if (values.suite !== undefined && !isSuiteName(values.suite))
	throw new Error(`--suite ${JSON.stringify(values.suite)}: use letters, digits, '.', '_' and '-' (a file name)`);
prepareAgentEnvironment();

const agent = values.agent === "scripted" ? "scripted" : "model";
const runConfig = { ...config, model: values.model ?? config.model };
const manager = new RunManager(runConfig, { model: piSessionFactory(runConfig), scripted: demoSessionFactory(2000) });
const run = await manager.startRun({ taskId: values.task, variant: values.variant, agent, pauseAfterPlan: false });
// The first Ctrl-C ends the run, and the record is still printed: a clean interrupt does not exit, a forced
// (second Ctrl-C) or overdue one does. Under `npm run`, npm forwards the terminal's SIGINT, so the process
// gets it twice within milliseconds; installShutdown ignores such repeats. The shutdown resolves within its
// budget even when the aborted work hangs, where settled() would wait for it.
let interrupted: Promise<unknown> | undefined;
/** The signal that ended the run: the process dies by it once the record is out (an exit code, even 130, would let a shell loop go on). */
let caught: NodeJS.Signals | undefined;
const uninstall = installShutdown({
	signals: ["SIGINT", "SIGTERM"],
	deadlineMs: 10_000,
	// stdout holds only the record (--json)
	log: { log: console.error, warn: console.warn, error: console.error },
	shutdown: async (signal) => {
		caught = signal;
		interrupted = run.shutdown(`Recording interrupted (${signal})`);
		await interrupted;
	},
	exit: (code) => {
		if (code !== 0) dieBy(code === EXIT_FORCED ? "SIGINT" : (caught ?? "SIGTERM"));
	},
});
/** Ends the process by `signal`, as if nothing had caught it. */
function dieBy(signal: NodeJS.Signals): void {
	uninstall();
	process.kill(process.pid, signal);
	// the signal is handled on a later turn of the event loop, which must not run dry before then
	setTimeout(() => process.exit(128 + (constants.signals[signal] ?? 0)), 1000);
}
await new Promise<void>((resolve) => {
	const off = run.trace.subscribe((event) => {
		if (event.type === "run_ended") {
			off();
			resolve();
		}
	});
});
await (interrupted ?? run.settled());
// grading and printing are not the run: a Ctrl-C from here on kills the process as usual
uninstall();
run.dispose();

const runDir = join(config.runsDir, run.runId);

// absent: no grader (no python, or not a task folder); null: the grader's output was not a grade (parseGrade)
let grade: Grade | null | undefined;
const python = join(config.pythonBin ?? "", "python");
const task = manager.tasks().find((t) => t.id === values.task);
if (task && existsSync(python)) {
	const result = await promisify(execFile)(python, [
		join(config.repoRoot, "tasks", "grade.py"),
		task.dir,
		run.workspace,
		"--json",
	]).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
	grade = parseGrade(result.stdout);
}

// the record endRun wrote, with the grade (and the suite) added
const record = buildRunRecord(run.trace.events, readStats(runDir), {
	...(grade !== undefined && { grade }),
	...(values.suite !== undefined && { suite: values.suite }),
});
// a file that cannot be written does not keep the record from being printed (the exit code says it)
let recordFile: string | undefined = join(runDir, RECORD_FILE);
try {
	writeRecordFile(runDir, record);
} catch (error) {
	console.error(`[vcm] writing ${recordFile} failed:`, error);
	recordFile = undefined;
	process.exitCode = 1;
}
let suiteFile: string | undefined;
if (values.suite) {
	try {
		suiteFile = appendToSuite(join(config.repoRoot, "results"), values.suite, record);
	} catch (error) {
		console.error(`[vcm] appending the record to suite ${values.suite} failed:`, error);
		process.exitCode = 1;
	}
}

if (values.json) {
	console.log(JSON.stringify(record));
} else {
	const c = record.compliance;
	const pct = (x: number) => `${Math.round(x * 100)}%`;
	const minutes = record.wallSeconds === undefined ? "?" : (record.wallSeconds / 60).toFixed(1);
	const tokens = record.usage.total?.tokens.total ?? record.usage.session?.tokens.total;
	console.log(`Recorded ${run.runId} (${record.model}): ${record.status}${record.error ? ` — ${record.error}` : ""}`);
	console.log(
		`  protocol:  ${c.modules} modules, ${c.planVersions} plan version(s), ${c.attempts} attempts, ${c.actions} actions, ` +
			`${c.assigned === null ? "no plan, n/a" : pct(c.assigned)} assigned after the plan, ${c.meanActionsPerAttempt.toFixed(1)} actions/attempt` +
			`${c.blockedCalls ? `, ${c.blockedCalls} blocked` : ""}`,
	);
	console.log(`  flags:     ${c.flags.length ? c.flags.join("; ") : "none"}`);
	console.log(`  audit:     ${c.missingActions} missing actions, ${c.unattributedChanges} unattributed changes`);
	console.log(`  cost:      ${costLine(record.usage)}, ${tokens ?? "?"} tokens, ${minutes} min`);
	// a task without hidden tests (e.g. snake-game) is graded on its own tests
	const counts = grade?.hidden ?? grade?.visible;
	if (grade && counts) {
		console.log(
			`  grade:     ${grade.ok ? "PASS" : "FAIL"} (${grade.hidden ? "hidden" : "own tests"} ${counts.passed} passed, ${counts.failed + counts.errors} failed)`,
		);
	}
	// repo-relative when inside the repo (VCM_RUNS_DIR may put the runs elsewhere)
	const shown = (path: string) => {
		const inRepo = relative(config.repoRoot, path);
		return inRepo && !inRepo.startsWith("..") && !isAbsolute(inRepo) ? inRepo : path;
	};
	console.log(
		`  record:    ${recordFile ? shown(recordFile) : "not saved"}${suiteFile ? ` (also appended to ${shown(suiteFile)})` : ""}`,
	);
	console.log(`  replay:    open the panel and pick runs/${run.runId}`);
}
if (caught) {
	const signal = caught;
	// after stdout is flushed (a pipe is written asynchronously)
	process.stdout.write("", () => dieBy(signal));
}
