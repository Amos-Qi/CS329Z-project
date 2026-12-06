import { describe, expect, it } from "vitest";
import {
	type Action,
	computeFlags,
	criteria,
	currentAction,
	decision,
	displayStatus,
	fileStats,
	incompletePlanError,
	isBlocked,
	isIncompletePlan,
	pauseSlot,
	reduceTrace,
	STUCK_AFTER,
	type TraceEvent,
	type TraceEventBody,
} from "../src/index.ts";

/** A tiny trace builder: plan two modules, then script attempts and actions. */
function trace() {
	const events: TraceEvent[] = [];
	let actions = 0;
	const push = (body: TraceEventBody) =>
		events.push({ ...body, seq: events.length, t: 1000 * events.length } as TraceEvent);
	const version = (moduleId: string, validation: string[] = []) => ({
		moduleId,
		version: 1,
		author: "agent" as const,
		createdAt: 0,
		title: `Module ${moduleId}`,
		purpose: "p",
		instructions: "i",
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation,
	});
	const api = {
		events,
		start(workspace = "/ws") {
			push({ type: "run_started", run: { runId: "r", taskId: "t", model: "m", workspace }, prompt: "go" });
			return api;
		},
		plan() {
			push({
				type: "plan_version",
				plan: { version: 1, moduleOrder: ["M1", "M2"], author: "agent", createdAt: 0 },
				modules: [version("M1", ["works"]), version("M2")],
			});
			return api;
		},
		begin(moduleId: string) {
			push({
				type: "attempt_started",
				attempt: { attemptId: `${moduleId}.1`, moduleId, moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
			});
			return api;
		},
		act(tool: string, args: Record<string, unknown>, end: Partial<Action> & { attemptId?: string | null } = {}) {
			const actionId = `a${++actions}`;
			const attemptId = end.attemptId === undefined ? lastAttempt() : end.attemptId;
			push({
				type: "action_started",
				action: { actionId, attemptId, tool, args, startedAt: 0, isTest: end.isTest, blocked: end.blocked },
			});
			push({
				type: "action_ended",
				actionId,
				isError: end.isError ?? false,
				fileChanges: end.fileChanges,
				test: end.test,
			});
			return api;
		},
		edit(path: string, attemptId?: string | null) {
			return api.act("edit", { path }, { attemptId, fileChanges: [{ path, kind: "edit", patch: "@@\n-a\n+b\n+c" }] });
		},
		test(ok: boolean) {
			const test = { command: "pytest", passed: 3, failed: ok ? 0 : 1, ok };
			return api.act("bash", { command: "pytest" }, { isTest: true, isError: !ok, test });
		},
		finish(moduleId: string, fileChanges?: { path: string; kind: "diff"; patch?: string }[]) {
			push({
				type: "attempt_ended",
				attemptId: `${moduleId}.1`,
				status: "completed",
				validation: [{ criterion: "works", met: true }],
				endCheckpoint: fileChanges ? "c1" : undefined,
				fileChanges,
			});
			return api;
		},
		pause(boundary: "after_plan" | "before_start" | "after_finish", moduleId?: string) {
			push({ type: "boundary_paused", boundaryId: "b1", boundary, moduleId });
			return api;
		},
		/** Any event, e.g. one this builder has no helper for. */
		raw(body: TraceEventBody) {
			push(body);
			return api;
		},
		end(status: "completed" | "aborted" | "error", error?: string) {
			push({ type: "run_ended", status, error });
			return api;
		},
		state: () => reduceTrace(events),
	};
	function lastAttempt(): string | null {
		const started = events.findLast((e) => e.type === "attempt_started");
		const ended = events.findLast((e) => e.type === "attempt_ended");
		if (started?.type !== "attempt_started") return null;
		return ended && ended.seq > started.seq ? null : started.attempt.attemptId;
	}
	return api;
}

describe("derive", () => {
	it("verifies a module only by a passing test after its last edit", () => {
		const verified = trace().start().plan().begin("M1").edit("a.py").test(true).finish("M1").state();
		expect(displayStatus(verified, "M1")).toBe("verified");
		expect(criteria(verified, "M1")).toEqual([{ text: "works", status: "verified" }]);
		expect(computeFlags(verified)).toEqual([]);

		const stale = trace().start().plan().begin("M1").test(true).edit("a.py").finish("M1").state();
		expect(displayStatus(stale, "M1")).toBe("unverified");
		expect(criteria(stale, "M1")).toEqual([{ text: "works", status: "agent" }]);
		expect(computeFlags(stale).map((f) => f.rule)).toEqual(["unverified"]);

		const readOnly = trace().start().plan().begin("M1").act("read", { path: "a.py" }).finish("M1").state();
		expect(displayStatus(readOnly, "M1")).toBe("verified");
	});

	it("does not take a bash call the module gate refused as the command that changed files", () => {
		// the checkpoint shows a change no edit accounts for, so the last writing command is the edit point
		const diff = [{ path: "gen.py", kind: "diff" as const }];
		const ranThenTested = trace()
			.start()
			.plan()
			.begin("M1")
			.act("bash", { command: "python gen.py > out.py" })
			.test(true)
			.act("bash", { command: "rm out.py" }, { isError: true, blocked: "halted" })
			.finish("M1", diff)
			.state();
		expect(displayStatus(ranThenTested, "M1")).toBe("verified");
		expect(computeFlags(ranThenTested).map((f) => f.rule)).toEqual(["command_change"]);
		// a refused test call printed no summary, so it is no test run either
		const refusedTest = trace()
			.start()
			.plan()
			.begin("M1")
			.edit("a.py")
			.test(true)
			.act("bash", { command: "pytest" }, { isTest: true, isError: true, blocked: "halted" })
			.finish("M1")
			.state();
		expect(displayStatus(refusedTest, "M1")).toBe("verified");
	});

	it("flags failing tests, command changes, unassigned edits and stuck modules", () => {
		const failing = trace().start().plan().begin("M1").edit("a.py").test(false).state();
		expect(displayStatus(failing, "M1")).toBe("working");
		expect(computeFlags(failing).map((f) => f.rule)).toEqual(["tests_failing"]);

		const bash = trace()
			.start()
			.plan()
			.begin("M1")
			.edit("a.py")
			.act("bash", { command: "sed -i s/x/y/ b.py" })
			.test(true)
			.finish("M1", [
				{ path: "a.py", kind: "diff", patch: "-a\n+b" },
				{ path: "b.py", kind: "diff", patch: "-x\n+y" },
			])
			.state();
		expect(computeFlags(bash).map((f) => f.id)).toEqual(["command_change:M1.1:b.py"]);
		expect(fileStats(bash, bash.attempts["M1.1"] ?? null)).toEqual([
			{ path: "a.py", add: 1, del: 1, patch: "-a\n+b" },
			{ path: "b.py", add: 1, del: 1, patch: "-x\n+y" },
		]);

		const outside = trace()
			.start()
			.act("read", { path: "a.py" }, { attemptId: null })
			.plan()
			.edit("/ws/c.py", null)
			.state();
		expect(computeFlags(outside).map((f) => f.text)).toEqual(["Edit outside any module: c.py"]);

		const stuck = trace().start().plan().begin("M1");
		for (let i = 0; i < STUCK_AFTER + 1; i++) stuck.test(false);
		expect(computeFlags(stuck.state()).some((f) => f.rule === "stuck")).toBe(true);
	});

	it("places the pause marker and the decision card", () => {
		const t = trace().start();
		expect(pauseSlot(t.state())).toEqual({ after: null, boundary: "after_plan" });
		t.plan().begin("M1");
		expect(pauseSlot(t.state())).toMatchObject({ after: "M1", boundary: "after_finish" });
		t.edit("a.py").test(true).finish("M1");
		expect(pauseSlot(t.state())).toMatchObject({ after: "M1", boundary: "before_start", moduleId: "M2" });
		t.pause("after_finish", "M1");
		expect(pauseSlot(t.state())).toBeUndefined();
		expect(decision(t.state())).toMatchObject({ after: "M1", next: "M2", redo: { moduleId: "M1", attemptId: "M1.1" } });
	});
});

describe("derive: goal edits, incomplete plans, closed attempts and blocked calls", () => {
	const GOAL_REASON = "Goal n1 changed; recompute affected results";

	it("a goal edit's invalidation discards nothing: an unassigned edit inside the old window still flags", () => {
		for (const cause of [undefined, "goal_edit" as const]) {
			const t = trace().start().plan().begin("M1").edit("a.py").test(true).finish("M1");
			t.edit("stray.txt", null).begin("M2").edit("notes.md").test(true).finish("M2");
			t.raw({ type: "attempts_invalidated", attemptIds: ["M1.1", "M2.1"], reason: GOAL_REASON, cause });
			const state = t.state();
			expect(state.discarded).toEqual([]);
			expect([state.attempts["M1.1"]?.invalidatedBy, state.attempts["M2.1"]?.invalidatedBy]).toEqual([
				"goal_edit",
				"goal_edit",
			]);
			expect(computeFlags(state).map((f) => f.text)).toEqual(["Edit outside any module: stray.txt"]);
		}
	});

	it("after a goal edit the files stay, so their last writers stay valid for recorded dependencies", () => {
		const t = trace().start().plan().begin("M1").edit("notes.md").test(true).finish("M1");
		t.raw({ type: "attempts_invalidated", attemptIds: ["M1.1"], reason: GOAL_REASON });
		t.raw({
			type: "attempt_started",
			attempt: { attemptId: "M2.1", moduleId: "M2", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
		});
		t.act("read", { path: "notes.md" }, { attemptId: "M2.1" });
		expect(t.state().dependencies).toEqual([{ from: "M1", to: "M2", kind: "recorded", label: "notes.md" }]);
	});

	it("a redo's invalidation still discards its span and forgets its writes", () => {
		for (const cause of [undefined, "redo" as const]) {
			const t = trace().start().plan().begin("M1").edit("notes.md").test(true).finish("M1");
			t.edit("stray.txt", null);
			t.raw({ type: "attempts_invalidated", attemptIds: ["M1.1"], reason: "The overseer revised M1", cause });
			t.raw({
				type: "attempt_started",
				attempt: { attemptId: "M2.1", moduleId: "M2", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
			});
			t.act("read", { path: "notes.md" }, { attemptId: "M2.1" });
			const state = t.state();
			expect(state.attempts["M1.1"]?.invalidatedBy).toBe("redo");
			expect(state.discarded).toHaveLength(1);
			expect(computeFlags(state)).toEqual([]);
			expect(state.dependencies).toEqual([]);
		}
	});

	it("an older incomplete-plan error: the open module is unverified and flagged never finished", () => {
		const state = trace().start().plan().begin("M1").edit("a.py").end("error", incompletePlanError("M1")).state();
		expect(isIncompletePlan(state)).toBe(true);
		expect([state.endReason, state.endNext]).toEqual(["incomplete_plan", "M1"]);
		expect(displayStatus(state, "M1")).toBe("unverified");
		expect(computeFlags(state).map((f) => f.text)).toEqual(["M1 was never finished (no finish_module)"]);
	});

	it("a model error with a module open: stopped, not failed (the agent never said it failed), no flag", () => {
		const state = trace().start().plan().begin("M1").edit("a.py").end("error", "Model call failed: 529").state();
		expect(isIncompletePlan(state)).toBe(false);
		expect(state.endReason).toBeUndefined();
		expect(displayStatus(state, "M1")).toBe("stopped");
		expect(computeFlags(state)).toEqual([]);
	});

	it("an attempt closed as unfinished is unverified and flagged", () => {
		const t = trace().start().plan().begin("M1").edit("a.py");
		t.raw({ type: "attempt_ended", attemptId: "M1.1", status: "abandoned", cause: "unfinished" });
		t.raw({ type: "run_ended", status: "error", reason: "incomplete_plan", nextModule: "M1", error: "x" });
		const state = t.state();
		expect(state.attempts["M1.1"]?.closedBy).toBe("unfinished");
		expect(displayStatus(state, "M1")).toBe("unverified");
		expect(computeFlags(state).map((f) => f.id)).toEqual(["unverified:M1.1"]);
		expect(criteria(state, "M1")).toEqual([{ text: "works", status: "pending" }]);
	});

	it("a host read the gate refused is blocked: not the current action, no recorded dependency", () => {
		const gate =
			"[modules] Blocked: no module is active. Call plan_modules (if you have no plan yet) and start_module first; then retry this change.";
		const t = trace().start().plan().begin("M1").edit("notes.md").test(true).finish("M1");
		t.raw({
			type: "attempt_started",
			attempt: { attemptId: "M2.1", moduleId: "M2", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
		});
		// older servers: a failed host action with the gate's text
		t.raw({
			type: "action_started",
			action: { actionId: "h1", attemptId: "M2.1", tool: "read", args: { path: "x.md" }, startedAt: 0, source: "host" },
		});
		t.raw({ type: "action_ended", actionId: "h1", isError: true, resultPreview: gate });
		// newer servers: blocked from the start, so the refused read of notes.md records no dependency
		t.raw({
			type: "action_started",
			action: {
				actionId: "h2",
				attemptId: "M2.1",
				tool: "read",
				args: { path: "notes.md" },
				startedAt: 0,
				blocked: "no_module",
			},
		});
		t.raw({ type: "action_ended", actionId: "h2", isError: true, resultPreview: gate });
		const state = t.state();
		expect([state.actions.h1?.blocked, state.actions.h2?.blocked]).toEqual(["no_module", "no_module"]);
		expect(isBlocked(state.actions.h1 as Action)).toBe(true);
		expect(currentAction(state)).toBeUndefined();
		expect(state.dependencies).toEqual([]);
		// a host action that failed for another reason is not blocked
		t.raw({
			type: "action_started",
			action: { actionId: "h3", attemptId: "M2.1", tool: "edit", args: { path: "a.py" }, startedAt: 0, source: "host" },
		});
		t.raw({ type: "action_ended", actionId: "h3", isError: true, resultPreview: "Validation failed." });
		expect(t.state().actions.h3?.blocked).toBeUndefined();
		expect(currentAction(t.state())?.actionId).toBe("h3");
	});

	it("with no module active, a refused call after the plan is not the current action; a call that ran is", () => {
		const t = trace().start().plan();
		t.act("read", { path: "README.md" }, { attemptId: null });
		t.raw({
			type: "action_started",
			action: { actionId: "h1", attemptId: null, tool: "bash", args: { command: "ls" }, startedAt: 0, source: "host" },
		});
		t.raw({
			type: "action_ended",
			actionId: "h1",
			isError: true,
			resultPreview:
				"[modules] Blocked: no module is active. Call plan_modules (if you have no plan yet) and start_module first; then retry this change.",
		});
		const state = t.state();
		expect(state.actions.h1?.blocked).toBe("no_module");
		expect(currentAction(state)?.actionId).toBe("a1");
	});
});
