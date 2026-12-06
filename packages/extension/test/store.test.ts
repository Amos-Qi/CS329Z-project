import type { Checkpoint, FileChange, TraceEventBody } from "@vcm/protocol";
import { describe, expect, it } from "vitest";
import { closeOpenAttempts, takeCheckpoint } from "../src/attempts.ts";
import { parseTestRun } from "../src/capture.ts";
import {
	type CheckpointRequest,
	ModuleStore,
	type ModulesHost,
	type PlannedGoalInput,
	type PlannedModuleInput,
} from "../src/index.ts";

const DRAFT: PlannedModuleInput = {
	title: "Draft",
	purpose: "Write a draft",
	instructions: "Write a.txt",
	validation: ["a.txt exists"],
};
const FINISH: PlannedModuleInput = {
	title: "Finish",
	purpose: "Write b.txt",
	instructions: "Write b.txt",
	dependsOn: ["Draft"],
};
const MODULES = [DRAFT, FINISH];

function store() {
	const events: TraceEventBody[] = [];
	return { events, store: new ModuleStore((e) => events.push(e)) };
}

describe("ModuleStore", () => {
	it("preserves user-repaired contracts when the agent repeats its earlier proposal", () => {
		const { store: s } = store();
		s.plan(MODULES, "initial", "agent");
		s.plan(
			MODULES.map((module, i) => ({ ...module, id: `M${i + 1}`, instructions: "Repaired by the user" })),
			"repair",
			"user",
		);
		s.plan(
			MODULES.map((module, i) => ({ ...module, id: `M${i + 1}` })),
			"repeat",
			"agent",
		);
		expect(s.latest("M1")?.instructions).toBe("Repaired by the user");
	});
	it("links a goal tree's leaf titles to module ids and preserves it through revisions and restore", () => {
		const { store: s } = store();
		const tree = {
			goal: "Write the greeting files",
			children: [{ goal: "Prepare files", children: [{ goal: "Draft", input: ["request"] }, { goal: "Finish" }] }],
		};
		const first = s.plan(MODULES, "first", "agent", tree);
		expect(first.tree?.children[0]?.children.map((node) => node.moduleId)).toEqual(["M1", "M2"]);
		expect(first.tree?.children[0]?.children[0]?.input).toEqual(["request"]);
		const revised = s.plan(
			MODULES.map((m, i) => ({ ...m, id: `M${i + 1}` })),
			"same scope",
			"agent",
		);
		expect(revised.tree).toEqual(first.tree);
		s.plan([MODULES[0] as PlannedModuleInput], "new scope", "agent");
		expect(s.restorePlan(1, "undo")?.tree).toEqual(first.tree);
	});

	it("rejects hierarchies that omit or duplicate executable modules", () => {
		const { store: s, events } = store();
		expect(() => s.plan(MODULES, "bad", "agent", { goal: "Draft" })).toThrow("every planned module");
		expect(s.currentPlan).toBeUndefined();
		expect(events).toEqual([]);
		expect(() =>
			s.plan(MODULES, "bad", "agent", {
				goal: "Root",
				children: [{ goal: "Draft" }, { goal: "Draft" }, { goal: "Finish" }],
			}),
		).toThrow("more than once");
	});
	it("links goal trees within the constructor's limits (default 200 nodes, depth 16)", () => {
		const leaf: PlannedModuleInput = { id: "M1", title: "Leaf", purpose: "Leaf", instructions: "Leaf" };
		/** A single chain whose leaf (M1) is at `depth`. */
		const chain = (depth: number): PlannedGoalInput =>
			depth === 0 ? { goal: "Leaf", moduleId: "M1" } : { goal: `Level ${depth}`, children: [chain(depth - 1)] };
		const link =
			(s: ModuleStore, tree: PlannedGoalInput, modules = [leaf]) =>
			() =>
				s.plan(modules, "limits", "agent", tree);
		expect(link(new ModuleStore(() => {}), chain(16))).not.toThrow();
		expect(link(new ModuleStore(() => {}), chain(17))).toThrow("Goal tree exceeds the size or depth limit.");
		expect(link(new ModuleStore(() => {}, { treeDepth: 2 }), chain(2))).not.toThrow();
		expect(link(new ModuleStore(() => {}, { treeDepth: 2 }), chain(3))).toThrow("size or depth limit");
		const wide = (n: number) => {
			const modules = Array.from({ length: n }, (_, i) => ({ ...leaf, id: `M${i + 1}`, title: `G${i + 1}` }));
			const tree = { goal: "Root", children: modules.map((m) => ({ goal: m.title, moduleId: m.id })) };
			return { modules, tree };
		};
		// the root counts: two leaves are three nodes
		const fits = wide(2);
		expect(link(new ModuleStore(() => {}, { treeNodes: 3 }), fits.tree, fits.modules)).not.toThrow();
		const over = wide(3);
		const events: TraceEventBody[] = [];
		const s = new ModuleStore((e) => events.push(e), { treeNodes: 3 });
		expect(link(s, over.tree, over.modules)).toThrow("size or depth limit");
		expect(s.currentPlan).toBeUndefined();
		expect(events).toEqual([]);
	});

	it("a re-plan that repeats the agent's own definition keeps the overseer's edit", () => {
		const { store: s } = store();
		s.plan(MODULES, "first", "agent");
		s.applyEdits([{ moduleId: "M2", changes: { instructions: "Write b.txt IN CAPITALS" } }]);
		s.plan(
			MODULES.map((m, i) => ({ ...m, id: `M${i + 1}` })),
			"again",
			"agent",
		);
		expect(s.latest("M2")).toMatchObject({ version: 2, author: "user", instructions: "Write b.txt IN CAPITALS" });
		// a field the agent does change is the agent's; the overseer's other edits stay
		s.plan(
			[
				{ ...DRAFT, id: "M1" },
				{ ...FINISH, id: "M2", title: "Finish up" },
			],
			"rename",
			"agent",
		);
		expect(s.latest("M2")).toMatchObject({ version: 3, title: "Finish up", instructions: "Write b.txt IN CAPITALS" });
	});

	it("rewinding past a re-plan restores the definitions the agent changed after the checkpoint", async () => {
		const { store: s } = store();
		s.plan(MODULES, "first", "agent");
		const asOf = Date.now();
		await new Promise((r) => setTimeout(r, 5));
		s.plan(
			[
				{ ...DRAFT, id: "M1", instructions: "done" },
				{ ...FINISH, id: "M2", instructions: "done", dependsOn: [] },
			],
			"re-plan",
			"agent",
		);
		s.restorePlan(1, "Restored");
		const created = s.restoreVersions(asOf, "Restored");
		expect(created.map((v) => v.moduleId)).toEqual(["M1", "M2"]);
		expect(s.latest("M2")).toMatchObject({ version: 3, instructions: "Write b.txt", dependsOn: ["M1"] });
	});

	it("knows whether an edit changes anything", () => {
		const { store: s } = store();
		s.plan(MODULES, "first", "agent");
		expect(s.changes({ moduleId: "M2", changes: { instructions: "Write b.txt" } })).toBe(false);
		expect(s.changes({ moduleId: "M2", changes: { instructions: "Write c.txt" } })).toBe(true);
	});

	it("records why an attempt was closed without finish_module (closedBy, and cause on the event)", () => {
		const { store: s, events } = store();
		s.plan(MODULES, "first", "agent");
		s.startAttempt("M1", "e1", "c1");
		s.endAttempt("M1.1", { status: "abandoned", cause: "stop", endCheckpoint: "c2" });
		expect(s.attempt("M1.1")).toMatchObject({ status: "abandoned", closedBy: "stop", endCheckpoint: "c2" });
		expect(s.attempt("M1.1")).not.toHaveProperty("cause");
		expect(s.activeAttemptId).toBeNull();
		expect(events.at(-1)).toMatchObject({
			type: "attempt_ended",
			attemptId: "M1.1",
			status: "abandoned",
			cause: "stop",
		});
		// a finish_module end has no cause
		s.startAttempt("M2", "e2", "c2");
		s.endAttempt("M2.1", { status: "completed", summary: "done" });
		expect(s.attempt("M2.1")?.closedBy).toBeUndefined();
		expect(events.at(-1)).not.toHaveProperty("cause");
	});

	it("an attempt_started event keeps the attempt as it started after the attempt is closed or replaced", () => {
		// the server keeps the events it emitted in memory and sends them to panels that subscribe later
		const { store: s, events } = store();
		s.plan(MODULES, "first", "agent");
		s.startAttempt("M1", "e1", "c1");
		s.startAttempt("M2", "e2", "c2");
		s.endAttempt("M1.1", { status: "abandoned", cause: "stop", endCheckpoint: "c3", fileChanges: [] });
		s.invalidate(["M2.1"], "redo");
		const started = events.flatMap((e) => (e.type === "attempt_started" ? [e.attempt] : []));
		expect(started.map((a) => [a.attemptId, a.status, a.closedBy, a.endCheckpoint])).toEqual([
			["M1.1", "running", undefined, undefined],
			["M2.1", "running", undefined, undefined],
		]);
		expect(s.attempt("M1.1")).toMatchObject({ status: "abandoned", closedBy: "stop" });
		expect(s.attempt("M2.1")?.status).toBe("invalidated");
	});

	it("lists the open attempts in start order", () => {
		const { store: s } = store();
		s.plan(MODULES, "first", "agent");
		expect(s.openAttempts()).toEqual([]);
		s.startAttempt("M1", "e1", "c1");
		s.endAttempt("M1.1", { status: "completed" });
		s.startAttempt("M2", "e2", "c2");
		expect(s.openAttempts().map((a) => a.attemptId)).toEqual(["M2.1"]);
		s.invalidate(["M2.1"], "redo");
		expect(s.openAttempts()).toEqual([]);
	});

	it("invalidate applies ends only to listed attempts without an end checkpoint and emits cause/checkpoint", () => {
		const { store: s, events } = store();
		s.plan(MODULES, "first", "agent");
		const done: FileChange[] = [{ path: "a.txt", kind: "diff", patch: "" }];
		const cut: FileChange[] = [{ path: "b.txt", kind: "diff", patch: "" }];
		s.startAttempt("M1", "e1", "c1");
		s.endAttempt("M1.1", { status: "completed", endCheckpoint: "c2", fileChanges: done });
		s.startAttempt("M2", "e2", "c2");
		s.invalidate(["M1.1", "M2.1"], "The overseer revised M1", {
			cause: "redo",
			checkpoint: "pre",
			ends: [
				// an attempt that ended keeps its own end state (D7)
				{ attemptId: "M1.1", endCheckpoint: "pre", fileChanges: [] },
				// the running one gets the pre-redo state
				{ attemptId: "M2.1", endCheckpoint: "pre", fileChanges: cut },
				// not listed: ignored
				{ attemptId: "M9.1", endCheckpoint: "pre" },
			],
		});
		expect(s.attempt("M1.1")).toMatchObject({ status: "invalidated", endCheckpoint: "c2", fileChanges: done });
		expect(s.attempt("M2.1")).toMatchObject({ status: "invalidated", endCheckpoint: "pre", fileChanges: cut });
		expect(s.attempt("M2.1")?.endedAt).toBeTypeOf("number");
		expect(s.activeAttemptId).toBeNull();
		expect(events.at(-1)).toEqual({
			type: "attempts_invalidated",
			attemptIds: ["M1.1", "M2.1"],
			reason: "The overseer revised M1",
			cause: "redo",
			checkpoint: "pre",
			ends: [{ attemptId: "M2.1", endCheckpoint: "pre", fileChanges: cut }],
		});
		// without extras the event keeps its older shape
		s.startAttempt("M1", "e3", "c3");
		s.invalidate(["M1.2"], "redo");
		expect(events.at(-1)).toEqual({ type: "attempts_invalidated", attemptIds: ["M1.2"], reason: "redo" });
	});

	it("invalidateModules passes cause, intervention, checkpoint and ends through", () => {
		const { store: s, events } = store();
		s.plan(MODULES, "first", "agent");
		s.startAttempt("M1", "e1", "c1");
		s.invalidateModules(new Set(["M1"]), "Goal M1 changed; recompute affected results", {
			cause: "goal_edit",
			interventionId: "i3",
			checkpoint: "pre",
			ends: [{ attemptId: "M1.1", endCheckpoint: "pre", fileChanges: [] }],
		});
		expect(events.at(-1)).toMatchObject({
			type: "attempts_invalidated",
			attemptIds: ["M1.1"],
			cause: "goal_edit",
			interventionId: "i3",
			checkpoint: "pre",
			ends: [{ attemptId: "M1.1", endCheckpoint: "pre", fileChanges: [] }],
		});
		expect(s.attempt("M1.1")).toMatchObject({ status: "invalidated", endCheckpoint: "pre" });
	});

	it("a plan a redo restores records cause redo_restore", () => {
		const { store: s, events } = store();
		s.plan(MODULES, "first", "agent");
		s.plan([DRAFT], "smaller", "agent");
		const restored = s.restorePlan(1, "Restored the plan from before M1", "M1");
		expect(restored).toMatchObject({ version: 3, author: "user", cause: { kind: "redo_restore", moduleId: "M1" } });
		expect(events.at(-1)).toMatchObject({ type: "plan_version", plan: { cause: { kind: "redo_restore" } } });
		// without the module: the cause still says it was a redo's restore
		s.plan([DRAFT], "smaller again", "agent");
		expect(s.restorePlan(1, "undo")?.cause).toEqual({ kind: "redo_restore" });
	});
});

describe("ModuleStore.plan dependency checks", () => {
	const mod = (id: string, title: string, ...dependsOn: string[]): PlannedModuleInput => ({
		id,
		title,
		purpose: title,
		instructions: title,
		dependsOn,
	});

	it("rejects an unknown dependency, naming the module, the dependency and the plan's ids, and creates nothing", () => {
		const { store: s, events } = store();
		expect(() => s.plan([mod("M1", "Read"), mod("M2", "Write", "Index")], "bad", "agent")).toThrow(
			'Module M2 ("Write") depends on unknown module "Index". Modules in this plan: M1, M2.',
		);
		expect(s.currentPlan).toBeUndefined();
		expect(s.hasModule("M1")).toBe(false);
		expect(events).toEqual([]);
	});

	it("rejects a module that lists itself, by id or by title", () => {
		const { store: s, events } = store();
		expect(() => s.plan([mod("M1", "Read", "M1"), mod("M2", "Write")], "bad", "agent")).toThrow(
			'Module M1 ("Read") lists itself in dependsOn.',
		);
		expect(() => s.plan([mod("M1", "Read"), mod("M2", "Write", " write ")], "bad", "agent")).toThrow(
			'Module M2 ("Write") lists itself in dependsOn.',
		);
		expect(events).toEqual([]);
	});

	it("rejects a cycle, naming it, before any version", () => {
		const { store: s, events } = store();
		expect(() =>
			s.plan([mod("M1", "Read"), mod("M2", "Write", "M3"), mod("M3", "Index", "Write")], "bad", "agent"),
		).toThrow("The plan has a dependency cycle: M2 → M3 → M2.");
		expect(s.currentPlan).toBeUndefined();
		expect(events).toEqual([]);
	});

	it("rejects a dependency on a module an earlier plan dropped, and keeps the current plan", () => {
		const { store: s, events } = store();
		s.plan([mod("M1", "Read"), mod("M2", "Write", "M1")], "first", "agent");
		s.plan([mod("M2", "Write")], "drop M1", "agent");
		const count = events.length;
		expect(() => s.plan([mod("M2", "Write", "M1"), mod("M3", "Index")], "bad", "agent")).toThrow(
			'Module M2 ("Write") depends on unknown module "M1". Modules in this plan: M2, M3.',
		);
		expect(s.planVersion).toBe(2);
		expect(s.hasModule("M3")).toBe(false);
		expect(events).toHaveLength(count);
	});

	it("an agent re-plan that repeats its dependsOn keeps the overseer's only while it names this plan's modules without a cycle", () => {
		const { store: s } = store();
		s.plan([mod("M1", "Storage"), mod("M2", "Help"), mod("M3", "Report", "M1")], "v1", "agent");
		// a goal repair split M1
		s.plan(
			[mod("M1.1", "Storage A"), mod("M1.2", "Storage B"), mod("M2", "Help"), mod("M3", "Report", "M1.1", "M1.2")],
			"repair",
			"user",
		);
		s.plan([mod("M1", "Storage"), mod("M2", "Help"), mod("M3", "Report", "M1")], "v3", "agent");
		expect(s.latest("M3")?.dependsOn).toEqual(["M1"]);
		// still valid: kept
		s.plan([mod("M1", "Storage"), mod("M2", "Help"), mod("M3", "Report", "M2")], "user order", "user");
		s.plan([mod("M1", "Storage"), mod("M2", "Help"), mod("M3", "Report", "M1")], "v5", "agent");
		expect(s.latest("M3")?.dependsOn).toEqual(["M2"]);
		// kept, it would close a cycle with the agent's new dependency: the agent's
		s.plan([mod("M1", "Storage"), mod("M2", "Help", "M3"), mod("M3", "Report", "M1")], "v6", "agent");
		expect([s.latest("M2")?.dependsOn, s.latest("M3")?.dependsOn]).toEqual([["M3"], ["M1"]]);
	});

	it("resolves title dependencies case-insensitively", () => {
		const { store: s } = store();
		s.plan([DRAFT, { ...FINISH, dependsOn: ["  draft "] }], "first", "agent");
		expect(s.latest("M2")?.dependsOn).toEqual(["M1"]);
	});

	it("a rejected plan does not use up module ids", () => {
		const { store: s } = store();
		expect(() => s.plan([DRAFT, { ...FINISH, dependsOn: ["Nothing"] }], "bad", "agent")).toThrow("unknown module");
		expect(s.plan(MODULES, "first", "agent").moduleOrder).toEqual(["M1", "M2"]);
	});
});

describe("closeOpenAttempts", () => {
	/** A store with M1 running (started at checkpoint c1), and a host that records what it was asked. */
	function setup(host: Partial<ModulesHost> = {}) {
		const events: TraceEventBody[] = [];
		const requests: CheckpointRequest[] = [];
		const diffs: [string, string][] = [];
		const s = new ModuleStore((e) => events.push(e));
		s.plan(MODULES, "first", "agent");
		s.startAttempt("M1", "e1", "c1");
		const full: ModulesHost = {
			emit: (e) => events.push(e),
			boundary: async () => ({ action: "continue" }),
			checkpoint: async (request) => {
				requests.push(request);
				return { checkpointId: "end", commit: "c9", ...request, createdAt: 1 } as Checkpoint;
			},
			diffCheckpoints: async (from, to) => {
				diffs.push([from, to]);
				return [{ path: "a.txt", kind: "diff" } satisfies FileChange];
			},
			...host,
		};
		return { s, events, requests, diffs, host: full };
	}
	const types = (events: TraceEventBody[]) => events.map((e) => e.type);

	it("takes one run_end checkpoint and closes the open attempt with that end state", async () => {
		const { s, events, requests, diffs, host } = setup();
		events.length = 0;
		const result = await closeOpenAttempts(s, host, "stop", "leaf-7");
		expect(requests).toEqual([{ kind: "run_end", attemptId: "M1.1", sessionEntryId: "leaf-7", planVersion: 1 }]);
		expect(diffs).toEqual([["c1", "c9"]]);
		expect(types(events)).toEqual(["checkpoint", "attempt_ended"]);
		expect(events[0]).toMatchObject({ checkpoint: { kind: "run_end", commit: "c9", attemptId: "M1.1" } });
		expect(events[1]).toMatchObject({
			attemptId: "M1.1",
			status: "abandoned",
			cause: "stop",
			endCheckpoint: "c9",
			fileChanges: [{ path: "a.txt" }],
		});
		expect(result).toEqual({ checkpoint: expect.objectContaining({ commit: "c9" }), closed: ["M1.1"] });
		expect(s.openAttempts()).toEqual([]);
	});

	it("takes the checkpoint at every run end, also with nothing open", async () => {
		const { s, events, requests, host } = setup();
		s.endAttempt("M1.1", { status: "completed" });
		events.length = 0;
		const result = await closeOpenAttempts(s, host, "unfinished", null);
		expect(requests).toEqual([{ kind: "run_end", attemptId: undefined, sessionEntryId: null, planVersion: 1 }]);
		expect(types(events)).toEqual(["checkpoint"]);
		expect(result.closed).toEqual([]);
	});

	it("without a snapshot, closes the attempts without an end state", async () => {
		const { s, events, requests, host } = setup();
		events.length = 0;
		const result = await closeOpenAttempts(s, host, "shutdown", null, { snapshot: false });
		expect(requests).toEqual([]);
		expect(types(events)).toEqual(["attempt_ended"]);
		expect(events[0]).toMatchObject({ status: "abandoned", cause: "shutdown" });
		expect(s.attempt("M1.1")?.endCheckpoint).toBeUndefined();
		expect(result).toEqual({ checkpoint: undefined, closed: ["M1.1"], error: undefined });
	});

	it("a failed checkpoint still closes the attempts and is returned, not thrown", async () => {
		const { s, events, host } = setup({ checkpoint: () => Promise.reject(new Error("disk full")) });
		events.length = 0;
		const result = await closeOpenAttempts(s, host, "error", null);
		expect(types(events)).toEqual(["attempt_ended"]);
		expect(events[0]).toMatchObject({ status: "abandoned", cause: "error" });
		expect(result).toMatchObject({ closed: ["M1.1"], error: "disk full" });
		expect(result.checkpoint).toBeUndefined();
	});

	it("a failed diff keeps the end checkpoint", async () => {
		const { s, events, host } = setup({ diffCheckpoints: () => Promise.reject(new Error("no diff")) });
		events.length = 0;
		await closeOpenAttempts(s, host, "stop", null);
		expect(events[1]).toMatchObject({ endCheckpoint: "c9" });
		expect(s.attempt("M1.1")?.fileChanges).toBeUndefined();
	});

	it("a diff that throws before returning a promise does not escape either", async () => {
		const { s, events, host } = setup({
			diffCheckpoints: () => {
				throw new Error("no repo");
			},
		});
		events.length = 0;
		const result = await closeOpenAttempts(s, host, "stop", null);
		expect(result.closed).toEqual(["M1.1"]);
		expect(events[1]).toMatchObject({ status: "abandoned", cause: "stop", endCheckpoint: "c9" });
		expect(s.attempt("M1.1")?.fileChanges).toBeUndefined();
	});

	it("leaves an attempt that another caller closed while the snapshot ran (one attempt_ended)", async () => {
		let release!: () => void;
		const slow = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { s, events, host } = setup({
			checkpoint: async (request) => {
				await slow;
				return { checkpointId: "end", commit: "c9", ...request, createdAt: 1 } as Checkpoint;
			},
		});
		events.length = 0;
		// a run end waits for git; a host out of time closes the attempts without a snapshot meanwhile
		const ending = closeOpenAttempts(s, host, "stop", null);
		const fallback = await closeOpenAttempts(s, host, "shutdown", null, { snapshot: false });
		release();
		const late = await ending;
		expect(fallback.closed).toEqual(["M1.1"]);
		expect(late.closed).toEqual([]);
		expect(late.checkpoint?.commit).toBe("c9");
		expect(types(events)).toEqual(["attempt_ended", "checkpoint"]);
		expect(s.attempt("M1.1")?.closedBy).toBe("shutdown");
	});

	it("takeCheckpoint labels the checkpoint with its kind even when the host does not copy it", async () => {
		const { s, events, host } = setup({
			checkpoint: async (r) => ({ checkpointId: "x", commit: "c5", planVersion: r.planVersion, createdAt: 1 }),
		});
		events.length = 0;
		const cp = await takeCheckpoint(s, host, "run_end");
		expect(cp?.kind).toBe("run_end");
		expect(events).toEqual([{ type: "checkpoint", checkpoint: expect.objectContaining({ kind: "run_end" }) }]);
		// no checkpointer: nothing is emitted
		events.length = 0;
		expect(await takeCheckpoint(s, { ...host, checkpoint: undefined }, "run_end")).toBeUndefined();
		expect(events).toEqual([]);
	});
});

describe("parseTestRun", () => {
	it("is no test run when a successful command printed no counts", () => {
		expect(parseTestRun("pytest --fixtures", "cache -- scope: session\n", false)).toBeUndefined();
		// the last exit status wins (a test may print "exit code 0" itself)
		expect(
			parseTestRun("pytest", "test_exit: exit code 0 expected\n1 failed in 0.1s\n\nCommand exited with code 2", true),
		).toMatchObject({ failed: 1, exitCode: 2, ok: false });
		expect(parseTestRun("pytest", "ImportError while loading conftest", true)).toMatchObject({ ok: false });
		expect(parseTestRun("pytest -q", "3 passed in 0.1s", false)).toMatchObject({ passed: 3, ok: true });
	});

	it("reads the summary of Node's test runner", () => {
		const summary = (pass: number, fail: number, mark = "ℹ") =>
			[`${mark} tests ${pass + fail}`, `${mark} pass ${pass}`, `${mark} fail ${fail}`, `${mark} cancelled 0`].join(
				"\n",
			);
		expect(parseTestRun("npm test", `> snake@1.0.0 test\n> node --test\n\n✔ moves\n${summary(4, 0)}\n`, false)).toEqual(
			{
				command: "npm test",
				passed: 4,
				failed: 0,
				errors: 0,
				exitCode: undefined,
				ok: true,
			},
		);
		expect(parseTestRun("node --test", `✖ eats food\n${summary(3, 1)}\n`, true)).toMatchObject({
			passed: 3,
			failed: 1,
			ok: false,
		});
		expect(parseTestRun("node --test --test-reporter=tap", `${summary(2, 0, "#")}\n`, false)).toMatchObject({
			passed: 2,
			ok: true,
		});
		expect(parseTestRun("npm test", 'npm error Missing script: "test"', true)).toMatchObject({ ok: false });
		// pi's bash tool appends the exit status to a failing command's output
		expect(
			parseTestRun("node --test", `✖ eats food\n${summary(3, 1)}\n\n\nCommand exited with code 1`, true),
		).toMatchObject({ failed: 1, exitCode: 1, ok: false });
		// "3 passed" in a test name does not override Node's own summary
		expect(
			parseTestRun("npm test", `✔ shows 3 passed levels\n✔ ends after 2 failed moves\n${summary(2, 0)}\n`, false),
		).toMatchObject({ passed: 2, failed: 0, ok: true });
		// `| tail` keeps the failing tests Node lists after its summary, and hides the exit code
		const tail =
			"test at test/game.test.js:4:1\n✖ grows when eating food (1.2ms)\n  AssertionError [ERR_ASSERTION]: 3 !== 4\n";
		expect(parseTestRun("npm test 2>&1 | tail -20", tail, false)).toMatchObject({ failed: 1, ok: false });
		// Node's failing-tests list names leaf tests only, not the suite around them
		const listed =
			"▶ snake\n  ✖ grows (0.5ms)\n✖ snake (7ms)\n✖ failing tests:\n\ntest at a.test.js:2:50\n✖ grows (0.5ms)\n";
		expect(parseTestRun("npm test | tail -30", listed, false)).toMatchObject({ failed: 1, ok: false });
		// `| tail` that kept only the error properties of the last failure
		const props = "      at Test.run (node:internal/test_runner/test:1258:12) {\n    code: 'ERR_ASSERTION',\n  }\n";
		expect(parseTestRun("npm test | tail", props, false)).toMatchObject({ ok: false });
		expect(parseTestRun("node --test --test-reporter=tap | tail", "not ok 2 - grows\n  ---\n", false)).toMatchObject({
			failed: 1,
			ok: false,
		});
	});
});
