import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	blockKindOf,
	DEFAULT_KNOBS,
	GATE_TEXT,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { HALTED_LABEL, HALTED_REASON, MODULE_TOOLS, PAUSED_TEXT } from "../src/halt.ts";
import {
	type BoundaryDecision,
	type BoundaryRequest,
	createModulesExtension,
	MissingCriteriaError,
	type ModulesExtensionOptions,
	type ModulesHost,
} from "../src/index.ts";
import { createFauxSession, type FauxSession } from "../src/testing.ts";

function call(name: string, args: object) {
	return fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]), {
		stopReason: "toolUse",
	});
}

const PLAN = {
	rationale: "Explore first, then implement.",
	modules: [
		{
			title: "Explore",
			purpose: "Find where greetings live",
			instructions: "Read greet.txt",
			validation: ["Know the current greeting"],
		},
		{
			title: "Implement",
			purpose: "Write the new greeting",
			instructions: "Write hello.txt",
			dependsOn: ["Explore"],
			validation: ["hello.txt exists"],
		},
	],
};

/** A planner leaf answer with the done-when criterion protocol 2.2 requires. */
const LEAF = { splittable: false as const, validation: ["The leaf's check passes"] };

/** finish_module's validation for one criterion: met, with evidence. */
const checked = (criterion: string) => [{ criterion, met: true, evidence: "checked by the fixture" }];

/** A module for store.plan fixtures (with a criterion, as requireCriteria asks). */
const fixtureModule = (id: string) => ({ id, title: id, purpose: id, instructions: id, validation: [`${id} works`] });

describe("modules extension", () => {
	let ctx: FauxSession | undefined;
	afterEach(() => ctx?.cleanup());

	it("commits a repaired subtree atomically and invalidates consumers while preserving unrelated completed work", async () => {
		const extension = createModulesExtension({ emit: () => {}, boundary: async () => ({ action: "continue" }) });
		const { factory, store } = extension;
		const initial = ["M1.1", "M1.2", "M2", "M3"].map((id) => ({
			...fixtureModule(id),
			dependsOn: id === "M2" ? ["M1.1"] : [],
		}));
		store.plan(initial, "initial", "agent", {
			id: "root",
			goal: "Build app",
			children: [
				{
					id: "M1",
					goal: "Storage",
					children: [
						{ id: "M1.1", goal: "Read", moduleId: "M1.1" },
						{ id: "M1.2", goal: "Write", moduleId: "M1.2" },
					],
				},
				{ id: "M2", goal: "Render", moduleId: "M2" },
				{ id: "M3", goal: "Help", moduleId: "M3" },
			],
		});
		for (const id of ["M1.1", "M2", "M3"]) {
			const attempt = store.startAttempt(id, undefined);
			store.endAttempt(attempt.attemptId, { status: "completed" });
		}
		const spec = (goal: string) => ({ goal, description: goal, input: [], output: [goal] });
		ctx = await createFauxSession(factory, [fauxAssistantMessage(fauxText("Ready."))], {
			planDecisions: [{ splittable: true, children: [spec("Read SQL"), spec("Write SQL")] }, LEAF, LEAF],
		});
		await ctx.session.prompt("Build app");
		const edit = {
			planVersion: 1,
			nodeId: "M1",
			goal: "SQL storage",
			description: "Use SQLite",
			input: [],
			output: ["rows"],
		};
		const repaired = await extension.reviseGoal(edit);
		expect(repaired.plan.version).toBe(2);
		expect(repaired.plan.tree?.children[0]?.goal).toBe("SQL storage");
		expect(store.attempt("M1.1.1")?.status).toBe("invalidated");
		expect(store.attempt("M2.1")?.status).toBe("invalidated");
		expect(store.attempt("M3.1")?.status).toBe("completed");
		expect(store.latest("M3")?.version).toBe(1);
		expect((await extension.reviseGoal({ ...edit, planVersion: 2 })).affected).toEqual([]);
		await expect(extension.reviseGoal(edit)).rejects.toThrow("plan changed");
	});

	it("accepts and traces a nested goal tree submitted with plan_modules", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(factory, [
			call("plan_modules", {
				...PLAN,
				modules: [
					...PLAN.modules,
					{ title: "Verify", purpose: "Verify the result", instructions: "Read the changed greeting" },
				],
				tree: {
					goal: "Change the greeting",
					children: [
						{
							goal: "Greeting work",
							children: [
								{ goal: "Explore", moduleId: "Explore" },
								{ goal: "Implement", moduleId: "Implement" },
							],
						},
						{ goal: "Verify" },
					],
				},
			}),
			fauxAssistantMessage(fauxText("Plan ready.")),
		]);
		await ctx.session.prompt("Change the greeting.");
		expect(reduceTrace(events).plans[0]?.tree?.children[0]?.children.map((node) => node.moduleId)).toEqual([
			"M1.1",
			"M1.2",
		]);
	});

	it("builds the full tree with the model before publishing and pausing after the plan", async () => {
		const events: TraceEvent[] = [];
		const prompts: string[] = [];
		const spec = (goal: string, dependsOn: string[] = []) => ({
			goal,
			description: `Implement ${goal}`,
			input: [],
			output: [`${goal} works`],
			dependsOn,
		});
		let eventsAtFirstBoundary: TraceEvent[] | undefined;
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => {
				eventsAtFirstBoundary ??= [...events];
				expect(prompts).toHaveLength(7);
				expect(reduceTrace(events).plans[0]?.moduleOrder).toEqual(["M1.1", "M1.2.1", "M1.2.2", "M2"]);
				return { action: "continue" };
			},
		});
		ctx = await createFauxSession(
			factory,
			[
				call("plan_modules", { goal: "Short draft summary", rationale: "Decompose to individual operations" }),
				call("start_module", { id: "M1" }),
				call("start_module", { id: "M1.1" }),
				call("read", { path: "index.html" }),
				call("finish_module", {
					id: "M1.1",
					status: "failed",
					summary: "Fixture checks hierarchical module execution; no server was implemented.",
				}),
				fauxAssistantMessage(fauxText("Plan ready.")),
			],
			{
				planPrompts: prompts,
				planDecisions: [
					{ splittable: true, children: [spec("Server"), spec("UI", ["Server"])] },
					{ splittable: true, children: [spec("Serve static files"), spec("Leaderboard")] },
					{ splittable: false },
					{ splittable: false },
					{ splittable: true, children: [spec("Save scores"), spec("Read top five", ["Save scores"])] },
					{ splittable: false },
					{ splittable: false },
				],
			},
		);
		writeFileSync(join(ctx.dir, "index.html"), "Fixture page");
		await ctx.session.prompt("Build app");
		const state = reduceTrace(events);
		expect(prompts.map((prompt) => JSON.parse(prompt.split("\n").at(-1) as string).currentNode.goal)).toEqual([
			"Build app",
			"Server",
			"UI",
			"Serve static files",
			"Leaderboard",
			"Save scores",
			"Read top five",
		]);
		expect(state.plans[0]?.tree?.children[0]?.id).toBe("M1");
		expect(state.plans[0]?.tree?.children[0]?.children[1]?.children.map((child) => child.moduleId)).toEqual([
			"M1.2.1",
			"M1.2.2",
		]);
		expect(state.modules.M2?.latest.dependsOn).toEqual(["M1.1", "M1.2.1", "M1.2.2"]);
		expect(state.modules["M1.2.2"]?.latest.dependsOn).toEqual(["M1.2.1"]);
		expect(state.attempts["M1.1.1"]?.moduleId).toBe("M1.1");
		expect(state.actionsByAttempt["M1.1.1"]).toHaveLength(1);
		expect(state.attempts["M1.1"]).toBeUndefined();

		// planning progress: one planning, a step per model answer, ended before the gate
		const planning = events.filter((e) => e.type.startsWith("planning_"));
		expect(planning[0]).toEqual({
			type: "planning_started",
			planningId: "p1",
			kind: "plan",
			toolCallId: expect.any(String),
			limits: { maxDepth: 8, maxNodes: 200 },
			seq: expect.any(Number),
			t: expect.any(Number),
		});
		const steps = events.filter((e) => e.type === "planning_step");
		expect(steps.map((s) => [s.path, s.depth, s.goal, s.outcome, s.children, s.checked, s.pending])).toEqual([
			["root", 0, "Build app", "split", 2, 1, 2],
			["root.1", 1, "Server", "split", 2, 2, 3],
			["root.2", 1, "UI", "leaf", undefined, 3, 2],
			["root.1.1", 2, "Serve static files", "leaf", undefined, 4, 1],
			["root.1.2", 2, "Leaderboard", "split", 2, 5, 2],
			["root.1.2.1", 3, "Save scores", "leaf", undefined, 6, 1],
			["root.1.2.2", 3, "Read top five", "leaf", undefined, 7, 0],
		]);
		for (const s of steps) {
			expect(s).toMatchObject({
				planningId: "p1",
				purpose: "plan-node",
				usage: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 },
				model: expect.stringContaining("/"),
				durationMs: expect.any(Number),
			});
		}
		expect(planning.at(-1)).toMatchObject({
			type: "planning_ended",
			planningId: "p1",
			status: "completed",
			checked: 7,
			calls: 7,
			usage: { tokens: { total: 0 }, cost: 0 },
			planVersion: 1,
		});
		expect(planning.filter((e) => e.type === "planning_ended")).toHaveLength(1);
		const ended = events.findIndex((e) => e.type === "planning_ended");
		expect(ended).toBeGreaterThan(events.findIndex((e) => e.type === "plan_version"));
		expect(eventsAtFirstBoundary?.some((e) => e.type === "planning_ended")).toBe(true);
		expect(state.planning).toMatchObject([{ planningId: "p1", status: "completed", checked: 7, calls: 7 }]);
	});

	it("counts seeded draft goals without a step and sums the usage of every answer", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", PLAN), fauxAssistantMessage(fauxText("Plan ready."))],
			{
				planUsage: {
					input: 100,
					output: 20,
					cacheRead: 5,
					totalTokens: 125,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				},
			},
		);
		await ctx.session.prompt("Change the greeting.");
		const steps = events.filter((e) => e.type === "planning_step");
		// the root's two children come from the draft: only the two drafted modules were assessed
		expect(steps.map((s) => [s.path, s.goal, s.outcome, s.checked, s.pending])).toEqual([
			["root.1", "Explore", "leaf", 2, 1],
			["root.2", "Implement", "leaf", 3, 0],
		]);
		expect(steps[0]?.usage).toEqual({
			tokens: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, total: 125 },
			cost: 0.003,
		});
		const ended = events.find((e) => e.type === "planning_ended");
		expect(ended).toMatchObject({
			status: "completed",
			checked: 3,
			calls: 2,
			usage: { tokens: { input: 200, output: 40, cacheRead: 10, cacheWrite: 0, total: 250 } },
		});
		expect(ended?.type === "planning_ended" && ended.usage.cost).toBeCloseTo(0.006);
		expect(reduceTrace(events).planning[0]?.usage?.tokens.total).toBe(250);
	});

	it("records each malformed planner answer as invalid with its usage, asks the node once more, then fails", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		const prompts: string[] = [];
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
			{
				planDecisions: [() => "not json", () => "still not json"],
				planUsage: { output: 7, totalTokens: 7 },
				planPrompts: prompts,
			},
		);
		await ctx.session.prompt("Build app");
		const planning = events.filter((e) => e.type.startsWith("planning_"));
		const invalid = {
			type: "planning_step",
			purpose: "plan-node",
			path: "root",
			goal: "Build app",
			outcome: "invalid",
			error: expect.stringContaining("JSON"),
			checked: 0,
			pending: 0,
			usage: { tokens: { output: 7, total: 7 } },
		};
		expect(planning).toMatchObject([
			{ type: "planning_started", kind: "plan" },
			invalid,
			invalid,
			{
				type: "planning_ended",
				status: "failed",
				error: expect.stringMatching(/^Planning "Build app" \(root\) failed after 2 answers: .*JSON/),
				checked: 0,
				calls: 2,
				usage: { tokens: { output: 14, total: 14 } },
			},
		]);
		expect(prompts[1]).toContain("Your previous answer was rejected:");
		expect(planning.at(-1)).not.toHaveProperty("planVersion");
		expect(reduceTrace(events).plans).toEqual([]);
	});

	it("a corrected answer after a malformed one completes the plan; both answers are counted", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("Ok."))],
			{ planDecisions: [() => "```json\n{splittable: false}\n```", LEAF] },
		);
		await ctx.session.prompt("Build app");
		const steps = events.filter((e) => e.type === "planning_step");
		expect(steps.map((s) => [s.path, s.outcome, s.checked])).toEqual([
			["root", "invalid", 0],
			["root", "leaf", 1],
		]);
		expect(events.find((e) => e.type === "planning_ended")).toMatchObject({
			status: "completed",
			checked: 1,
			calls: 2,
			planVersion: 1,
		});
		expect(reduceTrace(events).plans[0]?.moduleOrder).toEqual([]);
	});

	it("the agent sees why a plan was rejected", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		const spec = (goal: string, dependsOn?: string[]) => ({
			goal,
			description: goal,
			input: [],
			output: [],
			dependsOn,
		});
		const selfDependent = { splittable: true, children: [spec("A"), spec("B", ["B"])] };
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
			{ planDecisions: [selfDependent, selfDependent] },
		);
		await ctx.session.prompt("Build app");
		const result = ctx.session.messages.find((m) => m.role === "toolResult" && m.toolName === "plan_modules");
		expect(JSON.stringify(result)).toContain("lists itself as a prerequisite");
		expect(JSON.stringify(result)).toContain("failed after 2 answers");
		expect(events.filter((e) => e.type === "plan_version")).toEqual([]);
		expect(events.filter((e) => e.type === "planning_step")).toMatchObject([
			{ path: "root", outcome: "invalid", error: 'Goal "B" lists itself as a prerequisite.' },
			{ path: "root", outcome: "invalid", error: 'Goal "B" lists itself as a prerequisite.' },
		]);
		expect(events.find((e) => e.type === "planning_ended")).toMatchObject({ status: "failed", calls: 2 });
	});

	it("keeps the rejection reason in the recorded errors when the user's request (the root goal) is long", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		const spec = (goal: string, dependsOn?: string[]) => ({
			goal,
			description: goal,
			input: [],
			output: [],
			dependsOn,
		});
		const cyclic = { splittable: true, children: [spec("A", ["B"]), spec("B", ["A"])] };
		const request = `Build a shop.\n\n${"Keep every price in cents and round half up. ".repeat(30)}`;
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", { goal: request, rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
			{ planDecisions: [cyclic, cyclic] },
		);
		await ctx.session.prompt(request);
		const steps = events.filter((e) => e.type === "planning_step");
		expect(steps).toHaveLength(2);
		for (const step of steps)
			expect(step).toMatchObject({ error: expect.stringMatching(/dependency cycle: A → B → A\.$/) });
		expect(events.find((e) => e.type === "planning_ended")).toMatchObject({
			status: "failed",
			error: expect.stringMatching(
				/^Planning "Build a shop\. Keep .*" \(root\) failed after 2 answers: .*cycle: A → B → A\.$/,
			),
		});
	});

	it("knob planNodeRetries 0: the first rejected answer fails the planning", async () => {
		const events: TraceEvent[] = [];
		const extension = createModulesExtension(
			{
				emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
				boundary: async () => ({ action: "continue" }),
			},
			{ knobs: { planNodeRetries: 0 } },
		);
		expect(extension.knobs.planNodeRetries).toBe(0);
		ctx = await createFauxSession(
			extension.factory,
			[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
			{ planDecisions: [() => "not json", { splittable: false }] },
		);
		await ctx.session.prompt("Build app");
		expect(events.filter((e) => e.type === "planning_step").map((e) => e.outcome)).toEqual(["invalid"]);
		expect(events.find((e) => e.type === "planning_ended")).toMatchObject({
			status: "failed",
			error: expect.stringContaining("failed after 1 answer:"),
			calls: 1,
		});
	});

	it("records a provider's error answer with its message and usage, and fails the planning", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		const spec = (goal: string) => ({ goal, description: goal, input: [], output: [goal] });
		// a real provider reports a failed request as an answer with stopReason "error", not by throwing
		const rateLimited = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" });
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
			{ planDecisions: [{ splittable: true, children: [spec("UI"), spec("Storage")] }, rateLimited] },
		);
		await ctx.session.prompt("Build app");
		const planning = events.filter((e) => e.type.startsWith("planning_"));
		expect(planning).toMatchObject([
			{ type: "planning_started", kind: "plan" },
			{ type: "planning_step", path: "root", outcome: "split", children: 2, checked: 1, pending: 2 },
			{
				type: "planning_step",
				path: "root.1",
				goal: "UI",
				outcome: "error",
				error: "429 Too Many Requests",
				checked: 1,
				pending: 2,
				usage: { tokens: { total: 0 }, cost: 0 },
			},
			{ type: "planning_ended", status: "failed", error: "429 Too Many Requests", checked: 1, calls: 2 },
		]);
		expect(reduceTrace(events).plans).toEqual([]);
		// the planner's provider failed, not the agent's call: no module_tool_error
		expect(events.filter((e) => e.type === "module_tool_error")).toEqual([]);
	});

	it("records a parsed answer that breaks the tree as invalid, for the first answer and the retry", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		const only = { goal: "Only child", description: "One", input: [], output: [] };
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
			{
				planDecisions: [
					{ splittable: true, children: [only] },
					{ splittable: true, children: [only] },
				],
			},
		);
		await ctx.session.prompt("Build app");
		const steps = events.filter((e) => e.type === "planning_step");
		const invalid = { path: "root", outcome: "invalid", error: "A split must produce at least two child subgoals." };
		expect(steps).toMatchObject([invalid, invalid]);
		expect(events.find((e) => e.type === "planning_ended")).toMatchObject({
			status: "failed",
			error: 'Planning "Build app" (root) failed after 2 answers: A split must produce at least two child subgoals.',
			calls: 2,
		});
		// the rejected plan_modules call, correlated with its planning by toolCallId
		const toolCallId = events.find((e) => e.type === "planning_started")?.toolCallId;
		expect(events.filter((e) => e.type === "module_tool_error")).toEqual([
			expect.objectContaining({
				tool: "plan_modules",
				toolCallId,
				code: "invalid_plan",
				message:
					'Planning "Build app" (root) failed after 2 answers: A split must produce at least two child subgoals.',
			}),
		]);
	});

	it("records an accepted answer that hits a limit as invalid, without asking again", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension(
			{
				emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
				boundary: async () => ({ action: "continue" }),
			},
			{ knobs: { maxDepth: 0 } },
		);
		const spec = (goal: string) => ({ goal, description: goal, input: [], output: [] });
		ctx = await createFauxSession(
			factory,
			[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
			{ planDecisions: [{ splittable: true, children: [spec("A"), spec("B")] }, { splittable: false }] },
		);
		await ctx.session.prompt("Build app");
		expect(events.filter((e) => e.type === "planning_step")).toMatchObject([
			{ path: "root", outcome: "invalid", error: "Plan tree exceeds maxDepth at root." },
		]);
		expect(events.find((e) => e.type === "planning_ended")).toMatchObject({
			status: "failed",
			error: "Plan tree exceeds maxDepth at root.",
			calls: 1,
		});
	});

	it("records a goal repair as a repair planning, and no planning for an unchanged goal", async () => {
		const events: TraceEvent[] = [];
		const extension = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		extension.store.plan(["M1", "M2"].map(fixtureModule), "initial", "agent", {
			id: "root",
			goal: "Build app",
			children: [
				{ id: "M1", goal: "Storage", moduleId: "M1" },
				{ id: "M2", goal: "Help", moduleId: "M2" },
			],
		});
		const spec = (goal: string) => ({ goal, description: goal, input: [], output: [goal] });
		ctx = await createFauxSession(extension.factory, [fauxAssistantMessage(fauxText("Ready."))], {
			planDecisions: [{ splittable: true, children: [spec("Read SQL"), spec("Write SQL")] }, LEAF, LEAF],
			planUsage: { input: 10, totalTokens: 10 },
		});
		await ctx.session.prompt("Build app");
		const edit = { planVersion: 1, nodeId: "M1", goal: "SQL storage", description: "SQLite", input: [], output: [] };
		await extension.reviseGoal(edit);
		const planning = events.filter((e) => e.type.startsWith("planning_"));
		expect(planning[0]).toMatchObject({ type: "planning_started", planningId: "p1", kind: "repair", nodeId: "M1" });
		expect(planning[0]).not.toHaveProperty("toolCallId");
		const steps = events.filter((e) => e.type === "planning_step");
		expect(steps.map((s) => [s.purpose, s.outcome, s.path, s.checked])).toEqual([
			["repair-review", "review", undefined, 0],
			["repair-decompose", "split", "root", 1],
			["repair-decompose", "leaf", "root.1", 2],
			["repair-decompose", "leaf", "root.2", 3],
		]);
		expect(planning.at(-1)).toMatchObject({
			type: "planning_ended",
			status: "completed",
			checked: 3,
			calls: 4,
			usage: { tokens: { input: 40, total: 40 } },
			planVersion: 2,
		});
		const count = events.length;
		await extension.reviseGoal({ ...edit, planVersion: 2 });
		expect(events.slice(count).filter((e) => e.type.startsWith("planning_"))).toEqual([]);
	});

	it("records a goal repair's rejected node answer as an invalid repair-decompose step and re-asks it", async () => {
		const events: TraceEvent[] = [];
		const extension = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		extension.store.plan(["M1", "M2"].map(fixtureModule), "initial", "agent", {
			id: "root",
			goal: "Build app",
			children: [
				{ id: "M1", goal: "Storage", moduleId: "M1" },
				{ id: "M2", goal: "Help", moduleId: "M2" },
			],
		});
		const spec = (goal: string, dependsOn?: string[]) => ({
			goal,
			description: goal,
			input: [],
			output: [goal],
			dependsOn,
		});
		ctx = await createFauxSession(extension.factory, [fauxAssistantMessage(fauxText("Ready."))], {
			planDecisions: [
				{ splittable: true, children: [spec("Read SQL", ["SQL storage"]), spec("Write SQL")] },
				{ splittable: true, children: [spec("Read SQL"), spec("Write SQL", ["Read SQL"])] },
				LEAF,
				LEAF,
			],
		});
		await ctx.session.prompt("Build app");
		const edit = { planVersion: 1, nodeId: "M1", goal: "SQL storage", description: "SQLite", input: [], output: [] };
		const repaired = await extension.reviseGoal(edit);
		expect(repaired.plan.version).toBe(2);
		expect(extension.store.latest("M1.2")?.dependsOn).toEqual(["M1.1"]);
		const steps = events.filter((e) => e.type === "planning_step");
		expect(steps.map((s) => [s.purpose, s.outcome, s.path])).toEqual([
			["repair-review", "review", undefined],
			["repair-decompose", "invalid", "root"],
			["repair-decompose", "split", "root"],
			["repair-decompose", "leaf", "root.1"],
			["repair-decompose", "leaf", "root.2"],
		]);
		expect(steps[1]).toMatchObject({ error: expect.stringContaining("a subgoal cannot wait for its own parent") });
		expect(events.find((e) => e.type === "planning_ended")).toMatchObject({ status: "completed", calls: 5 });
	});

	it("does not publish a partial tree when node assessment fails", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => {
				throw new Error("No boundary before a complete plan");
			},
		});
		ctx = await createFauxSession(
			factory,
			[
				call("plan_modules", { goal: "Build app", rationale: "Plan first" }),
				fauxAssistantMessage(fauxText("Could not plan.")),
			],
			{ planDecisions: [new Error("Planning provider failed")] },
		);
		await ctx.session.prompt("Build app");
		expect(reduceTrace(events).plans).toEqual([]);
		expect(JSON.stringify(ctx.session.messages)).toContain("Planning provider failed");
		// the provider threw: no answer, so no step; the call still counts
		expect(events.filter((e) => e.type === "planning_step")).toEqual([]);
		expect(events.filter((e) => e.type === "planning_ended")).toMatchObject([
			{ status: "failed", error: "Planning provider failed", checked: 0, calls: 1 },
		]);
		expect(reduceTrace(events).planning).toMatchObject([{ status: "failed", error: "Planning provider failed" }]);
	});

	it("records plan, attempts and attributed actions, and applies user edits at a boundary", async () => {
		const events: TraceEvent[] = [];
		const boundaries: BoundaryRequest[] = [];
		const { factory } = createModulesExtension({
			emit: (body: TraceEventBody) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			async boundary(request): Promise<BoundaryDecision> {
				boundaries.push(request);
				if (request.boundary === "before_start" && request.moduleId === "M2") {
					return {
						action: "continue",
						edits: [{ moduleId: "M2", changes: { instructions: "Write hello.txt containing exactly 'hi'" } }],
						note: "keep it short",
					};
				}
				return { action: "continue" };
			},
		});

		ctx = await createFauxSession(factory, [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("read", { path: "greet.txt" }),
			call("finish_module", {
				id: "M1",
				status: "completed",
				summary: "Greeting is 'hello'.",
				validation: [{ criterion: "Know the current greeting", met: true, evidence: "greet.txt says hello" }],
			}),
			call("start_module", { id: "M2" }),
			call("write", { path: "hello.txt", content: "hi" }),
			call("finish_module", {
				id: "M2",
				status: "completed",
				summary: "Wrote hello.txt.",
				validation: checked("hello.txt exists"),
			}),
			fauxAssistantMessage(fauxText("All done.")),
		]);
		writeFileSync(join(ctx.dir, "greet.txt"), "hello\n");

		await ctx.session.prompt("Change the greeting.");

		expect(readFileSync(join(ctx.dir, "hello.txt"), "utf8")).toBe("hi");
		expect(boundaries.map((b) => `${b.boundary}:${b.moduleId ?? ""}`)).toEqual([
			"after_plan:",
			"before_start:M1",
			"after_finish:M1",
			"before_start:M2",
			"after_finish:M2",
		]);

		const state = reduceTrace(events);
		expect(state.moduleOrder).toEqual(["M1", "M2"]);
		expect(state.modules.M2?.latest.dependsOn).toEqual(["M1"]);
		expect(state.modules.M2?.latest.author).toBe("user");
		expect(state.modules.M2?.versions).toHaveLength(2);
		expect(state.attemptOrder).toEqual(["M1.1", "M2.1"]);
		expect(state.attempts["M2.1"]?.moduleVersion).toBe(2);
		expect(state.modules.M1?.status).toBe("completed");
		expect(state.modules.M2?.status).toBe("completed");

		const [readAction, writeAction] = state.actionOrder.map((id) => state.actions[id]);
		expect(readAction?.tool).toBe("read");
		expect(readAction?.attemptId).toBe("M1.1");
		expect(writeAction?.tool).toBe("write");
		expect(writeAction?.attemptId).toBe("M2.1");
		expect(writeAction?.fileChanges).toEqual([{ path: "hello.txt", kind: "write" }]);
		expect(state.actionsByAttempt.unassigned).toEqual([]);
		expect(state.narration.at(-1)?.text).toBe("All done.");

		// The edited instructions and the note reached the agent through start_module's result.
		const startResult = ctx.session.messages.find(
			(m) => m.role === "toolResult" && m.toolName === "start_module" && JSON.stringify(m.content).includes("M2.1"),
		);
		expect(JSON.stringify(startResult)).toContain("exactly 'hi'");
		expect(JSON.stringify(startResult)).toContain("keep it short");
	});

	it("records actions outside a module as unassigned and reminds the agent", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(factory, [
			call("plan_modules", PLAN),
			call("write", { path: "stray.txt", content: "x" }),
			fauxAssistantMessage(fauxText("Oops.")),
		]);

		await ctx.session.prompt("Go.");

		const state = reduceTrace(events);
		expect(state.actionsByAttempt.unassigned).toHaveLength(1);
		const result = ctx.session.messages.find((m) => m.role === "toolResult" && m.toolName === "write");
		expect(JSON.stringify(result)).toContain("recorded as unassigned");
	});

	it("rejects starting a second module while one is active", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(factory, [
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("start_module", { id: "M2" }),
			fauxAssistantMessage(fauxText("Stopping.")),
		]);

		await ctx.session.prompt("Go.");

		const results = ctx.session.messages.filter((m) => m.role === "toolResult" && m.toolName === "start_module");
		expect(results).toHaveLength(2);
		expect(results[1] && "isError" in results[1] && results[1].isError).toBe(true);
		expect(JSON.stringify(results[1])).toContain("M1 is still active");
		expect(reduceTrace(events).attemptOrder).toEqual(["M1.1"]);
	});
	it("allows direct changes before the plan and reminds about shell writes", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(factory, [
			call("bash", { command: "ls" }),
			call("write", { path: "early.txt", content: "x" }),
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("bash", { command: "cat > a.txt <<'E'\nhi\nE" }),
			call("bash", { command: "python -m pytest -q" }),
			fauxAssistantMessage(fauxText("Stop.")),
		]);
		await ctx.session.prompt("Go.");

		const results = ctx.session.messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m));
		expect(results[0]).not.toContain("[modules]");
		expect(results[1]).not.toContain("[modules]");
		expect(results[4]).toContain("not with shell commands");
		expect(results[5]).not.toContain("[modules]");
		const state = reduceTrace(events);
		expect(state.actions[state.actionOrder[3] ?? ""]?.isTest).toBe(true);
	});

	it("blocks shell, read and write calls outside a module when the gate is on", async () => {
		const events: TraceEvent[] = [];
		const { factory } = createModulesExtension(
			{
				emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
				boundary: async () => ({ action: "continue" }),
			},
			{ gateEdits: true },
		);
		ctx = await createFauxSession(factory, [
			call("plan_modules", PLAN),
			call("write", { path: "early.txt", content: "x" }),
			call("bash", { command: "echo bypass > bypass.txt" }),
			call("read", { path: "greet.txt" }),
			fauxAssistantMessage(fauxText("Stop.")),
		]);
		await ctx.session.prompt("Go.");

		const result = ctx.session.messages.find((m) => m.role === "toolResult" && m.toolName === "write");
		expect(result && "isError" in result && result.isError).toBe(true);
		expect(JSON.stringify(result)).toContain("Blocked: no module is active");
		expect(existsSync(join(ctx.dir, "early.txt"))).toBe(false);
		expect(existsSync(join(ctx.dir, "bypass.txt"))).toBe(false);
		for (const name of ["bash", "read"]) {
			const blocked = ctx.session.messages.find((m) => m.role === "toolResult" && m.toolName === name);
			expect(JSON.stringify(blocked)).toContain("Blocked: no module is active");
		}
	});

	it("answers a simple question without a plan or boundary", async () => {
		const boundaries: BoundaryRequest[] = [];
		const { factory, store } = createModulesExtension({
			emit: () => {},
			boundary: async (request) => {
				boundaries.push(request);
				return { action: "continue" };
			},
		});
		ctx = await createFauxSession(factory, [fauxAssistantMessage(fauxText("4"))]);
		await ctx.session.prompt("What is 2 + 2?");
		expect(store.planVersion).toBe(0);
		expect(boundaries).toEqual([]);
		expect(JSON.stringify(ctx.session.messages.at(-1))).toContain("4");
	});

	it("allows two direct tool calls with the edit gate on and records their changes", async () => {
		const events: TraceEvent[] = [];
		const { factory, store } = createModulesExtension(
			{
				emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
				boundary: async () => {
					throw new Error("Simple tasks must not reach a module boundary");
				},
			},
			{ gateEdits: true },
		);
		ctx = await createFauxSession(factory, [
			call("write", { path: "hello.txt", content: "hi" }),
			call("read", { path: "hello.txt" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		await ctx.session.prompt("Create hello.txt containing hi and verify it.");
		expect(readFileSync(join(ctx.dir, "hello.txt"), "utf8")).toBe("hi");
		expect(store.planVersion).toBe(0);
		const state = reduceTrace(events);
		expect(state.actionOrder).toHaveLength(2);
		expect(state.actions[state.actionOrder[0] ?? ""]?.fileChanges).toEqual([{ path: "hello.txt", kind: "write" }]);
		expect(
			ctx.session.messages
				.filter((m) => m.role === "toolResult")
				.every((m) => !JSON.stringify(m).includes("[modules]")),
		).toBe(true);
	});

	it("gives a new simple prompt its own two-call allowance", async () => {
		const { factory } = createModulesExtension({
			emit: () => {},
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(factory, [
			call("write", { path: "one.txt", content: "1" }),
			call("read", { path: "one.txt" }),
			fauxAssistantMessage(fauxText("Done.")),
			call("write", { path: "two.txt", content: "2" }),
			call("read", { path: "two.txt" }),
			fauxAssistantMessage(fauxText("Done again.")),
		]);
		await ctx.session.prompt("Create one.txt and verify it.");
		await ctx.session.prompt("Now create two.txt and verify it.");
		expect(readFileSync(join(ctx.dir, "two.txt"), "utf8")).toBe("2");
		expect(ctx.session.messages.filter((m) => m.role === "toolResult" && m.isError)).toEqual([]);
	});

	it("enforces the direct-call limit within a single tool batch", async () => {
		const { factory } = createModulesExtension({
			emit: () => {},
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(factory, [
			fauxAssistantMessage(
				[
					fauxToolCall("write", { path: "one.txt", content: "1" }),
					fauxToolCall("write", { path: "two.txt", content: "2" }),
					fauxToolCall("write", { path: "three.txt", content: "3" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxText("Stopping to plan.")),
		]);
		await ctx.session.prompt("Do the work.");
		expect(existsSync(join(ctx.dir, "one.txt"))).toBe(true);
		expect(existsSync(join(ctx.dir, "two.txt"))).toBe(true);
		expect(existsSync(join(ctx.dir, "three.txt"))).toBe(false);
	});

	it("blocks a third direct call until the agent plans and starts a module", async () => {
		const { factory, store } = createModulesExtension({
			emit: () => {},
			boundary: async () => ({ action: "continue" }),
		});
		ctx = await createFauxSession(factory, [
			call("write", { path: "one.txt", content: "1" }),
			call("read", { path: "one.txt" }),
			call("write", { path: "blocked.txt", content: "3" }),
			call("plan_modules", PLAN),
			call("start_module", { id: "M1" }),
			call("write", { path: "planned.txt", content: "3" }),
			fauxAssistantMessage(fauxText("Done.")),
		]);
		await ctx.session.prompt("Do the work.");
		expect(existsSync(join(ctx.dir, "blocked.txt"))).toBe(false);
		expect(existsSync(join(ctx.dir, "planned.txt"))).toBe(true);
		expect(store.planVersion).toBe(1);
		const blocked = ctx.session.messages.find(
			(m) => m.role === "toolResult" && JSON.stringify(m).includes("more than two tool calls"),
		);
		expect(blocked && "isError" in blocked && blocked.isError).toBe(true);
	});

	describe("a boundary that stops the run", () => {
		// what the model would do next if the run went on after the stop
		const AFTER = call("write", { path: "after.txt", content: "x" });

		function batch(...calls: ReturnType<typeof fauxToolCall>[]) {
			return fauxAssistantMessage(calls, { stopReason: "toolUse" });
		}

		/** A host that does not abort the session itself on stop (the stock CLI, or one embedded in the TUI). */
		function stoppingHost(stopAt: (request: BoundaryRequest) => boolean, onHold?: () => Promise<void>) {
			const events: TraceEvent[] = [];
			const boundaries: BoundaryRequest[] = [];
			const { factory } = createModulesExtension({
				emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
				async boundary(request) {
					boundaries.push(request);
					if (!stopAt(request)) return { action: "continue" };
					await onHold?.();
					return { action: "stop" };
				},
			});
			return { factory, events, boundaries };
		}

		/** Text or tool calls from the model after its first `n` messages. */
		function actedAfter(session: FauxSession["session"], n: number) {
			return session.messages
				.filter((m) => m.role === "assistant")
				.slice(n)
				.flatMap((m) => (m as { content?: { type: string }[] }).content ?? [])
				.filter((block) => block.type === "text" || block.type === "toolCall");
		}

		it("blocks the rest of the batch and asks the model nothing more", async () => {
			const host = stoppingHost((r) => r.boundary === "before_start");
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				batch(fauxToolCall("start_module", { id: "M1" }), fauxToolCall("write", { path: "late.txt", content: "x" })),
				AFTER,
			]);
			await ctx.session.prompt("Go.");

			expect(existsSync(join(ctx.dir, "late.txt"))).toBe(false);
			expect(existsSync(join(ctx.dir, "after.txt"))).toBe(false);
			expect(actedAfter(ctx.session, 2)).toEqual([]);
			expect(reduceTrace(host.events).actionOrder).toHaveLength(0);
		});

		it("ends the run when a call before the boundary already ran", async () => {
			const host = stoppingHost((r) => r.boundary === "after_finish");
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				batch(
					fauxToolCall("write", { path: "early.txt", content: "x" }),
					fauxToolCall("finish_module", {
						id: "M1",
						status: "completed",
						summary: "x",
						validation: checked("Know the current greeting"),
					}),
				),
				AFTER,
			]);
			await ctx.session.prompt("Go.");

			expect(existsSync(join(ctx.dir, "early.txt"))).toBe(true);
			expect(existsSync(join(ctx.dir, "after.txt"))).toBe(false);
			expect(actedAfter(ctx.session, 3)).toEqual([]);
		});

		it("ends the run when pi rejects a call in the batch", async () => {
			const host = stoppingHost((r) => r.boundary === "before_start");
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				batch(fauxToolCall("start_module", { id: "M1" }), fauxToolCall("write", { path: "no-content.txt" })),
				AFTER,
			]);
			await ctx.session.prompt("Go.");

			expect(existsSync(join(ctx.dir, "after.txt"))).toBe(false);
			expect(actedAfter(ctx.session, 2)).toEqual([]);
		});

		it("does not start the next module in the same batch", async () => {
			const host = stoppingHost((r) => r.boundary === "after_finish");
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				batch(
					fauxToolCall("finish_module", {
						id: "M1",
						status: "completed",
						summary: "x",
						validation: checked("Know the current greeting"),
					}),
					fauxToolCall("start_module", { id: "M2" }),
				),
				AFTER,
			]);
			await ctx.session.prompt("Go.");

			expect(host.boundaries.map((b) => `${b.boundary}:${b.moduleId ?? ""}`)).toEqual([
				"after_plan:",
				"before_start:M1",
				"after_finish:M1",
			]);
			expect(reduceTrace(host.events).attemptOrder).toEqual(["M1.1"]);
		});

		it("ends the run when a message was queued while the boundary was held", async () => {
			const host = stoppingHost(
				(r) => r.boundary === "before_start",
				async () => {
					await ctx?.session.steer("[Overseer] Note: also check the docs");
				},
			);
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				AFTER,
			]);
			await ctx.session.prompt("Go.");

			expect(existsSync(join(ctx.dir, "after.txt"))).toBe(false);
			expect(actedAfter(ctx.session, 2)).toEqual([]);
		});

		it("a sibling skipped after the stop reads HALTED_REASON on the next run", async () => {
			const host = stoppingHost((r) => r.boundary === "before_start");
			const late = fauxToolCall("write", { path: "late.txt", content: "x" }, { id: "late-write" });
			const sent: Message[][] = [];
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				batch(fauxToolCall("start_module", { id: "M1" }), late),
				(context) => {
					sent.push([...context.messages]);
					return fauxAssistantMessage(fauxText("Waiting for instructions."));
				},
			]);
			await ctx.session.prompt("Go.");
			await ctx.session.prompt("Continue.");

			// the faux provider does not run pi-ai's transform, so this is exactly what the context hook inserted
			const context = sent[0] ?? [];
			const filled = context.findIndex((m) => m.role === "toolResult" && m.toolCallId === late.id);
			expect(context[filled]).toMatchObject({
				toolName: "write",
				isError: true,
				content: [{ type: "text", text: HALTED_REASON }],
			});
			expect(context[filled - 1]).toMatchObject({
				role: "toolResult",
				toolName: "start_module",
				content: [{ type: "text", text: PAUSED_TEXT }],
			});
			expect(context[filled + 1]).toMatchObject({ role: "user", content: [{ type: "text", text: "Continue." }] });
			// only what the model reads changes: the session, the workspace and the trace do not
			expect(ctx.session.messages.some((m) => m.role === "toolResult" && m.toolCallId === late.id)).toBe(false);
			expect(existsSync(join(ctx.dir, "late.txt"))).toBe(false);
			expect(reduceTrace(host.events).actionOrder).toHaveLength(0);
		});

		it("the empty message after a stopped batch is labelled", async () => {
			const host = stoppingHost((r) => r.boundary === "after_finish");
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				batch(
					fauxToolCall("write", { path: "early.txt", content: "x" }),
					fauxToolCall("finish_module", {
						id: "M1",
						status: "completed",
						summary: "x",
						validation: checked("Know the current greeting"),
					}),
				),
				AFTER,
			]);
			await ctx.session.prompt("Go.");

			const labelled = { role: "assistant", content: [], stopReason: "aborted", errorMessage: HALTED_LABEL };
			expect(ctx.session.messages.at(-1)).toMatchObject(labelled);
			// pi replaces the message in place, so the session file stores the label too
			expect(ctx.session.sessionManager.getBranch().at(-1)).toMatchObject({ type: "message", message: labelled });
			expect(host.events.filter((e) => e.type === "assistant_text")).toEqual([]);
		});

		it("leaves the aborted message of an abort that is not a boundary stop alone", async () => {
			// the host lets the boundary continue but aborts the run, as Esc in the TUI would
			const { factory } = createModulesExtension({
				emit: () => {},
				async boundary(request) {
					if (request.boundary === "before_start") void ctx?.session.abort();
					return { action: "continue" };
				},
			});
			ctx = await createFauxSession(factory, [call("plan_modules", PLAN), call("start_module", { id: "M1" }), AFTER]);
			await ctx.session.prompt("Go.");

			// pi's own empty message (stopReason "error", "This operation was aborted" in pi 1.4.0): the shape the
			// label would match, but the abort is not ours
			const last = ctx.session.messages.at(-1);
			expect(last).toMatchObject({ role: "assistant", content: [] });
			expect(["aborted", "error"]).toContain(last?.role === "assistant" ? last.stopReason : undefined);
			expect(last).not.toMatchObject({ errorMessage: HALTED_LABEL });
			expect(existsSync(join(ctx.dir, "after.txt"))).toBe(false);
		});

		it("runs again normally after the stop", async () => {
			let stops = 1;
			const host = stoppingHost((r) => r.boundary === "before_start" && stops-- > 0);
			ctx = await createFauxSession(host.factory, [
				call("plan_modules", PLAN),
				batch(fauxToolCall("start_module", { id: "M1" }), fauxToolCall("write", { path: "late.txt", content: "x" })),
				call("start_module", { id: "M1" }),
				call("write", { path: "again.txt", content: "y" }),
				fauxAssistantMessage(fauxText("Done.")),
			]);
			await ctx.session.prompt("Go.");
			await ctx.session.prompt("Continue.");

			expect(existsSync(join(ctx.dir, "late.txt"))).toBe(false);
			expect(readFileSync(join(ctx.dir, "again.txt"), "utf8")).toBe("y");
		});
	});

	describe("protocol knobs", () => {
		const spec = (goal: string) => ({ goal, description: goal, input: [], output: [goal] });

		/** An extension whose trace is collected, with a host that always continues. */
		function recorder(options?: ModulesExtensionOptions) {
			const events: TraceEvent[] = [];
			const extension = createModulesExtension(
				{
					emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
					boundary: async () => ({ action: "continue" }),
				},
				options,
			);
			return { events, extension };
		}

		function toolResults(session: FauxSession["session"]) {
			return session.messages.flatMap((m) => (m.role === "toolResult" ? [m] : []));
		}

		const lastText = (result: { content: unknown } | undefined) => {
			const content = (result?.content ?? []) as { type: string; text?: string }[];
			return content.at(-1)?.text;
		};

		it("extension.knobs reports the effective values (aliases mapped, explicit knobs win)", () => {
			const host = { emit: () => {}, boundary: async (): Promise<BoundaryDecision> => ({ action: "continue" }) };
			// the library's own gate default is "off"; everything else is DEFAULT_KNOBS
			expect(createModulesExtension(host).knobs).toEqual({ ...DEFAULT_KNOBS, gate: "off" });
			expect(
				createModulesExtension(host, { gateEdits: true, requirePlan: true, remindUnassigned: false }).knobs,
			).toEqual({ ...DEFAULT_KNOBS, gate: "all", requirePlan: true, remindUnassigned: false });
			expect(
				createModulesExtension(host, { gateEdits: true, knobs: { gate: "edits", prePlanCalls: 3, maxNodes: 50 } })
					.knobs,
			).toEqual({ ...DEFAULT_KNOBS, gate: "edits", prePlanCalls: 3, maxNodes: 50 });
			// a knob given as undefined is unset: the alias (or the library default) stays
			expect(createModulesExtension(host, { gateEdits: true, knobs: { gate: undefined } }).knobs.gate).toBe("all");
			const server = createModulesExtension(host, { knobs: DEFAULT_KNOBS }).knobs;
			expect(server).toEqual(DEFAULT_KNOBS);
			expect(Object.isFrozen(server)).toBe(true);
			expect(() => createModulesExtension(host, { knobs: { maxNodes: 0 } })).toThrow("maxNodes");
		});

		it("honours maxNodes and maxDepth from the knobs, and reports them on the planning", async () => {
			const { events, extension } = recorder({ knobs: { maxNodes: 3, maxDepth: 5 } });
			ctx = await createFauxSession(
				extension.factory,
				[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
				{ planDecisions: [{ splittable: true, children: [spec("A"), spec("B"), spec("C")] }] },
			);
			await ctx.session.prompt("Build app");
			const result = toolResults(ctx.session).find((m) => m.toolName === "plan_modules");
			expect(result?.isError).toBe(true);
			expect(JSON.stringify(result)).toContain("Plan tree exceeds maxNodes");
			expect(events.filter((e) => e.type === "plan_version")).toEqual([]);
			expect(events.find((e) => e.type === "planning_started")).toMatchObject({
				limits: { maxDepth: 5, maxNodes: 3 },
			});
			expect(events.find((e) => e.type === "planning_ended")).toMatchObject({ status: "failed" });
		});

		it("gives the store the knobs' tree limits (nodes = maxNodes, depth = 2 × maxDepth)", () => {
			const { extension } = recorder({ knobs: { maxDepth: 1, maxNodes: 4 } });
			const modules = ["M1", "M2", "M3"].map(fixtureModule);
			const leaf = (id: string) => ({ goal: id, moduleId: id });
			// depth 2 (twice maxDepth) is allowed
			expect(() =>
				extension.store.plan(modules.slice(0, 2), "deep", "agent", {
					goal: "Root",
					children: [{ goal: "Group", children: [leaf("M1"), leaf("M2")] }],
				}),
			).not.toThrow();
			// depth 3 is not
			expect(() =>
				extension.store.plan(modules.slice(0, 1), "deeper", "agent", {
					goal: "Root",
					children: [{ goal: "A", children: [{ goal: "B", children: [leaf("M1")] }] }],
				}),
			).toThrow("size or depth limit");
			// five nodes are more than maxNodes
			expect(() =>
				extension.store.plan(modules, "wide", "agent", {
					goal: "Root",
					children: [{ goal: "Group", children: [leaf("M1"), leaf("M2")] }, leaf("M3")],
				}),
			).toThrow("size or depth limit");
		});

		it("passes the limits to a goal repair's rebuilt subtree", async () => {
			const { events, extension } = recorder({ knobs: { maxNodes: 3 } });
			extension.store.plan(["M1", "M2"].map(fixtureModule), "initial", "agent", {
				id: "root",
				goal: "Build app",
				children: [
					{ id: "M1", goal: "Storage", moduleId: "M1" },
					{ id: "M2", goal: "Help", moduleId: "M2" },
				],
			});
			ctx = await createFauxSession(extension.factory, [fauxAssistantMessage(fauxText("Ready."))], {
				planDecisions: [{ splittable: true, children: [spec("Read"), spec("Write"), spec("Index")] }],
			});
			await ctx.session.prompt("Build app");
			const edit = { planVersion: 1, nodeId: "M1", goal: "SQL storage", description: "SQLite", input: [], output: [] };
			await expect(extension.reviseGoal(edit)).rejects.toThrow("Plan tree exceeds maxNodes.");
			expect(events.find((e) => e.type === "planning_started")).toMatchObject({
				kind: "repair",
				limits: { maxDepth: 8, maxNodes: 3 },
			});
			expect(extension.store.planVersion).toBe(1);
		});

		it("rejects more draft modules than maxDraftModules", async () => {
			const { events, extension } = recorder({ knobs: { maxDraftModules: 1 } });
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				fauxAssistantMessage(fauxText("Could not plan.")),
			]);
			await ctx.session.prompt("Go.");
			const result = toolResults(ctx.session).find((m) => m.toolName === "plan_modules");
			expect(result?.isError).toBe(true);
			expect(extension.store.planVersion).toBe(0);
			// pi validated the parameters before execute: no planning began
			expect(events.filter((e) => e.type === "plan_version" || e.type === "planning_started")).toEqual([]);
		});

		it("remind policy lets a third pre-plan call run and reminds on the write", async () => {
			const { events, extension } = recorder({ gateEdits: true, knobs: { prePlanPolicy: "remind" } });
			ctx = await createFauxSession(extension.factory, [
				call("read", { path: "a.txt" }),
				call("bash", { command: "ls" }),
				call("write", { path: "third.txt", content: "3" }),
				fauxAssistantMessage(fauxText("Done.")),
			]);
			writeFileSync(join(ctx.dir, "a.txt"), "a");
			await ctx.session.prompt("Do the work.");
			expect(readFileSync(join(ctx.dir, "third.txt"), "utf8")).toBe("3");
			const results = toolResults(ctx.session);
			expect(results.map((m) => m.isError)).toEqual([false, false, false]);
			expect(JSON.stringify(results.slice(0, 2))).not.toContain("[modules]");
			expect(lastText(results[2])).toBe(
				"[modules] Note: there is no module plan yet, so this change is recorded outside any module. Call plan_modules, then start_module, before changing files.",
			);
			const state = reduceTrace(events);
			expect(state.actionOrder).toHaveLength(3);
			expect(state.actionOrder.some((id) => state.actions[id]?.blocked)).toBe(false);
		});

		it("prePlanCalls 0 blocks the first call with the plan text", async () => {
			const { events, extension } = recorder({ knobs: { prePlanCalls: 0 } });
			ctx = await createFauxSession(extension.factory, [
				call("read", { path: "a.txt" }),
				fauxAssistantMessage(fauxText("I will plan first.")),
			]);
			await ctx.session.prompt("Do the work.");
			const [result] = toolResults(ctx.session);
			expect(result?.isError).toBe(true);
			expect(lastText(result)).toBe(
				"[modules] This request needs a module plan before any tool call. Break the work into subgoals and call plan_modules, then start_module, before continuing.",
			);
			expect(events.filter((e) => e.type === "action_started").map((e) => e.action.blocked)).toEqual(["plan_required"]);
		});

		it("prePlanCalls 1 allows one call and words the block in the singular", async () => {
			const { extension } = recorder({ knobs: { prePlanCalls: 1 } });
			ctx = await createFauxSession(extension.factory, [
				call("write", { path: "one.txt", content: "1" }),
				call("write", { path: "two.txt", content: "2" }),
				fauxAssistantMessage(fauxText("I will plan first.")),
			]);
			await ctx.session.prompt("Do the work.");
			expect(existsSync(join(ctx.dir, "one.txt"))).toBe(true);
			expect(existsSync(join(ctx.dir, "two.txt"))).toBe(false);
			expect(lastText(toolResults(ctx.session)[1])).toContain("This request needs more than one tool call.");
		});

		it("gate 'edits' blocks write but not read after a plan with no active module", async () => {
			const { events, extension } = recorder({ knobs: { gate: "edits" } });
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("read", { path: "greet.txt" }),
				call("bash", { command: "echo x > shell.txt" }),
				call("write", { path: "w.txt", content: "x" }),
				fauxAssistantMessage(fauxText("Stop.")),
			]);
			writeFileSync(join(ctx.dir, "greet.txt"), "hello\n");
			await ctx.session.prompt("Go.");
			const results = toolResults(ctx.session).filter((m) => !MODULE_TOOLS.has(m.toolName));
			expect(results.map((m) => [m.toolName, m.isError])).toEqual([
				["read", false],
				["bash", false],
				["write", true],
			]);
			// a shell write is not blocked: it runs, recorded as unassigned, with the reminder
			expect(existsSync(join(ctx.dir, "shell.txt"))).toBe(true);
			expect(lastText(results[1])).toContain("recorded as unassigned");
			expect(existsSync(join(ctx.dir, "w.txt"))).toBe(false);
			expect(lastText(results[2])).toContain("Blocked: no module is active");
			const state = reduceTrace(events);
			expect(state.actionOrder.map((id) => [state.actions[id]?.tool, state.actions[id]?.blocked])).toEqual([
				["read", undefined],
				["bash", undefined],
				["write", "no_module"],
			]);
		});
	});

	describe("blocked calls", () => {
		function recorder(options?: ModulesExtensionOptions) {
			const events: TraceEvent[] = [];
			const extension = createModulesExtension(
				{
					emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
					boundary: async () => ({ action: "continue" }),
				},
				options,
			);
			return { events, extension };
		}

		/**
		 * The calls the server would record itself: run.ts records a call from pi's tool_execution_end only when no
		 * action_started with its id is in the trace yet (calls pi rejected before any extension hook).
		 */
		function hostRecorded(session: FauxSession["session"], events: TraceEvent[]): string[] {
			const ids: string[] = [];
			session.subscribe((event) => {
				if (event.type !== "tool_execution_end" || MODULE_TOOLS.has(event.toolName) || event.parentToolCallId) return;
				if (!events.some((e) => e.type === "action_started" && e.action.actionId === event.toolCallId))
					ids.push(event.toolCallId);
			});
			return ids;
		}

		it("a gated read emits blocked once and the server records no duplicate", async () => {
			const { events, extension } = recorder({ gateEdits: true });
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("read", { path: "greet.txt" }),
				fauxAssistantMessage(fauxText("Stop.")),
			]);
			writeFileSync(join(ctx.dir, "greet.txt"), "hello\n");
			const byHost = hostRecorded(ctx.session, events);
			await ctx.session.prompt("Go.");

			const started = events.filter((e) => e.type === "action_started");
			expect(started).toHaveLength(1);
			const action = started[0]?.action;
			expect(action).toMatchObject({
				tool: "read",
				attemptId: null,
				args: { path: "greet.txt" },
				blocked: "no_module",
			});
			expect(action).not.toHaveProperty("isTest");
			const reason =
				"[modules] Blocked: no module is active. Call plan_modules (if you have no plan yet) and start_module first; then retry this change.";
			expect(events.filter((e) => e.type === "action_ended")).toMatchObject([
				{ actionId: action?.actionId, isError: true, resultPreview: reason },
			]);
			expect(blockKindOf(reason)).toBe("no_module");
			expect(byHost).toEqual([]);
			// the reducer reads it as a refused call that ended: nothing open, nothing touched
			const state = reduceTrace(events);
			expect(state.actions[action?.actionId ?? ""]).toMatchObject({ blocked: "no_module", isError: true });
			expect(state.actions[action?.actionId ?? ""]?.endedAt).toEqual(expect.any(Number));
			// what the agent read is unchanged
			const result = ctx.session.messages.find((m) => m.role === "toolResult" && m.toolName === "read");
			expect(result && "isError" in result && result.isError).toBe(true);
			expect(JSON.stringify(result)).toContain(reason);
		});

		it("records the pre-plan block (today's text) and the benchmark's plan-first block with their kinds", async () => {
			const preplan = recorder();
			ctx = await createFauxSession(preplan.extension.factory, [
				call("write", { path: "one.txt", content: "1" }),
				call("read", { path: "one.txt" }),
				call("write", { path: "three.txt", content: "3" }),
				fauxAssistantMessage(fauxText("Stopping to plan.")),
			]);
			const byHost = hostRecorded(ctx.session, preplan.events);
			await ctx.session.prompt("Do the work.");
			const text =
				"[modules] This request needs more than two tool calls. Break the remaining work into subgoals and call plan_modules, then start_module, before continuing.";
			const blocked = preplan.events.filter((e) => e.type === "action_started" && e.action.blocked);
			expect(blocked.map((e) => e.type === "action_started" && [e.action.tool, e.action.blocked])).toEqual([
				["write", "plan_required"],
			]);
			expect(preplan.events.findLast((e) => e.type === "action_ended")).toMatchObject({
				isError: true,
				resultPreview: text,
			});
			expect(byHost).toEqual([]);
			ctx.cleanup();

			const bench = recorder({ requirePlan: true });
			ctx = await createFauxSession(bench.extension.factory, [
				call("read", { path: "a.txt" }),
				call("write", { path: "early.txt", content: "x" }),
				fauxAssistantMessage(fauxText("Planning next.")),
			]);
			writeFileSync(join(ctx.dir, "a.txt"), "a");
			await ctx.session.prompt("Fix the bug.");
			expect(existsSync(join(ctx.dir, "early.txt"))).toBe(false);
			const state = reduceTrace(bench.events);
			expect(state.actionOrder.map((id) => [state.actions[id]?.tool, state.actions[id]?.blocked])).toEqual([
				["read", undefined],
				["write", "plan_first"],
			]);
			expect(blockKindOf(state.actions[state.actionOrder[1] ?? ""]?.resultPreview)).toBe("plan_first");
		});

		it("every refusal text starts with its GATE_TEXT prefix", () => {
			expect(blockKindOf(HALTED_REASON)).toBe("halted");
			expect(HALTED_REASON.startsWith(GATE_TEXT.halted)).toBe(true);
		});

		it("records a call after a boundary stop as blocked 'halted'; a module tool is refused unrecorded", async () => {
			const events: TraceEvent[] = [];
			// pi 1.4.0 skips the rest of a sequential batch once a boundary aborts it, so drive the hooks directly,
			// as a host whose abort does not end the batch would
			type Tool = { name: string; execute: (...args: unknown[]) => Promise<unknown> };
			const tools = new Map<string, Tool>();
			const handlers = new Map<string, (event: unknown) => unknown>();
			const stopping = createModulesExtension(
				{
					emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
					boundary: async () => ({ action: "stop" }),
				},
				{ gateEdits: true },
			);
			stopping.factory({
				registerTool: (tool: Tool) => tools.set(tool.name, tool),
				on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
			} as unknown as ExtensionAPI);
			stopping.store.plan([fixtureModule("M1")], "plan", "agent");
			let aborts = 0;
			const toolContext = { abort: () => aborts++ };
			await expect(
				tools.get("start_module")?.execute("s1", { id: "M1" }, undefined, undefined, toolContext),
			).resolves.toMatchObject({ terminate: true });
			expect(aborts).toBe(1);

			const toolCall = handlers.get("tool_call");
			const refused = { block: true, reason: HALTED_REASON, terminate: true };
			const write = {
				type: "tool_call",
				toolCallId: "w1",
				toolName: "write",
				input: { path: "late.txt", content: "x" },
			};
			expect(toolCall?.(write)).toEqual(refused);
			expect(
				toolCall?.({ type: "tool_call", toolCallId: "s2", toolName: "start_module", input: { id: "M1" } }),
			).toEqual(refused);
			const state = reduceTrace(events);
			expect(state.actionOrder).toEqual(["w1"]);
			expect(state.actions.w1).toMatchObject({
				tool: "write",
				attemptId: null,
				args: { path: "late.txt" },
				blocked: "halted",
				isError: true,
				resultPreview: HALTED_REASON,
			});
			expect(state.actions.w1?.endedAt).toEqual(expect.any(Number));
		});
	});
	describe("done-when criteria and evidence (protocol 2.2)", () => {
		/** An extension whose trace is collected, with a host that always continues. */
		function recorder(options?: ModulesExtensionOptions, host: Partial<ModulesHost> = {}) {
			const events: TraceEvent[] = [];
			const extension = createModulesExtension(
				{
					emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
					boundary: async () => ({ action: "continue" }),
					...host,
				},
				options,
			);
			return { events, extension };
		}

		function results(session: FauxSession["session"], tool: string) {
			return session.messages.flatMap((m) => (m.role === "toolResult" && m.toolName === tool ? [m] : []));
		}

		const textOf = (result: { content: unknown } | undefined) =>
			((result?.content ?? []) as { type: string; text?: string }[]).map((block) => block.text ?? "").join("\n");

		const toolErrors = (events: TraceEvent[]) => events.flatMap((e) => (e.type === "module_tool_error" ? [e] : []));

		it("finish_module rejects a completed module whose criterion lacks evidence, naming it", async () => {
			const boundaries: string[] = [];
			const { events, extension } = recorder(undefined, {
				checkpoint: async (request) => {
					boundaries.push(`${request.boundary}:${request.attemptId ?? ""}`);
					return undefined;
				},
			});
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("finish_module", {
					id: "M1",
					status: "completed",
					summary: "Read it.",
					validation: checked("Know the current greeting"),
				}),
				call("start_module", { id: "M2" }),
				call("write", { path: "hello.txt", content: "hi" }),
				call("finish_module", {
					id: "M2",
					status: "completed",
					summary: "Wrote it.",
					validation: [{ criterion: "hello.txt exists", met: true, evidence: "Done" }],
				}),
				// the attempt is still running, so the corrected finish goes through
				call("finish_module", {
					id: "M2",
					status: "completed",
					summary: "Wrote it.",
					validation: [{ criterion: "hello.txt exists", met: true, evidence: "cat hello.txt printed hi" }],
				}),
				fauxAssistantMessage(fauxText("Done.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			const finishes = results(ctx.session, "finish_module");
			expect(finishes.map((m) => m.isError)).toEqual([false, true, false]);
			expect(textOf(finishes[1])).toBe(
				'finish_module for M2 needs one result with evidence per done-when criterion. No evidence: "hello.txt exists". Give each as { criterion, met, evidence }, where evidence is the command you ran and what it printed, or what you checked.',
			);
			expect(toolErrors(events)).toEqual([
				{
					type: "module_tool_error",
					tool: "finish_module",
					toolCallId: finishes[1]?.toolCallId,
					moduleId: "M2",
					attemptId: "M2.1",
					code: "missing_evidence",
					message: textOf(finishes[1]),
					seq: expect.any(Number),
					t: expect.any(Number),
				},
			]);
			// rejected before the checkpoint and the end: one after_finish checkpoint per accepted finish, and M2.1
			// ended once, by the corrected finish, with no warnings
			expect(boundaries.filter((b) => b.startsWith("after_finish"))).toEqual([
				"after_finish:M1.1",
				"after_finish:M2.1",
			]);
			const ended = events.filter((e) => e.type === "attempt_ended" && e.attemptId === "M2.1");
			expect(ended).toHaveLength(1);
			expect(ended[0]).not.toHaveProperty("protocolWarnings");
			const state = reduceTrace(events);
			expect(state.attemptOrder).toEqual(["M1.1", "M2.1"]);
			expect(state.modules.M2?.status).toBe("completed");
		});

		it("after finishRejectLimit rejections the finish is accepted with a warning", async () => {
			const { events, extension } = recorder({ knobs: { finishRejectLimit: 1 } });
			const bare = call("finish_module", { id: "M1", status: "completed", summary: "Read it." });
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				bare,
				bare,
				fauxAssistantMessage(fauxText("Stopping.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			const finishes = results(ctx.session, "finish_module");
			expect(finishes.map((m) => m.isError)).toEqual([true, false]);
			expect(textOf(finishes[0])).toContain('Missing: "Know the current greeting".');
			expect(toolErrors(events).map((e) => e.code)).toEqual(["missing_evidence"]);
			const warnings = ['Finished without a result for "Know the current greeting" after 1 rejected finish'];
			expect(events.find((e) => e.type === "attempt_ended")).toMatchObject({
				attemptId: "M1.1",
				status: "completed",
				protocolWarnings: warnings,
			});
			expect(reduceTrace(events).attempts["M1.1"]?.protocolWarnings).toEqual(warnings);
		});

		it("records a module tool call pi refuses before it runs (arguments that fail the schema), without a code", async () => {
			const { events, extension } = recorder();
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("finish_module", {
					id: "M1",
					status: "completed",
					summary: "Read it.",
					validation: [{ criterion: "Know the current greeting", met: "yes", evidence: "cat hello.txt printed hi" }],
				}),
				call("finish_module", { id: "M1", status: "done", summary: "Read it." }),
				call("finish_module", {
					id: "M1",
					status: "completed",
					summary: "Read it.",
					validation: checked("Know the current greeting"),
				}),
				fauxAssistantMessage(fauxText("Done.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			const finishes = results(ctx.session, "finish_module");
			expect(finishes.map((m) => m.isError)).toEqual([true, true, false]);
			const refused = toolErrors(events);
			expect(refused.map((e) => [e.tool, e.toolCallId, e.moduleId, e.attemptId, e.code])).toEqual([
				["finish_module", finishes[0]?.toolCallId, "M1", "M1.1", undefined],
				["finish_module", finishes[1]?.toolCallId, "M1", "M1.1", undefined],
			]);
			expect(refused.map((e) => e.message)).toEqual([textOf(finishes[0]), textOf(finishes[1])]);
			expect(refused[0]?.message).toContain('Validation failed for tool "finish_module"');
			expect(refused[0]).not.toHaveProperty("code");
			// the refused calls left the attempt running: the corrected finish ends it
			expect(reduceTrace(events).attempts["M1.1"]?.status).toBe("completed");
		});

		it("records a plan_modules call pi refuses during a module without the module's attempt", async () => {
			const { events, extension } = recorder();
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("plan_modules", { rationale: "Again.", modules: "all of them" }),
				fauxAssistantMessage(fauxText("Stopping.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			const refused = toolErrors(events);
			expect(refused.map((e) => e.tool)).toEqual(["plan_modules"]);
			expect(refused[0]?.message).toContain('Validation failed for tool "plan_modules"');
			// a planning call belongs to no attempt, even while one runs
			expect(refused[0]).not.toHaveProperty("attemptId");
		});

		it("a criterion reported twice is no evidence for the criterion left out", async () => {
			const { events, extension } = recorder();
			const greeting = checked("Know the current greeting")[0];
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				// M1 has two criteria (the overseer's edit, as in the test above)
				() => {
					extension.store.applyEdits([
						{ moduleId: "M1", changes: { validation: ["Know the current greeting", "Know who reads it"] } },
					]);
					return call("finish_module", {
						id: "M1",
						status: "completed",
						summary: "Read it.",
						validation: [greeting, { ...greeting, evidence: "read greet.txt a second time" }],
					});
				},
				fauxAssistantMessage(fauxText("Stopping.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			const finishes = results(ctx.session, "finish_module");
			expect(finishes.map((m) => m.isError)).toEqual([true]);
			expect(textOf(finishes[0])).toContain('Missing: "Know who reads it".');
			expect(toolErrors(events).map((e) => e.code)).toEqual(["missing_evidence"]);
		});

		it("finishRejectLimit 0 accepts at once and records the warning", async () => {
			const { events, extension } = recorder({ knobs: { finishRejectLimit: 0 } });
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("finish_module", {
					id: "M1",
					status: "completed",
					summary: "Read it.",
					validation: [{ criterion: "Know the current greeting", met: true, evidence: " n/a " }],
				}),
				fauxAssistantMessage(fauxText("Stopping.")),
			]);
			await ctx.session.prompt("Change the greeting.");
			expect(toolErrors(events)).toEqual([]);
			expect(events.find((e) => e.type === "attempt_ended")).toMatchObject({
				protocolWarnings: ['Finished without evidence for "Know the current greeting"'],
			});
		});

		it("a failed module may leave criteria unreported, but a result it gives needs evidence", async () => {
			const { events, extension } = recorder();
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				call("finish_module", {
					id: "M1",
					status: "failed",
					summary: "Could not read greet.txt.",
					validation: [{ criterion: "Know the current greeting", met: false, evidence: "-" }],
				}),
				call("finish_module", { id: "M1", status: "failed", summary: "Could not read greet.txt." }),
				fauxAssistantMessage(fauxText("Stopping.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			const finishes = results(ctx.session, "finish_module");
			expect(finishes.map((m) => m.isError)).toEqual([true, false]);
			expect(textOf(finishes[0])).toContain(
				'finish_module for M1 needs evidence for each result it reports (a failed module may leave criteria unreported). No evidence: "Know the current greeting".',
			);
			expect(events.find((e) => e.type === "attempt_ended")).toMatchObject({ attemptId: "M1.1", status: "failed" });
			expect(events.find((e) => e.type === "attempt_ended")).not.toHaveProperty("protocolWarnings");
		});

		it("a criterion edited mid-module is checked against the latest version", async () => {
			const { events, extension } = recorder();
			const reported = (...criteria: string[]) => ({
				id: "M1",
				status: "completed",
				summary: "Read it.",
				validation: criteria.flatMap(checked),
			});
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				call("start_module", { id: "M1" }),
				// the overseer adds a criterion while M1 runs (the server's Run.edit applies edits to the store)
				() => {
					extension.store.applyEdits([
						{ moduleId: "M1", changes: { validation: ["Know the current greeting", "Know who reads it"] } },
					]);
					return call("finish_module", reported("Know the current greeting"));
				},
				call("finish_module", reported("Know the current greeting", "Know who reads it")),
				fauxAssistantMessage(fauxText("Stopping.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			const finishes = results(ctx.session, "finish_module");
			expect(finishes.map((m) => m.isError)).toEqual([true, false]);
			expect(textOf(finishes[0])).toContain('Missing: "Know who reads it".');
			// the attempt started on version 1; the check used version 2
			const state = reduceTrace(events);
			expect(state.attempts["M1.1"]).toMatchObject({ moduleVersion: 1, status: "completed" });
			expect(state.modules.M1?.latest.version).toBe(2);
		});

		it("records every rejected start_module and finish_module call with its code", async () => {
			const { events, extension } = recorder();
			const finish = (id: string) => call("finish_module", { id, status: "completed", summary: "x" });
			ctx = await createFauxSession(extension.factory, [
				call("plan_modules", PLAN),
				finish("M1"),
				call("start_module", { id: "M9" }),
				call("start_module", { id: "M1" }),
				call("start_module", { id: "M2" }),
				finish("M2"),
				fauxAssistantMessage(fauxText("Stopping.")),
			]);
			await ctx.session.prompt("Change the greeting.");

			expect(
				toolErrors(events).map(({ tool, moduleId, attemptId, code, message }) => [
					tool,
					moduleId,
					attemptId,
					code,
					message,
				]),
			).toEqual([
				["finish_module", "M1", undefined, "no_active_module", "No module is active. Call start_module first."],
				["start_module", "M9", undefined, "unknown_module", 'Unknown module "M9". Known modules: M1, M2.'],
				[
					"start_module",
					"M2",
					"M1.1",
					"module_active",
					"Module M1 is still active. Call finish_module for it before starting M2.",
				],
				["finish_module", "M2", "M1.1", "wrong_module", "The active module is M1, not M2."],
			]);
			// each error names the call the agent made
			const ids = [...results(ctx.session, "finish_module"), ...results(ctx.session, "start_module")]
				.filter((m) => m.isError)
				.map((m) => m.toolCallId)
				.sort();
			expect(
				toolErrors(events)
					.map((e) => e.toolCallId)
					.sort(),
			).toEqual(ids);
		});

		it("asks a planner leaf without criteria again, and records a plan that still has none as missing_criteria", async () => {
			const { events, extension } = recorder();
			const prompts: string[] = [];
			ctx = await createFauxSession(
				extension.factory,
				[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("No."))],
				// the root's output is auto-text ("Fulfill the user's request"), not a criterion
				{ planDecisions: [{ splittable: false }, { splittable: false, validation: ["TBD"] }], planPrompts: prompts },
			);
			await ctx.session.prompt("Build app");

			const reason = 'Leaf "Build app" (root) has no done-when criteria; return {"splittable":false,"validation":[…]}.';
			expect(prompts[1]).toContain(`Your previous answer was rejected: ${reason}`);
			expect(events.filter((e) => e.type === "planning_step")).toMatchObject([
				{ path: "root", outcome: "invalid", error: reason },
				{ path: "root", outcome: "invalid", error: reason },
			]);
			const message = `Planning "Build app" (root) failed after 2 answers: ${reason}`;
			expect(textOf(results(ctx.session, "plan_modules")[0])).toBe(message);
			expect(toolErrors(events)).toMatchObject([{ tool: "plan_modules", code: "missing_criteria", message }]);
			expect(reduceTrace(events).plans).toEqual([]);
		});

		it("a planner leaf's criteria become the module's, placeholders removed; the prompt asks for them", async () => {
			const { events, extension } = recorder();
			const prompts: string[] = [];
			ctx = await createFauxSession(
				extension.factory,
				[
					call("plan_modules", {
						...PLAN,
						modules: PLAN.modules.map(({ validation: _validation, ...module }) => module),
						goal: "Build app",
						rationale: "Plan first",
					}),
					fauxAssistantMessage(fauxText("Ok.")),
				],
				{
					planDecisions: [{ splittable: false, validation: ["Verify Explore", "npm test passes"] }, LEAF],
					planPrompts: prompts,
				},
			);
			await ctx.session.prompt("Build app");
			expect(prompts[0]).toContain('If unsplittable, return {"splittable":false,"description":"…","validation":["…"]}');
			expect(reduceTrace(events).modules.M1?.latest.validation).toEqual(["npm test passes"]);
		});

		it("the store rejects a module without criteria unless it carries over the ones it has", () => {
			const { extension } = recorder();
			const { store } = extension;
			expect(() => store.plan([{ ...fixtureModule("M1"), validation: ["TBD", " "] }], "plan", "agent")).toThrow(
				new MissingCriteriaError('Module M1 ("M1") has no done-when criteria.'),
			);
			expect(store.planVersion).toBe(0);
			store.plan([fixtureModule("M1")], "plan", "agent");
			// the overseer clears M1's criteria; a later plan that carries them over unchanged is accepted
			store.applyEdits([{ moduleId: "M1", changes: { validation: [] } }]);
			expect(() =>
				store.plan([{ ...fixtureModule("M1"), validation: [] }, fixtureModule("M2")], "more", "user"),
			).not.toThrow();
			expect(() =>
				store.plan(
					[
						{ ...fixtureModule("M1"), validation: [] },
						{ ...fixtureModule("M3"), validation: [] },
					],
					"x",
					"user",
				),
			).toThrow('Module M3 ("M3") has no done-when criteria.');
		});

		it("a goal edit that stays one module takes its real outputs as criteria, else the planner's", async () => {
			const { extension } = recorder();
			extension.store.plan(["M1", "M2"].map(fixtureModule), "initial", "agent", {
				id: "root",
				goal: "Build app",
				children: [
					{ id: "M1", goal: "Storage", moduleId: "M1" },
					{ id: "M2", goal: "Help", moduleId: "M2" },
				],
			});
			ctx = await createFauxSession(extension.factory, [fauxAssistantMessage(fauxText("Ready."))], {
				planDecisions: [
					{ splittable: false, validation: ["TBD", "help prints the usage line"] },
					{ splittable: false, validation: ["help prints the usage line"] },
				],
			});
			await ctx.session.prompt("Build app");
			const edit = { planVersion: 1, nodeId: "M2", goal: "Show help", description: "Usage", input: [] };
			// the edited goal's only output is a placeholder: the planner's criteria, placeholders removed
			await extension.reviseGoal({ ...edit, output: ["TBD"] });
			expect(extension.store.latest("M2")?.validation).toEqual(["help prints the usage line"]);
			// a real output wins
			await extension.reviseGoal({ ...edit, planVersion: 2, output: ["help.txt"] });
			expect(extension.store.latest("M2")?.validation).toEqual(["help.txt"]);
		});

		it("a goal edit with a real output needs no criteria from the planner; one with neither fails at the leaf", async () => {
			const { events, extension } = recorder({ knobs: { planNodeRetries: 0 } });
			extension.store.plan(["M1", "M2"].map(fixtureModule), "initial", "agent", {
				id: "root",
				goal: "Build app",
				children: [
					{ id: "M1", goal: "Storage", moduleId: "M1" },
					{ id: "M2", goal: "Help", moduleId: "M2" },
				],
			});
			ctx = await createFauxSession(extension.factory, [fauxAssistantMessage(fauxText("Ready."))], {
				// the planner leaves both rebuilt goals without criteria
				planDecisions: [{ splittable: false }, { splittable: false }],
			});
			await ctx.session.prompt("Build app");
			const edit = { planVersion: 1, nodeId: "M2", goal: "Show help", description: "Usage", input: [] };
			// the edited goal's real output becomes its criterion, so the planner is not asked for one
			await extension.reviseGoal({ ...edit, output: ["help.txt"] });
			expect(extension.store.latest("M2")?.validation).toEqual(["help.txt"]);
			// no output and no criterion: the rebuilt leaf is rejected (retries 0), and the plan stays as it was
			await expect(extension.reviseGoal({ ...edit, planVersion: 2, goal: "Show usage", output: [] })).rejects.toThrow(
				'Planning "Show usage" (root) failed after 1 answer: Leaf "Show usage" (root) has no done-when criteria',
			);
			expect(extension.store.planVersion).toBe(2);
			// a goal repair is not a module tool call
			expect(toolErrors(events)).toEqual([]);
		});

		it("records no module_tool_error for a plan_modules call whose planning was aborted", async () => {
			const { events, extension } = recorder();
			let enter!: () => void;
			const entered = new Promise<void>((resolve) => {
				enter = resolve;
			});
			ctx = await createFauxSession(
				extension.factory,
				[call("plan_modules", { goal: "Build app", rationale: "Plan first" }), fauxAssistantMessage(fauxText("Ok."))],
				{
					planDecisions: [
						(_prompt, signal) =>
							new Promise<never>((_resolve, reject) => {
								enter();
								signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
							}),
					],
				},
			);
			const prompt = ctx.session.prompt("Build app").catch(() => undefined);
			await entered;
			await ctx.session.abort();
			await prompt;
			expect(events.filter((e) => e.type === "planning_ended")).toMatchObject([{ status: "aborted" }]);
			expect(toolErrors(events)).toEqual([]);
		});

		it("knobs requireCriteria and requireEvidence false restore the 2.1 behaviour", async () => {
			const { events, extension } = recorder({ knobs: { requireCriteria: false, requireEvidence: false } });
			ctx = await createFauxSession(
				extension.factory,
				[
					call("plan_modules", {
						...PLAN,
						modules: PLAN.modules.map(({ validation: _validation, ...module }) => module),
						goal: "Build app",
						rationale: "Plan first",
					}),
					call("start_module", { id: "M1" }),
					call("finish_module", { id: "M1", status: "completed", summary: "Built." }),
					fauxAssistantMessage(fauxText("Done.")),
				],
				{ planDecisions: [{ splittable: false }, { splittable: false }] },
			);
			await ctx.session.prompt("Build app");
			const state = reduceTrace(events);
			// the old fallback: the root's output
			expect(state.modules.M1?.latest.validation).toEqual(["Verify Explore"]);
			expect(state.modules.M1?.status).toBe("completed");
			expect(toolErrors(events)).toEqual([]);
		});
	});
});
