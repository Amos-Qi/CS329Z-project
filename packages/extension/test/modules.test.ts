import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { reduceTrace, type TraceEvent, type TraceEventBody } from "@vcm/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { HALTED_LABEL, HALTED_REASON, PAUSED_TEXT } from "../src/halt.ts";
import { type BoundaryDecision, type BoundaryRequest, createModulesExtension } from "../src/index.ts";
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

describe("modules extension", () => {
	let ctx: FauxSession | undefined;
	afterEach(() => ctx?.cleanup());

	it("commits a repaired subtree atomically and invalidates consumers while preserving unrelated completed work", async () => {
		const extension = createModulesExtension({ emit: () => {}, boundary: async () => ({ action: "continue" }) });
		const { factory, store } = extension;
		const initial = ["M1.1", "M1.2", "M2", "M3"].map((id) => ({
			id,
			title: id,
			purpose: id,
			instructions: id,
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
			planDecisions: [
				{ splittable: true, children: [spec("Read SQL"), spec("Write SQL")] },
				{ splittable: false },
				{ splittable: false },
			],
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
		const { factory } = createModulesExtension({
			emit: (body) => events.push({ ...body, seq: events.length, t: Date.now() } as TraceEvent),
			boundary: async () => {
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
				validation: [{ criterion: "Know the current greeting", met: true }],
			}),
			call("start_module", { id: "M2" }),
			call("write", { path: "hello.txt", content: "hi" }),
			call("finish_module", { id: "M2", status: "completed", summary: "Wrote hello.txt." }),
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
					fauxToolCall("finish_module", { id: "M1", status: "completed", summary: "x" }),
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
					fauxToolCall("finish_module", { id: "M1", status: "completed", summary: "x" }),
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
					fauxToolCall("finish_module", { id: "M1", status: "completed", summary: "x" }),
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
});
