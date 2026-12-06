import { describe, expect, it } from "vitest";
import type { PlanNodeSpec } from "../src/plan-tree.ts";
import { checkPlanAnswer, findCycle, PlanAnswerError, shortGoal, topoOrder } from "../src/plan-validate.ts";

const m = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });

describe("findCycle", () => {
	it("is undefined for an acyclic set, and ignores dependencies outside it", () => {
		expect(findCycle([m("M1"), m("M2", "M1"), m("M3", "M1", "M2")])).toBeUndefined();
		expect(findCycle([m("M1", "gone"), m("M2", "M1")])).toBeUndefined();
		expect(findCycle([])).toBeUndefined();
	});

	it("names a 2-cycle with its first id repeated at the end", () => {
		expect(findCycle([m("M1", "M2"), m("M2", "M1")])).toEqual(["M1", "M2", "M1"]);
	});

	it("returns only the cycle of a 3-cycle reached through a tail", () => {
		expect(findCycle([m("M0", "M1"), m("M1", "M2"), m("M2", "M3"), m("M3", "M1")])).toEqual(["M1", "M2", "M3", "M1"]);
	});

	it("names a self loop as [id, id]", () => {
		expect(findCycle([m("M0"), m("M1", "M1")])).toEqual(["M1", "M1"]);
	});

	it("is deterministic: DFS in input order", () => {
		const modules = [m("A", "B"), m("B", "A"), m("C", "D"), m("D", "C")];
		expect(findCycle(modules)).toEqual(["A", "B", "A"]);
		expect(findCycle([...modules].reverse())).toEqual(["D", "C", "D"]);
	});
});

describe("topoOrder", () => {
	it("keeps input order among ready modules", () => {
		const order = topoOrder([m("M3", "M1"), m("M1"), m("M2"), m("M4", "M3", "M2")], "label");
		expect(order.map((module) => module.id)).toEqual(["M1", "M3", "M2", "M4"]);
	});

	it("orders by rank when given (ties keep input order) and returns the same objects", () => {
		const modules = [m("B"), m("A"), m("C", "B")];
		const rank = new Map([
			["A", 0],
			["B", 1],
			["C", 1],
		]);
		const order = topoOrder(modules, "label", (module) => rank.get(module.id) ?? Number.POSITIVE_INFINITY);
		expect(order.map((module) => module.id)).toEqual(["A", "B", "C"]);
		expect(order[1]).toBe(modules[0]);
	});

	it("throws the label and the cycle when stuck", () => {
		expect(() => topoOrder([m("M1"), m("M2", "M3"), m("M3", "M2")], "label")).toThrow("label: M2 → M3 → M2");
		expect(() => topoOrder([m("M1", "M1")], "Plan has a dependency cycle")).toThrow(
			"Plan has a dependency cycle: M1 → M1",
		);
	});

	it("names a dependency that matches no module instead of reporting a cycle", () => {
		expect(() => topoOrder([m("M1", "M9")], "label")).toThrow('Module M1 depends on unknown module "M9".');
	});
});

describe("checkPlanAnswer", () => {
	const spec = (goal: string, dependsOn?: string[]): PlanNodeSpec => ({
		goal,
		description: goal,
		input: [],
		output: [goal],
		...(dependsOn ? { dependsOn } : {}),
	});
	const split = (...children: PlanNodeSpec[]) => ({ splittable: true, children });
	const node = { path: "root.1", goal: "Server", depth: 1 };
	const ancestors = [{ goal: "Build app" }];
	const check =
		(decision: unknown, maxDepth = 8) =>
		() =>
			checkPlanAnswer(decision, node, ancestors, { maxDepth });
	const rejects = (decision: unknown, message: string) => {
		expect(check(decision)).toThrow(PlanAnswerError);
		expect(check(decision)).toThrow(message);
	};

	it("passes a valid leaf and a valid split with sibling dependencies (compared like goals)", () => {
		expect(check({ splittable: false })).not.toThrow();
		expect(check(split(spec("Serve files"), spec("Save scores", ["  serve   FILES "])))).not.toThrow();
		expect(check(split(spec("A"), spec("B", ["A"]), spec("C", ["A", "B"])))).not.toThrow();
	});

	it("rejects a structurally invalid answer as retryable", () => {
		rejects({ splittable: true, children: [spec("Only")] }, "A split must produce at least two child subgoals.");
		rejects({ splittable: "yes" }, "Expected a splittable boolean.");
		rejects(null, "Expected a splittable boolean.");
	});

	it("rejects a child that lists itself", () => {
		rejects(split(spec("A"), spec("B", ["b"])), 'Goal "B" lists itself as a prerequisite.');
	});

	it("rejects a child that depends on its parent or an ancestor", () => {
		rejects(
			split(spec("A", ["Server"]), spec("B")),
			'Goal "A" depends on "Server", which contains it; a subgoal cannot wait for its own parent.',
		);
		rejects(split(spec("A"), spec("B", ["build app"])), 'Goal "B" depends on "build app", which contains it;');
	});

	it("rejects a dependency on a goal that is not a sibling, listing the siblings", () => {
		rejects(
			split(spec("A"), spec("B", ["Database"]), spec("C")),
			'Goal "B" depends on "Database", which is not one of its siblings ("A", "C").',
		);
	});

	it("accepts a child that repeats a prerequisite of the node or an ancestor (shown in the prompt), and drops it", () => {
		const answer = split(spec("UI", ["  backend "]), spec("API client", ["Backend", "UI", "Schema"]));
		checkPlanAnswer(
			answer,
			{ path: "root.2", goal: "Frontend", depth: 1, dependsOn: ["Backend"] },
			[{ goal: "Build app", dependsOn: ["Schema"] }],
			{ maxDepth: 8 },
		);
		expect(answer.children.map((child) => child.dependsOn)).toEqual([[], ["UI"]]);
		// a goal that is neither a sibling nor a prerequisite the planner was shown is still rejected
		expect(() =>
			checkPlanAnswer(
				split(spec("UI"), spec("API client", ["Database"])),
				{ path: "root.2", goal: "Frontend", depth: 1, dependsOn: ["Backend"] },
				[{ goal: "Build app" }],
				{ maxDepth: 8 },
			),
		).toThrow('Goal "API client" depends on "Database", which is not one of its siblings ("UI").');
	});

	it("rejects a cycle among the siblings, naming it", () => {
		rejects(
			split(spec("A", ["C"]), spec("B", ["A"]), spec("C", ["B"])),
			'Subgoals of "Server" form a dependency cycle: A → C → B → A.',
		);
	});

	it("rejects a repeated sibling goal, or a child that repeats the node or an ancestor", () => {
		rejects(split(spec("A"), spec(" a ")), "Repeated ancestor or sibling goal under root.1: a");
		rejects(split(spec("A"), spec("server")), "Repeated ancestor or sibling goal under root.1: server");
		rejects(split(spec("Build App"), spec("B")), "Repeated ancestor or sibling goal under root.1: Build App");
	});

	it("names a long goal on one line and shortened, so the reason stays readable (the root's goal is the whole request)", () => {
		const request = `Build a shop.\n\n${"Details. ".repeat(150)}`;
		const answer = split(spec("A", ["B"]), spec(request, ["A"]));
		let message = "";
		try {
			checkPlanAnswer(answer, { path: "root", goal: request, depth: 0 }, [], { maxDepth: 8 });
		} catch (error) {
			expect(error).toBeInstanceOf(PlanAnswerError);
			message = (error as Error).message;
		}
		expect(message).toMatch(/^Repeated ancestor or sibling goal under root: Build a shop\. Details\. .*…$/);
		try {
			checkPlanAnswer(split(spec("A", ["B"]), spec("B", ["A"])), { path: "root", goal: request, depth: 0 }, [], {
				maxDepth: 8,
			});
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toMatch(/^Subgoals of "Build a shop\. Details\. [^"\n]*…" form a dependency cycle: A → B → A\.$/);
		expect(message.length).toBeLessThan(140);
		expect(shortGoal("  a\n\tb  ")).toBe("a b");
		expect(shortGoal("x".repeat(100))).toBe(`${"x".repeat(79)}…`);
		expect(shortGoal("x".repeat(80))).toBe("x".repeat(80));
	});

	it("throws a plain (not retryable) Error for a split beyond maxDepth", () => {
		const deep = split(spec("A"), spec("B", ["B"]));
		expect(check(deep, 1)).toThrow("Plan tree exceeds maxDepth at root.1.");
		expect(check(deep, 1)).not.toThrow(PlanAnswerError);
		// a leaf at the limit is fine
		expect(check({ splittable: false }, 1)).not.toThrow();
	});
});
