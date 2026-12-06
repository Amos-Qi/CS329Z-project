import { describe, expect, it } from "vitest";
import {
	type AttemptCloseCause,
	computeFlags,
	interruptedEdit,
	type RunState,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "../src/index.ts";

/**
 * A Stop that lands while an edit runs: pi may write the file, then report "Operation aborted". The host then
 * closes the attempt with a run_end diff that shows the file changed.
 */
function stoppedDuringEdit(
	opts: { cause?: AttemptCloseCause; editError?: boolean; editEnds?: boolean; bashFirst?: boolean } = {},
): RunState {
	const { cause = "stop", editError = true, editEnds = true, bashFirst = false } = opts;
	const events: TraceEvent[] = [];
	const push = (body: TraceEventBody) =>
		events.push({ ...body, seq: events.length, t: 1000 * events.length } as TraceEvent);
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
	if (bashFirst) {
		push({
			type: "action_started",
			action: {
				actionId: "b1",
				attemptId: "M1.1",
				tool: "bash",
				args: { command: "sed -i s/a/b/ cart.py" },
				startedAt: 0,
			},
		});
		push({ type: "action_ended", actionId: "b1", isError: false });
	}
	push({
		type: "action_started",
		action: { actionId: "e1", attemptId: "M1.1", tool: "edit", args: { path: "cart.py" }, startedAt: 0 },
	});
	if (editEnds) {
		push({
			type: "action_ended",
			actionId: "e1",
			isError: editError,
			resultPreview: editError ? "Operation aborted" : "ok",
			fileChanges: [{ path: "cart.py", kind: "edit" }],
		});
	}
	push({ type: "intervention", intervention: { interventionId: "i1", kind: "stop", at: 0 } });
	push({
		type: "attempt_ended",
		attemptId: "M1.1",
		status: "abandoned",
		cause,
		endCheckpoint: "c1",
		fileChanges: [{ path: "cart.py", kind: "diff", patch: "@@\n-a\n+b" }],
	});
	push({ type: "run_ended", status: "aborted", reason: "stopped" });
	return reduceTrace(events);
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

describe("an edit a Stop interrupted", () => {
	it("explains its file: no 'changed by a command' flag", () => {
		const state = stoppedDuringEdit();
		expect(state.moduleOrder).toEqual(["M1"]);
		expect(attempt(state).closedBy).toBe("stop");
		expect(interruptedEdit(state, attempt(state))?.actionId).toBe("e1");
		expect(commandFlags(state)).toEqual([]);
	});

	it("also when the aborted edit never reported an end", () => {
		const state = stoppedDuringEdit({ editEnds: false });
		expect(interruptedEdit(state, attempt(state))?.actionId).toBe("e1");
		expect(commandFlags(state)).toEqual([]);
	});

	it("covers the other host closes (shutdown, model error, goal revision)", () => {
		for (const cause of ["shutdown", "error", "goal_revision"] as const) {
			expect(commandFlags(stoppedDuringEdit({ cause }))).toEqual([]);
		}
	});

	it("does not apply when the agent left the attempt unfinished (no host stop)", () => {
		const state = stoppedDuringEdit({ cause: "unfinished" });
		expect(interruptedEdit(state, attempt(state))).toBeUndefined();
		expect(commandFlags(state)).toEqual(["command_change:M1.1:cart.py"]);
	});

	it("leaves a successful last edit to the usual rule", () => {
		const state = stoppedDuringEdit({ editError: false });
		expect(interruptedEdit(state, attempt(state))).toBeUndefined();
		expect(commandFlags(state)).toEqual([]);
	});

	it("accepts the trade-off: a file the interrupted edit targeted counts as explained, also if a command wrote it first", () => {
		// the checkpoint diff cannot tell the two writes apart; the edit is the last thing that touched the file
		expect(commandFlags(stoppedDuringEdit({ bashFirst: true }))).toEqual([]);
	});
});
