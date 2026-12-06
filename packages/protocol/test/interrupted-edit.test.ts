import { describe, expect, it } from "vitest";
import {
	type AttemptCloseCause,
	computeFlags,
	interruptedEdits,
	type RunState,
	reduceTrace,
	type TestRun,
	type TraceEvent,
	type TraceEventBody,
} from "../src/index.ts";

/** One tool call of M1.1; without `result` it never reported an end. */
interface Call {
	id: string;
	tool: "edit" | "write" | "bash";
	/** edit/write: the path; bash: the command. */
	arg: string;
	result?: { isError: boolean; text: string; test?: TestRun };
}

/** What pi reports for a tool call an abort cut short (an edit may have written its file first). */
const ABORTED = { isError: true, text: "Operation aborted" };

/**
 * M1.1 makes `calls`, then the host closes it with `cause` and a run_end diff that shows `changed`. With
 * `parallel`, every call starts before any ends (one message whose calls pi runs together); otherwise each call
 * ends before the next starts.
 */
function closedAttempt(
	calls: Call[],
	{
		cause = "stop",
		changed = ["cart.py"],
		parallel = false,
	}: { cause?: AttemptCloseCause; changed?: string[]; parallel?: boolean } = {},
): RunState {
	const events: TraceEvent[] = [];
	const push = (body: TraceEventBody) =>
		events.push({ ...body, seq: events.length, t: 1000 * events.length } as TraceEvent);
	const start = (call: Call) =>
		push({
			type: "action_started",
			action: {
				actionId: call.id,
				attemptId: "M1.1",
				tool: call.tool,
				args: call.tool === "bash" ? { command: call.arg } : { path: call.arg },
				...(call.result?.test && { isTest: true }),
				startedAt: 0,
			},
		});
	const end = (call: Call) => {
		if (!call.result) return;
		push({
			type: "action_ended",
			actionId: call.id,
			isError: call.result.isError,
			resultPreview: call.result.text,
			...(call.result.test && { test: call.result.test }),
			...(call.tool !== "bash" && { fileChanges: [{ path: call.arg, kind: call.tool }] }),
		});
	};
	push({ type: "run_started", run: { runId: "r", taskId: "t", model: "m", workspace: "/ws" }, prompt: "go" });
	push({
		type: "plan_version",
		plan: { version: 1, moduleOrder: ["M1"], author: "agent", createdAt: 0 },
		modules: [
			{
				moduleId: "M1",
				version: 1,
				author: "agent",
				createdAt: 0,
				title: "Module M1",
				purpose: "p",
				instructions: "i",
				skills: [],
				inputs: [],
				outputs: [],
				dependsOn: [],
				validation: [],
			},
		],
	});
	push({
		type: "attempt_started",
		attempt: { attemptId: "M1.1", moduleId: "M1", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
	});
	if (parallel) {
		calls.forEach(start);
		calls.forEach(end);
	} else {
		for (const call of calls) {
			start(call);
			end(call);
		}
	}
	push({ type: "intervention", intervention: { interventionId: "i1", kind: "stop", at: 0 } });
	push({
		type: "attempt_ended",
		attemptId: "M1.1",
		status: "abandoned",
		cause,
		endCheckpoint: "c1",
		fileChanges: changed.map((path) => ({ path, kind: "diff" as const, patch: "@@\n-a\n+b" })),
	});
	push({ type: "run_ended", status: "aborted", reason: "stopped" });
	return reduceTrace(events);
}

/** A Stop that lands while an edit of cart.py runs: pi may write the file, then report "Operation aborted". */
function stoppedDuringEdit(
	opts: { cause?: AttemptCloseCause; editError?: boolean; editEnds?: boolean; bashFirst?: boolean } = {},
): RunState {
	const { cause = "stop", editError = true, editEnds = true, bashFirst = false } = opts;
	const calls: Call[] = bashFirst
		? [{ id: "b1", tool: "bash", arg: "sed -i s/a/b/ cart.py", result: { isError: false, text: "" } }]
		: [];
	calls.push({
		id: "e1",
		tool: "edit",
		arg: "cart.py",
		result: editEnds ? (editError ? ABORTED : { isError: false, text: "ok" }) : undefined,
	});
	return closedAttempt(calls, { cause });
}

const commandFlags = (state: RunState) =>
	computeFlags(state)
		.filter((f) => f.rule === "command_change")
		.map((f) => f.id);
const attempt = (state: RunState) => {
	const a = state.attempts["M1.1"];
	if (!a) throw new Error("no attempt M1.1");
	return a;
};
const interrupted = (state: RunState) => interruptedEdits(state, attempt(state)).map((a) => a.actionId);

describe("an edit a Stop interrupted", () => {
	it("explains its file: no 'changed by a command' flag", () => {
		const state = stoppedDuringEdit();
		expect(state.moduleOrder).toEqual(["M1"]);
		expect(attempt(state).closedBy).toBe("stop");
		expect(interrupted(state)).toEqual(["e1"]);
		expect(commandFlags(state)).toEqual([]);
	});

	it("also when the aborted edit never reported an end", () => {
		const state = stoppedDuringEdit({ editEnds: false });
		expect(interrupted(state)).toEqual(["e1"]);
		expect(commandFlags(state)).toEqual([]);
	});

	it("covers the other host closes (shutdown, a failed redo's error, goal revision)", () => {
		for (const cause of ["shutdown", "error", "goal_revision"] as const) {
			expect(commandFlags(stoppedDuringEdit({ cause }))).toEqual([]);
		}
	});

	it("does not apply when the agent left the attempt unfinished (no host stop)", () => {
		const state = stoppedDuringEdit({ cause: "unfinished" });
		expect(interrupted(state)).toEqual([]);
		expect(commandFlags(state)).toEqual(["command_change:M1.1:cart.py"]);
	});

	it("leaves a successful last edit to the usual rule", () => {
		const state = stoppedDuringEdit({ editError: false });
		expect(interrupted(state)).toEqual([]);
		expect(commandFlags(state)).toEqual([]);
	});

	it("accepts the trade-off: a file the interrupted edit targeted counts as explained, also if a command wrote it first", () => {
		// the checkpoint diff cannot tell the two writes apart; the edit is the last thing that touched the file
		expect(commandFlags(stoppedDuringEdit({ bashFirst: true }))).toEqual([]);
	});
});

describe("an edit that failed on its own before the host closed the attempt", () => {
	// a command changes cart.py, then an edit of it fails before writing (pi checks the text before it writes)
	const calls: Call[] = [
		{
			id: "b1",
			tool: "bash",
			arg: "sed -i.bak 's/price = 1/price = 2/' cart.py",
			result: { isError: false, text: "" },
		},
		{
			id: "e1",
			tool: "edit",
			arg: "cart.py",
			result: { isError: true, text: "Could not find the exact text in cart.py. The old text must match exactly." },
		},
	];

	it("wrote nothing: the command's change is still flagged after a Stop, a model error, a shutdown or a goal edit", () => {
		for (const cause of ["stop", "error", "shutdown", "goal_revision"] as const) {
			const state = closedAttempt(calls, { cause });
			expect(interrupted(state)).toEqual([]);
			expect(commandFlags(state)).toEqual(["command_change:M1.1:cart.py"]);
		}
	});
});

describe("tool calls of one message a Stop cut short (pi runs them in parallel)", () => {
	it("two edits that both reported the abort explain both files", () => {
		const state = closedAttempt(
			[
				{ id: "e1", tool: "edit", arg: "a.py", result: ABORTED },
				{ id: "e2", tool: "edit", arg: "b.py", result: ABORTED },
			],
			{ changed: ["a.py", "b.py"], parallel: true },
		);
		expect(interrupted(state)).toEqual(["e1", "e2"]);
		expect(commandFlags(state)).toEqual([]);
	});

	it("an edit followed by a test command in the same message still explains its file", () => {
		const state = closedAttempt(
			[
				{ id: "e1", tool: "edit", arg: "a.py", result: ABORTED },
				{ id: "b1", tool: "bash", arg: "python -m pytest -q", result: ABORTED },
			],
			{ changed: ["a.py"], parallel: true },
		);
		expect(interrupted(state)).toEqual(["e1"]);
		expect(commandFlags(state)).toEqual([]);
	});
});

describe("a test command a Stop killed (pi appends 'Command aborted' to its partial output)", () => {
	const PYTEST = "python -m pytest -q";
	const passing: Call = {
		id: "t1",
		tool: "bash",
		arg: PYTEST,
		result: { isError: false, text: "3 passed in 0.1s", test: { command: PYTEST, passed: 3, ok: true } },
	};
	// what the extension records: parseTestRun reads the partial output of an errored run as a failed one
	const killed = (id: string): Call => ({
		id,
		tool: "bash",
		arg: PYTEST,
		result: {
			isError: true,
			text: "..F\n\nCommand aborted",
			test: { command: PYTEST, passed: undefined, failed: undefined, ok: false },
		},
	});
	const edit: Call = { id: "e1", tool: "edit", arg: "cart.py", result: { isError: false, text: "ok" } };
	const testFlags = (state: RunState) => computeFlags(state).filter((f) => f.rule === "tests_failing");

	it("is not a failing test: no tests_failing flag after a Stop, a shutdown, an error or a goal edit", () => {
		for (const cause of ["stop", "shutdown", "error", "goal_revision"] as const) {
			expect(testFlags(closedAttempt([edit, killed("t2")], { cause }))).toEqual([]);
		}
	});

	it("leaves the earlier test as the module's evidence", () => {
		const state = closedAttempt([edit, passing, killed("t2")]);
		expect(testFlags(state)).toEqual([]);
		// the passing run after the edit still backs it (its attempt was stopped, so the card says stopped)
		expect(computeFlags(state).map((f) => f.rule)).toEqual([]);
	});

	it("still counts when it printed counts before the abort (a chained command killed in its second run)", () => {
		const CHAINED = `${PYTEST} tests/test_cart.py; ${PYTEST}`;
		const chained: Call = {
			id: "t2",
			tool: "bash",
			arg: CHAINED,
			result: {
				isError: true,
				text: "...F\n1 failed, 3 passed in 0.12s\n.......\n\nCommand aborted",
				test: { command: CHAINED, passed: 3, failed: 1, ok: false },
			},
		};
		for (const cause of ["stop", "shutdown"] as const) {
			expect(testFlags(closedAttempt([edit, passing, chained], { cause })).map((f) => f.actionId)).toEqual(["t2"]);
		}
	});

	it("still counts when the agent left the attempt open (no host close)", () => {
		const state = closedAttempt([edit, killed("t2")], { cause: "unfinished", changed: [] });
		expect(computeFlags(state).map((f) => f.rule)).toEqual(["unverified"]);
		// the agent's own aborted run is not set aside: only an abort the host caused is
		const failing = closedAttempt([edit, { ...killed("t2"), result: { ...killed("t2").result!, text: "1 failed" } }], {
			cause: "stop",
			changed: [],
		});
		expect(testFlags(failing).map((f) => f.actionId)).toEqual(["t2"]);
	});
});
