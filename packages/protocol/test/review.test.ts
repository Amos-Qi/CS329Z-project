import { describe, expect, it } from "vitest";
import {
	type Action,
	activePlanning,
	attemptEvidence,
	checkpointKind,
	computeFlags,
	criteria,
	currentAction,
	decision,
	describeEvent,
	diffStats,
	displayStatus,
	endedInAttempt,
	type FileChange,
	fileStats,
	type GoalContract,
	incompletePlanError,
	isTestCommand,
	type ModelUsage,
	neverFinished,
	noteDelivery,
	openGoalRepair,
	pauseSlot,
	queuedNotes,
	reduceTrace,
	STUCK_AFTER,
	type TestRun,
	type TraceEvent,
	type TraceEventBody,
	type ValidationResult,
	writesFiles,
} from "../src/index.ts";

/** A trace builder with explicit attempt ids, so redos and re-plans can be scripted. */
function run() {
	const events: TraceEvent[] = [];
	let actions = 0;
	let attempt: string | null = null;
	const push = (body: TraceEventBody) =>
		events.push({ ...body, seq: events.length, t: 1000 * events.length } as TraceEvent);
	const version = (moduleId: string, v = 1, over: Record<string, unknown> = {}) => ({
		moduleId,
		version: v,
		author: "agent" as const,
		createdAt: 0,
		title: `Module ${moduleId}`,
		purpose: "p",
		instructions: "i",
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation: [],
		...over,
	});
	const b = {
		events,
		start() {
			push({ type: "run_started", run: { runId: "r", taskId: "t", model: "m", workspace: "/ws" }, prompt: "go" });
			return b;
		},
		plan(order: string[], v = 1, validation: Record<string, string[]> = {}) {
			push({
				type: "plan_version",
				plan: { version: v, moduleOrder: order, author: "agent", createdAt: 0 },
				// new modules get their first version; known ones keep theirs
				modules: order
					.filter((id) => !events.some((e) => e.type === "plan_version" && e.plan.moduleOrder.includes(id)))
					.map((id) => version(id, 1, { validation: validation[id] ?? [] })),
			});
			return b;
		},
		begin(moduleId: string, n = 1) {
			attempt = `${moduleId}.${n}`;
			push({
				type: "attempt_started",
				attempt: { attemptId: attempt, moduleId, moduleVersion: 1, n, status: "running", startedAt: 0 },
			});
			return b;
		},
		finish(fileChanges?: FileChange[], validation?: ValidationResult[], status: "completed" | "failed" = "completed") {
			push({
				type: "attempt_ended",
				attemptId: attempt as string,
				status,
				validation,
				endCheckpoint: fileChanges ? "c" : undefined,
				fileChanges,
			});
			attempt = null;
			return b;
		},
		act(
			tool: string,
			args: Record<string, unknown>,
			end: { open?: boolean; isError?: boolean; isTest?: boolean; test?: TestRun; fileChanges?: FileChange[] } = {},
			attemptId: string | null = attempt,
		) {
			const actionId = `a${++actions}`;
			const action: Action = { actionId, attemptId, tool, args, startedAt: 0, isTest: end.isTest };
			push({ type: "action_started", action });
			if (!end.open) {
				push({
					type: "action_ended",
					actionId,
					isError: end.isError ?? false,
					test: end.test,
					fileChanges: end.fileChanges,
				});
			}
			return b;
		},
		edit(path: string, attemptId: string | null = attempt) {
			return b.act("edit", { path }, { fileChanges: [{ path, kind: "edit", patch: "@@\n-a\n+b" }] }, attemptId);
		},
		test(ok: boolean, passed = 3) {
			const test = { command: "pytest", passed, failed: ok ? 0 : 1, ok };
			return b.act("bash", { command: "python -m pytest -q" }, { isTest: true, isError: !ok, test });
		},
		invalidate(ids: string[]) {
			push({ type: "attempts_invalidated", attemptIds: ids, reason: "redo" });
			attempt = null;
			return b;
		},
		hold(boundary: "after_plan" | "before_start" | "after_finish", moduleId?: string) {
			push({ type: "boundary_paused", boundaryId: `b${events.length}`, boundary, moduleId });
			return b;
		},
		stop() {
			push({ type: "intervention", intervention: { interventionId: "i1", kind: "stop", at: 0 } });
			return b;
		},
		end(status: "completed" | "aborted" | "error" = "completed") {
			push({ type: "run_ended", status });
			return b;
		},
		/** Any event, e.g. one this builder has no helper for. */
		raw(body: TraceEventBody) {
			push(body);
			return b;
		},
		state: () => reduceTrace(events),
	};
	return b;
}

describe("the Now bar's current action", () => {
	it("never shows a previous module's action, and prefers one still running", () => {
		const b = run().start().act("bash", { command: "head x" }, {}, null).plan(["M1", "M2"]);
		// right after the plan nothing has happened since: not the pre-plan head
		expect(currentAction(b.state())).toBeUndefined();
		b.begin("M1");
		expect(currentAction(b.state())).toBeUndefined();
		b.edit("a.py").finish();
		b.begin("M2");
		expect(currentAction(b.state())).toBeUndefined();
		b.act("read", { path: "b.py" });
		expect(currentAction(b.state())?.args.path).toBe("b.py");

		// a write still running beats a later finished (rejected) call
		const c = run().start().plan(["M1"]).begin("M1");
		c.act("write", { path: "shop/discounts.py" }, { open: true }).act("edit", {}, { isError: true });
		expect(currentAction(c.state())?.args.path).toBe("shop/discounts.py");
	});

	it("does not show the replaced attempt's action during a redo", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").finish();
		b.begin("M2").act("bash", { command: "pytest" }, { open: true }).invalidate(["M2.1"]).begin("M2", 2);
		expect(currentAction(b.state())).toBeUndefined();
		// the replaced attempt ended at its invalidation, so its card's duration stops there
		expect(b.state().attempts["M2.1"]?.endedAt).toBe(b.events.find((e) => e.type === "attempts_invalidated")?.t);
	});
});

describe("statuses and flags", () => {
	it("keeps flags of a module a re-plan dropped after it ran", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").finish();
		b.plan(["M2", "M3"], 2);
		expect(computeFlags(b.state()).map((f) => f.id)).toEqual(["unverified:M1.1"]);
	});

	it("a command after the last passing test leaves the module unverified", () => {
		const b = run().start().plan(["M1"]).begin("M1").edit("a.py").test(true);
		b.act("bash", { command: "sed -i 's/x/y/' shop/cart.py" });
		b.finish([
			{ path: "a.py", kind: "diff", patch: "-a\n+b" },
			{ path: "shop/cart.py", kind: "diff", patch: "-x\n+y" },
		]);
		const state = b.state();
		expect(displayStatus(state, "M1")).toBe("unverified");
		expect(computeFlags(state).map((f) => f.rule)).toEqual(["unverified", "command_change"]);
	});

	it("a module the agent never finished in a completed run is unverified and flagged, not stopped", () => {
		const done = run().start().plan(["M1"]).begin("M1").edit("a.py").end();
		expect(displayStatus(done.state(), "M1")).toBe("unverified");
		expect(computeFlags(done.state()).map((f) => f.text)).toEqual(["M1 was never finished (no finish_module)"]);
		const stopped = run().start().plan(["M1"]).begin("M1").edit("a.py").stop().end("aborted");
		expect(displayStatus(stopped.state(), "M1")).toBe("stopped");
		expect(computeFlags(stopped.state())).toEqual([]);
	});

	it("a module that changed nothing but whose tests fail is not verified", () => {
		const b = run().start().plan(["M1"]).begin("M1").test(false).finish();
		expect(displayStatus(b.state(), "M1")).toBe("unverified");
		expect(computeFlags(b.state()).map((f) => f.rule)).toEqual(["unverified"]);
	});

	it("re-running the same passing test is no progress", () => {
		const b = run().start().plan(["M1"]).begin("M1");
		for (let i = 0; i < STUCK_AFTER + 1; i++) b.act("read", { path: "a.py" }).test(true);
		expect(computeFlags(b.state()).some((f) => f.rule === "stuck")).toBe(true);
	});

	it("matches criteria by text, by position only one-to-one, and marks unreported ones", () => {
		const texts = ["Percent discounts round correctly", "BIG20 stops applying below $50"];
		const b = run().start().plan(["M1"], 1, { M1: texts }).begin("M1").test(true);
		b.finish(undefined, [{ criterion: "BIG20 minimum is re-checked after removal", met: false }]);
		expect(criteria(b.state(), "M1").map((c) => c.status)).toEqual(["unreported", "unreported"]);
		const both = run().start().plan(["M1"], 1, { M1: texts }).begin("M1").test(true);
		both.finish(undefined, [
			{ criterion: "Rounding works", met: true },
			{ criterion: "BIG20 minimum", met: false },
		]);
		expect(criteria(both.state(), "M1").map((c) => c.status)).toEqual(["verified", "failed"]);
	});

	it("work a redo discarded raises no flag and no recorded dependency", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").test(true).finish();
		b.edit("stray.txt", null).begin("M2").edit("notes.md").test(true).finish();
		b.invalidate(["M1.1", "M2.1"]).begin("M1", 2).act("read", { path: "notes.md" });
		const state = b.state();
		expect(computeFlags(state).filter((f) => f.rule === "unassigned_edit")).toEqual([]);
		expect(state.dependencies.filter((d) => d.kind === "recorded")).toEqual([]);
	});
});

describe("boundaries", () => {
	it("held at a re-plan: after the last finished module, with a redo", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").test(true).finish();
		b.begin("M2").edit("b.py").test(true).finish();
		// all planned modules are done: an armed pause would hold at the re-plan
		expect(pauseSlot(b.state())).toEqual({ after: "M2", boundary: "after_plan" });
		b.plan(["M1", "M2", "M3"], 2).hold("after_plan");
		expect(decision(b.state())).toMatchObject({
			after: "M2",
			next: "M3",
			redo: { moduleId: "M2", attemptId: "M2.1" },
		});
	});
});

describe("files and commands", () => {
	it("counts removed lines that start with -- inside a hunk", () => {
		expect(diffStats("--- a/x.md\n+++ b/x.md\n@@ -1,3 +1,1 @@\n----\n--- x\n text")).toEqual({ add: 0, del: 2 });
		expect(diffStats("@@\n-a\n+b\n+c")).toEqual({ add: 2, del: 1 });
	});

	it("finds test runs and file-writing commands by their command words", () => {
		for (const cmd of [
			"pytest -q",
			"python -m pytest -q",
			"cd x && .venv/bin/python -m pytest tests/",
			"npm test",
			"npm run test",
			"npm t",
			"CI=1 npm test -- --test-reporter=spec",
			"node --test",
			"node --test test/",
			"node --experimental-test-coverage --test",
			"pnpm test",
			"yarn test",
			"npm -s test",
			"npm --silent run test",
			"node test/game.test.js",
			"npm test 2>&1 | tail -20",
		]) {
			expect(isTestCommand(cmd), cmd).toBe(true);
		}
		for (const cmd of [
			"which pytest",
			"python -m pytest --version",
			"pytest --collect-only -q",
			"pip show pytest",
			"cat pytest.ini",
			"grep -rn pytest .",
			"cat > tests/test_x.py <<'EOF'\nimport pytest\nEOF",
			"node server.js",
			"node test/helpers.js",
			"node server.js --test",
			"npm run test:watch",
			"npm start",
			"npm test --help",
			"grep -rn 'npm test' README.md",
		]) {
			expect(isTestCommand(cmd), cmd).toBe(false);
		}
		for (const cmd of [
			"cat a > /dev/null",
			"command -v pytest >/dev/null 2>&1",
			"grep -n '>' f",
			"grep -rn '=>' src",
			"git log --format='%h -> %s'",
			"awk '$2 > 100' f",
			'python -c "print(1 > 0)"',
			'grep x <<< "$v"',
			"grep -rn 'rm -rf' scripts",
			"git checkout --help",
			"npm test",
			"node -e \"console.log(require('./package.json').scripts)\"",
		]) {
			expect(writesFiles(cmd), cmd).toBe(false);
		}
		for (const cmd of [
			"echo hi > out.txt",
			"ls 2>err.log",
			"make &> out",
			"sed --in-place 's/a/b/' f",
			"sed -e 's/a/b/' -i f",
			"perl -pi -e 's/a/b/' f",
			"git stash",
			"git reset --hard",
			"ruff check --fix .",
			"black .",
			"python -c \"open('x', 'w').write('1')\"",
			"cat > f <<'EOF'\nx\nEOF",
			"npm init -y",
			"npm pkg set scripts.test='node --test'",
			"node -e \"require('fs').writeFileSync('x.json', '{}')\"",
		]) {
			expect(writesFiles(cmd), cmd).toBe(true);
		}
	});

	it("a pytest-looking command without a test summary is not a test run", () => {
		const b = run().start().plan(["M1"]).begin("M1").act("bash", { command: "pytest --fixtures" }, { isTest: true });
		const state = b.state();
		const action = Object.values(state.actions)[0] as Action;
		expect(action.isTest).toBe(false);
		expect(attemptEvidence(state, state.attempts["M1.1"] as never).latestTest).toBeUndefined();
	});
});

describe("attempts closed without finish_module", () => {
	const files: FileChange[] = [
		{ path: "a.py", kind: "diff", patch: "-a\n+b" },
		{ path: "b.txt", kind: "diff", patch: "+x" },
	];
	/** M1 edits a.py and runs a command that writes b.txt; then the run ends with `close` while M1 is open. */
	function open(close: (b: ReturnType<typeof run>) => void) {
		const b = run()
			.start()
			.plan(["M1", "M2"], 1, { M1: ["a.py is right"] })
			.begin("M1")
			.edit("a.py");
		b.act("bash", { command: "echo x > b.txt" });
		close(b);
		return b.state();
	}
	const closeWith = (b: ReturnType<typeof run>, cause: "stop" | "error" | "unfinished" | "shutdown") => {
		b.raw({
			type: "checkpoint",
			checkpoint: {
				checkpointId: "cp",
				commit: "c-end",
				kind: "run_end",
				attemptId: "M1.1",
				planVersion: 1,
				createdAt: 0,
			},
		});
		b.raw({
			type: "attempt_ended",
			attemptId: "M1.1",
			status: "abandoned",
			cause,
			endCheckpoint: "c-end",
			fileChanges: files,
		});
	};

	it("an attempt closed by Stop is stopped, keeps its checkpoint files, no never-finished flag", () => {
		const state = open((b) => {
			b.stop();
			closeWith(b, "stop");
			b.raw({ type: "run_ended", status: "aborted", reason: "stopped" });
		});
		expect(state.attempts["M1.1"]).toMatchObject({ status: "abandoned", closedBy: "stop", endCheckpoint: "c-end" });
		expect(displayStatus(state, "M1")).toBe("stopped");
		expect(state.modules.M1?.status).toBe("stopped");
		expect(computeFlags(state).map((f) => f.id)).toEqual(["command_change:M1.1:b.txt"]);
		expect(attemptEvidence(state, state.attempts["M1.1"] as never).changedByCommand).toEqual(["b.txt"]);
		expect(checkpointKind(state.checkpoints[0] as never)).toBe("run_end");
	});

	it("an attempt closed by a run error is stopped, not failed", () => {
		const state = open((b) => {
			closeWith(b, "error");
			b.raw({ type: "run_ended", status: "error", reason: "model_error", error: "Model call failed: 529" });
		});
		expect(displayStatus(state, "M1")).toBe("stopped");
		expect(computeFlags(state).filter((f) => f.rule === "unverified")).toEqual([]);
		expect(state.endReason).toBe("model_error");
	});

	it("an attempt the agent left open is unverified and flagged never finished, also when the run ended as an incomplete plan", () => {
		for (const status of ["completed", "error"] as const) {
			const state = open((b) => {
				closeWith(b, "unfinished");
				b.raw(
					status === "completed"
						? { type: "run_ended", status, reason: "done" }
						: {
								type: "run_ended",
								status,
								reason: "incomplete_plan",
								nextModule: "M1",
								error: incompletePlanError("M1"),
							},
				);
			});
			expect(displayStatus(state, "M1")).toBe("unverified");
			expect(neverFinished(state, state.attempts["M1.1"] as never)).toBe(true);
			expect(computeFlags(state).find((f) => f.rule === "unverified")?.text).toBe(
				"M1 was never finished (no finish_module)",
			);
		}
	});

	it("older traces: a running attempt and a run error with the incomplete-plan text is unverified and flagged; another error is stopped", () => {
		const incomplete = open((b) => b.raw({ type: "run_ended", status: "error", error: incompletePlanError("M1") }));
		expect(displayStatus(incomplete, "M1")).toBe("unverified");
		expect(computeFlags(incomplete).some((f) => f.id === "unverified:M1.1")).toBe(true);
		const other = open((b) => b.raw({ type: "run_ended", status: "error", error: "session.prompt threw" }));
		expect(displayStatus(other, "M1")).toBe("stopped");
		expect(computeFlags(other).some((f) => f.rule === "unverified")).toBe(false);
		// a Stop beats the incomplete-plan text
		const stopped = open((b) => b.stop().raw({ type: "run_ended", status: "error", error: incompletePlanError("M1") }));
		expect(displayStatus(stopped, "M1")).toBe("stopped");
	});

	it("abandoned attempts report their criteria as pending", () => {
		const state = open((b) => {
			closeWith(b, "stop");
			b.raw({ type: "run_ended", status: "aborted", reason: "stopped" });
		});
		expect(criteria(state, "M1")).toEqual([{ text: "a.py is right", status: "pending" }]);
	});

	it("endedInAttempt picks the closed attempt, ignores goal_revision closes and invalidated ones", () => {
		const closed = open((b) => {
			closeWith(b, "stop");
			b.raw({ type: "run_ended", status: "aborted", reason: "stopped" });
		});
		expect(endedInAttempt(closed)?.attemptId).toBe("M1.1");
		// older traces: the attempt still running at the end
		const running = open((b) => b.end("aborted"));
		expect(endedInAttempt(running)?.attemptId).toBe("M1.1");
		// a goal repair's close (legacy summary) is not where the run ended; neither is a replaced attempt
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py");
		b.raw({ type: "attempt_ended", attemptId: "M1.1", status: "abandoned", summary: "Interrupted for goal revision" });
		b.begin("M2").edit("b.py").invalidate(["M2.1"]).end("completed");
		const state = b.state();
		expect(state.attempts["M1.1"]?.closedBy).toBe("goal_revision");
		expect(endedInAttempt(state)).toBeUndefined();
		// live: nothing ended
		expect(endedInAttempt(run().start().plan(["M1"]).begin("M1").state())).toBeUndefined();
	});

	it("records the end reason, next module and the host's detail; a later run_ended replaces them", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").finish();
		b.raw({
			type: "run_ended",
			status: "error",
			reason: "incomplete_plan",
			nextModule: "M2",
			error: incompletePlanError("M2"),
		});
		expect(b.state()).toMatchObject({ endReason: "incomplete_plan", endNext: "M2", status: "error" });
		b.raw({ type: "intervention", intervention: { interventionId: "i9", kind: "revise", moduleId: "M1", at: 0 } });
		b.raw({ type: "run_ended", status: "aborted", reason: "shutdown", detail: "The server shut down (SIGTERM)" });
		const state = b.state();
		expect([state.endReason, state.endNext, state.endDetail]).toEqual([
			"shutdown",
			undefined,
			"The server shut down (SIGTERM)",
		]);
	});

	it("module status: stopped for a closed attempt, active again when a new attempt starts", () => {
		const b = run().start().plan(["M1"]).begin("M1");
		b.raw({ type: "attempt_ended", attemptId: "M1.1", status: "abandoned", cause: "goal_revision" });
		expect(b.state().modules.M1?.status).toBe("stopped");
		b.begin("M1", 2);
		expect(b.state().modules.M1?.status).toBe("active");
	});

	it("copies the finish's protocol warnings onto the attempt", () => {
		const b = run().start().plan(["M1"]).begin("M1");
		b.raw({ type: "attempt_ended", attemptId: "M1.1", status: "completed", protocolWarnings: ['No evidence for "x"'] });
		expect(b.state().attempts["M1.1"]?.protocolWarnings).toEqual(['No evidence for "x"']);
	});

	it("attempts_invalidated.ends gives a replaced running attempt its files (fileStats uses them)", () => {
		const b = run().start().plan(["M1"]).begin("M1").edit("a.py").act("bash", { command: "echo y > c.txt" });
		b.raw({
			type: "attempts_invalidated",
			attemptIds: ["M1.1"],
			reason: "The overseer revised M1",
			cause: "redo",
			checkpoint: "pre",
			ends: [
				{
					attemptId: "M1.1",
					endCheckpoint: "pre",
					fileChanges: [
						{ path: "a.py", kind: "diff", patch: "-a\n+b" },
						{ path: "c.txt", kind: "diff", patch: "+y" },
					],
				},
			],
		});
		const state = b.state();
		const attempt = state.attempts["M1.1"];
		expect(attempt).toMatchObject({ status: "invalidated", invalidatedBy: "redo", endCheckpoint: "pre" });
		expect(state.discarded).toHaveLength(1);
		expect(fileStats(state, attempt ?? null).map((f) => f.path)).toEqual(["a.py", "c.txt"]);
		// an attempt that already has its own end state keeps it
		const done = run()
			.start()
			.plan(["M1"])
			.begin("M1")
			.edit("a.py")
			.finish([{ path: "a.py", kind: "diff" }]);
		done.raw({
			type: "attempts_invalidated",
			attemptIds: ["M1.1"],
			reason: "The overseer revised M1",
			ends: [{ attemptId: "M1.1", endCheckpoint: "pre", fileChanges: [] }],
		});
		expect(done.state().attempts["M1.1"]).toMatchObject({ endCheckpoint: "c", fileChanges: [{ path: "a.py" }] });
	});
});

describe("note delivery", () => {
	/** A live run with a note and a correction sent to M1. */
	function notes() {
		const b = run().start().plan(["M1"]).begin("M1");
		b.raw({ type: "intervention", intervention: { interventionId: "n1", kind: "note", note: "Keep it short", at: 0 } });
		b.raw({
			type: "intervention",
			intervention: { interventionId: "c1", kind: "correct", moduleId: "M1", note: "Use Decimal", at: 0 },
		});
		return b;
	}
	const of = (b: ReturnType<typeof run>, id: string) => {
		const state = b.state();
		return noteDelivery(state, state.interventions.find((i) => i.interventionId === id) as never);
	};

	it("queued while live, then delivered with how it reached the agent (absent via = steer)", () => {
		const b = notes();
		expect(of(b, "n1")).toEqual({ status: "queued" });
		expect(queuedNotes(b.state()).map((i) => i.interventionId)).toEqual(["n1", "c1"]);
		b.raw({ type: "intervention_delivered", interventionId: "n1" });
		b.raw({ type: "intervention_delivered", interventionId: "c1", via: "prompt" });
		expect([of(b, "n1"), of(b, "c1")]).toEqual([
			{ status: "delivered", via: "steer" },
			{ status: "delivered", via: "prompt" },
		]);
		// the reducer records the default itself, so readers of the intervention see it too
		expect(b.state().interventions.map((i) => [i.interventionId, i.deliveredVia])).toEqual([
			["n1", "steer"],
			["c1", "prompt"],
		]);
		expect(queuedNotes(b.state())).toEqual([]);
	});

	it("dropped with the reason the server recorded", () => {
		const b = notes();
		b.stop();
		b.raw({ type: "intervention_dropped", interventionId: "n1", reason: "stop" });
		b.raw({ type: "intervention_dropped", interventionId: "c1", reason: "run_ended" });
		b.end("aborted");
		expect([of(b, "n1"), of(b, "c1")]).toEqual([
			{ status: "dropped", reason: "stop" },
			{ status: "dropped", reason: "run_ended" },
		]);
		expect(b.state().interventions[0]).toMatchObject({ dropReason: "stop" });
	});

	it("older traces: an undelivered note in a finished run was not delivered (reason unknown), queued at a live prefix", () => {
		const b = notes();
		const live = b.state();
		b.end("completed");
		expect(of(b, "n1")).toEqual({ status: "dropped", reason: "unknown" });
		expect(queuedNotes(b.state())).toEqual([]);
		expect(queuedNotes(live)).toHaveLength(2);
	});

	it("other interventions have no delivery state", () => {
		const b = run().start().stop();
		const state = b.state();
		expect(noteDelivery(state, state.interventions[0] as never)).toBeUndefined();
	});
});

describe("planning", () => {
	const usage = (cost: number, total: number): ModelUsage => ({
		tokens: { input: total - 1, output: 1, cacheRead: 0, cacheWrite: 0, total },
		cost,
	});
	const started = (planningId = "p1"): TraceEventBody => ({
		type: "planning_started",
		planningId,
		kind: "plan",
		toolCallId: "call-1",
		limits: { maxDepth: 8, maxNodes: 200 },
	});
	const step = (checked: number, pending: number, goal: string, u?: ModelUsage): TraceEventBody => ({
		type: "planning_step",
		planningId: "p1",
		purpose: "plan-node",
		path: checked === 1 ? "root" : `root.${checked - 1}`,
		goal,
		outcome: checked === 1 ? "split" : "leaf",
		children: checked === 1 ? 2 : undefined,
		checked,
		pending,
		usage: u,
		durationMs: 5,
	});

	it("started, steps and ended update the planning run", () => {
		const b = run()
			.start()
			.raw(started())
			.raw(step(1, 2, "Build it", usage(0.01, 10)));
		expect(activePlanning(b.state())).toMatchObject({
			planningId: "p1",
			kind: "plan",
			toolCallId: "call-1",
			status: "running",
			checked: 1,
			pending: 2,
			calls: 1,
			lastGoal: "Build it",
			usage: usage(0.01, 10),
		});
		b.raw(step(2, 1, "Part A", usage(0.02, 20))).raw(step(3, 0, "Part B"));
		expect(activePlanning(b.state())).toMatchObject({ checked: 3, pending: 0, calls: 3, lastGoal: "Part B" });
		expect(activePlanning(b.state())?.usage?.cost).toBeCloseTo(0.03);
		b.raw({
			type: "planning_ended",
			planningId: "p1",
			status: "completed",
			checked: 3,
			calls: 3,
			usage: usage(0.05, 40),
			durationMs: 20,
			planVersion: 1,
		});
		const state = b.state();
		expect(activePlanning(state)).toBeUndefined();
		expect(state.planning).toEqual([
			expect.objectContaining({ status: "completed", planVersion: 1, usage: usage(0.05, 40), startSeq: 1 }),
		]);
		expect(state.planning[0]?.endedAt).toBeDefined();
	});

	it("run_ended while a planning runs marks it aborted", () => {
		const b = run()
			.start()
			.raw(started())
			.raw(step(1, 2, "Build it"))
			.end("aborted");
		expect(b.state().planning[0]).toMatchObject({ status: "aborted", calls: 1 });
		expect(activePlanning(b.state())).toBeUndefined();
	});

	it("an old trace without planning events has none", () => {
		const state = run().start().plan(["M1"]).state();
		expect(state.planning).toEqual([]);
		expect(activePlanning(state)).toBeUndefined();
	});
});

describe("goal repairs", () => {
	const contract = (goal: string): GoalContract => ({ goal, description: "d", input: [], output: ["o"] });
	const repairModule = (moduleId: string, author: "user" | "repair") => ({
		moduleId,
		version: 2,
		author,
		createdAt: 0,
		title: moduleId,
		purpose: "p",
		instructions: "repaired",
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation: [],
	});

	it("new traces: edit_goal opens a repair, the invalidation adds its modules, goal_repair_ended closes it", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").finish().begin("M2");
		b.raw({
			type: "intervention",
			intervention: {
				interventionId: "g1",
				kind: "edit_goal",
				at: 5,
				goal: { nodeId: "n2", planVersion: 1, before: contract("old"), after: contract("new") },
			},
		});
		expect(openGoalRepair(b.state())).toMatchObject({
			interventionId: "g1",
			nodeId: "n2",
			fromPlan: 1,
			at: 5,
			affected: [],
		});
		b.raw({
			type: "plan_version",
			plan: {
				version: 2,
				moduleOrder: ["M1", "M2"],
				author: "repair",
				rationale: "Goal n2 contract revised; related workflow adapted",
				createdAt: 0,
				cause: { kind: "goal_edit", nodeId: "n2", interventionId: "g1" },
			},
			modules: [repairModule("M2", "repair")],
		});
		b.raw({
			type: "attempts_invalidated",
			attemptIds: ["M2.1"],
			reason: "Goal n2 changed; recompute affected results",
			cause: "goal_edit",
			interventionId: "g1",
		});
		expect(openGoalRepair(b.state())?.affected).toEqual(["M2"]);
		b.raw({ type: "goal_repair_ended", interventionId: "g1", outcome: "applied", planVersion: 2, affected: ["M2"] });
		const state = b.state();
		expect(openGoalRepair(state)).toBeUndefined();
		expect(state.goalRepairs).toEqual([
			expect.objectContaining({ outcome: "applied", planVersion: 2, affected: ["M2"], endSeq: state.lastSeq }),
		]);
		expect(state.modules.M2?.latest.author).toBe("repair");
		expect(state.discarded).toEqual([]);
		expect(state.boundarySeq).toBe(state.lastSeq);
		// a failed repair keeps its error
		const failed = run().start().plan(["M1"]);
		failed.raw({
			type: "intervention",
			intervention: {
				interventionId: "g2",
				kind: "edit_goal",
				at: 0,
				goal: { nodeId: "M1", planVersion: 1, before: contract("a"), after: contract("b") },
			},
		});
		failed.raw({ type: "goal_repair_ended", interventionId: "g2", outcome: "failed", error: "Planner failed" });
		expect(failed.state().goalRepairs[0]).toMatchObject({ outcome: "failed", error: "Planner failed" });
	});

	it("older traces: a user plan with module versions, the goal reason and the post-success note make one applied repair", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").finish().begin("M2").edit("b.py").finish();
		const event: TraceEventBody = {
			type: "plan_version",
			plan: {
				version: 2,
				moduleOrder: ["M1", "M2"],
				author: "user",
				rationale: "Goal n2 contract revised; related workflow adapted",
				createdAt: 0,
			},
			modules: [repairModule("M2", "user")],
		};
		b.raw(event);
		b.raw({
			type: "attempts_invalidated",
			attemptIds: ["M2.1"],
			reason: "Goal n2 changed; recompute affected results",
		});
		b.raw({
			type: "intervention",
			intervention: {
				interventionId: "i7",
				kind: "edit_instructions",
				moduleId: "n2",
				note: "Goal n2 contract revised; related workflow repaired",
				at: 9,
			},
		});
		const state = b.state();
		expect(state.plans.at(-1)?.cause).toEqual({ kind: "goal_edit", nodeId: "n2" });
		expect(state.modules.M2?.latest.author).toBe("repair");
		// the event itself is not mutated (the panel re-reads it)
		expect(event.type === "plan_version" && [event.plan.cause, event.modules[0]?.author]).toEqual([undefined, "user"]);
		expect(state.attempts["M2.1"]?.invalidatedBy).toBe("goal_edit");
		expect(state.discarded).toEqual([]);
		expect(state.goalRepairs).toEqual([
			{
				interventionId: "i7",
				nodeId: "n2",
				seq: state.lastSeq,
				at: 9,
				fromPlan: 1,
				planVersion: 2,
				outcome: "applied",
				endSeq: state.lastSeq,
				affected: ["M2"],
				legacy: true,
			},
		]);
		expect(openGoalRepair(state)).toBeUndefined();
	});

	it("a redo's restored plan is classified, and its module versions keep their author", () => {
		const b = run().start().plan(["M1", "M2"]);
		b.raw({
			type: "plan_version",
			plan: {
				version: 2,
				moduleOrder: ["M1"],
				author: "user",
				rationale: "Restored the plan from before M1",
				createdAt: 0,
			},
			modules: [],
		});
		expect(b.state().plans.at(-1)?.cause).toEqual({ kind: "redo_restore", moduleId: "M1" });
		expect(b.state().plans[0]?.cause).toBeUndefined();
	});

	it("a host hold keeps its cause on the pending boundary", () => {
		const b = run().start().plan(["M1"]);
		b.raw({ type: "boundary_paused", boundaryId: "r1", boundary: "after_plan", cause: "goal_repair" });
		expect(b.state().pendingBoundary).toMatchObject({ boundaryId: "r1", cause: "goal_repair" });
		expect(decision(b.state())).toMatchObject({ boundary: "after_plan", next: "M1" });
	});

	it("a hold after a failed goal repair keeps plan 1 but is mid-run: after the last finished module, with its redo", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").finish().begin("M2");
		b.raw({
			type: "intervention",
			intervention: {
				interventionId: "g1",
				kind: "edit_goal",
				at: 0,
				goal: { nodeId: "M2", planVersion: 1, before: contract("a"), after: contract("b") },
			},
		});
		b.raw({ type: "attempt_ended", attemptId: "M2.1", status: "abandoned", cause: "goal_revision" });
		b.raw({ type: "goal_repair_ended", interventionId: "g1", outcome: "failed", error: "boom" });
		b.raw({ type: "boundary_paused", boundaryId: "r1", boundary: "after_plan", cause: "goal_repair_failed" });
		const state = b.state();
		expect(state.plans).toHaveLength(1);
		expect(decision(state)).toMatchObject({
			boundary: "after_plan",
			after: "M1",
			next: "M2",
			redo: { moduleId: "M1", attemptId: "M1.1" },
		});
	});

	it("a goal-edit invalidation without an intervention id joins the open repair; a run that ends mid-repair shows none open", () => {
		const b = run().start().plan(["M1", "M2"]).begin("M1").edit("a.py").finish();
		b.raw({
			type: "intervention",
			intervention: {
				interventionId: "g1",
				kind: "edit_goal",
				at: 0,
				goal: { nodeId: "M1", planVersion: 1, before: contract("a"), after: contract("b") },
			},
		});
		b.raw({
			type: "attempts_invalidated",
			attemptIds: ["M1.1"],
			reason: "Goal M1 changed; recompute affected results",
			cause: "goal_edit",
		});
		expect(openGoalRepair(b.state())).toMatchObject({ interventionId: "g1", affected: ["M1"] });
		// the process ended without goal_repair_ended (no outcome recorded): nothing is still revising
		b.end("aborted");
		const state = b.state();
		expect(state.goalRepairs[0]?.outcome).toBeUndefined();
		expect(openGoalRepair(state)).toBeUndefined();
	});
});

describe("describeEvent for the new events and fields", () => {
	it("words each one", () => {
		const state = run().start().plan(["M1"]).begin("M1").state();
		const at = (body: TraceEventBody) => describeEvent({ ...body, seq: 99, t: 0 } as TraceEvent, state).summary;
		expect(at({ type: "attempt_ended", attemptId: "M1.1", status: "abandoned", cause: "stop" })).toBe(
			"closed (stop) M1 → abandoned",
		);
		// older traces: the goal repair's close is not a finish_module either
		expect(
			at({ type: "attempt_ended", attemptId: "M1.1", status: "abandoned", summary: "Interrupted for goal revision" }),
		).toBe("closed (goal_revision) M1 → abandoned: Interrupted for goal revision");
		expect(at({ type: "attempt_ended", attemptId: "M1.1", status: "completed", summary: "Done" })).toBe(
			"finish_module M1 → completed: Done",
		);
		expect(
			at({ type: "attempts_invalidated", attemptIds: ["M1.1"], reason: "Goal n1 changed; recompute affected results" }),
		).toBe("Invalidated 1 attempt(s): Goal n1 changed; recompute affected results (goal_edit)");
		expect(at({ type: "attempts_invalidated", attemptIds: ["M1.1"], reason: "The overseer revised M1" })).toContain(
			"(redo)",
		);
		expect(
			at({
				type: "checkpoint",
				checkpoint: { checkpointId: "x", commit: "0123456789", kind: "run_end", planVersion: 1, createdAt: 0 },
			}),
		).toBe("Checkpoint 01234567 (run_end)");
		expect(at({ type: "boundary_paused", boundaryId: "r1", boundary: "after_plan", cause: "goal_repair" })).toBe(
			"Paused at after_plan (goal_repair)",
		);
		expect(at({ type: "intervention_delivered", interventionId: "n1", via: "prompt" })).toBe(
			"Delivered n1 to the agent via prompt",
		);
		expect(at({ type: "intervention_dropped", interventionId: "n1", reason: "stop" })).toBe("Not delivered: n1 (stop)");
		expect(at({ type: "goal_repair_ended", interventionId: "g1", outcome: "applied", planVersion: 2 })).toBe(
			"Goal repair applied (plan v2)",
		);
		expect(at({ type: "goal_repair_ended", interventionId: "g1", outcome: "failed", error: "boom" })).toBe(
			"Goal repair failed: boom",
		);
		expect(
			at({
				type: "intervention",
				intervention: {
					interventionId: "g1",
					kind: "edit_goal",
					at: 0,
					goal: {
						nodeId: "n2",
						planVersion: 1,
						before: { goal: "a", description: "", input: [], output: [] },
						after: { goal: "b", description: "", input: [], output: [] },
					},
				},
			}),
		).toBe("User edit_goal n2");
		expect(
			at({
				type: "planning_started",
				planningId: "p1",
				kind: "repair",
				nodeId: "n2",
				limits: { maxDepth: 8, maxNodes: 200 },
			}),
		).toBe("Planning p1 started (repair n2)");
		expect(
			at({
				type: "planning_step",
				planningId: "p1",
				purpose: "plan-node",
				path: "root.2",
				goal: "Server",
				outcome: "split",
				children: 3,
				checked: 2,
				pending: 3,
				durationMs: 1,
			}),
		).toBe('Planning p1: root.2 "Server" split into 3');
		expect(
			at({
				type: "planning_ended",
				planningId: "p1",
				status: "completed",
				checked: 23,
				calls: 23,
				usage: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0.04 },
				durationMs: 1,
			}),
		).toBe("Planning p1 completed (23 node(s), 23 call(s), $0.04)");
		expect(
			at({
				type: "module_tool_error",
				tool: "finish_module",
				toolCallId: "t1",
				moduleId: "M1",
				code: "missing_evidence",
				message: 'No evidence: "x"',
			}),
		).toBe('finish_module rejected for M1 (missing_evidence): No evidence: "x"');
		expect(
			at({ type: "run_ended", status: "aborted", reason: "shutdown", detail: "The server shut down (SIGTERM)" }),
		).toBe("Run aborted [shutdown] · The server shut down (SIGTERM)");
		const report = { missingActions: [], unattributedChanges: [], assignedActions: 4, unassignedActions: 1 };
		expect(at({ type: "audit", report: { ...report, blockedActions: 2 } })).toBe(
			"Audit: 1 unassigned action(s), 0 unattributed change(s), 0 missing, 2 blocked",
		);
		expect(at({ type: "audit", report })).toBe("Audit: 1 unassigned action(s), 0 unattributed change(s), 0 missing");
		expect(
			at({
				type: "action_started",
				action: {
					actionId: "x",
					attemptId: null,
					tool: "read",
					args: { path: "a.py" },
					startedAt: 0,
					blocked: "plan_first",
				},
			}),
		).toBe("read a.py (blocked: plan_first)");
		const repaired = {
			moduleId: "M1",
			version: 2,
			author: "repair" as const,
			createdAt: 0,
			title: "Module M1",
			purpose: "p",
			instructions: "Repaired steps",
			skills: [],
			inputs: [],
			outputs: [],
			dependsOn: [],
			validation: [],
		};
		expect(at({ type: "module_version", module: repaired })).toBe("M1 instructions v2 by goal repair: Repaired steps");
		expect(
			at({
				type: "plan_version",
				plan: {
					version: 2,
					moduleOrder: ["M1"],
					author: "repair",
					createdAt: 0,
					cause: { kind: "goal_edit", nodeId: "n2" },
				},
				modules: [repaired],
			}),
		).toBe("Plan v2 (goal repair after goal n2 changed): M1 Module M1");
		// older traces: the goal repair's plan is recognized by its rationale, a redo's restore names no goal
		expect(
			at({
				type: "plan_version",
				plan: {
					version: 2,
					moduleOrder: ["M1"],
					author: "user",
					rationale: "Goal n2 contract revised; related workflow adapted",
					createdAt: 0,
				},
				modules: [{ ...repaired, author: "user" }],
			}),
		).toBe("Plan v2 (user after goal n2 changed): M1 Module M1");
		expect(
			at({
				type: "plan_version",
				plan: {
					version: 2,
					moduleOrder: ["M1"],
					author: "user",
					rationale: "Restored the plan from before M1",
					createdAt: 0,
				},
				modules: [],
			}),
		).toBe("Plan v2 (user): M1 Module M1");
	});
});
