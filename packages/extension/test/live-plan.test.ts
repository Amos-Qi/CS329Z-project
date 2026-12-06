import { describe, expect, it } from "vitest";
import { buildLivePlan, type LivePlanProgress } from "../src/live-plan.ts";

describe("live plan refinement", () => {
	it("recursively refines a flat draft instead of accepting its coarse modules as leaves", async () => {
		const visited: string[] = [];
		const progress: LivePlanProgress[] = [];
		const plan = await buildLivePlan(
			"Build app",
			async ({ node }) => {
				visited.push(node.goal);
				return node.goal === "Server and leaderboard"
					? {
							splittable: true,
							children: ["Serve files", "Save scores"].map((goal) => ({
								goal,
								description: goal,
								input: [],
								output: [goal],
							})),
						}
					: { splittable: false };
			},
			{
				modules: [
					{ title: "Server and leaderboard", purpose: "Backend", instructions: "Serve files and save scores" },
					{ title: "UI", purpose: "Browser", instructions: "Render game", dependsOn: ["Server and leaderboard"] },
				],
				onProgress: (p) => progress.push(p),
			},
		);
		expect(visited).toEqual(["Server and leaderboard", "UI", "Serve files", "Save scores"]);
		expect(plan.modules.map((module) => module.id)).toEqual(["M1.1", "M1.2", "M2"]);
		expect(plan.modules[2]?.dependsOn).toEqual(["M1.1", "M1.2"]);
		expect(plan.tree.children?.[0]).toMatchObject({ id: "M1", goal: "Server and leaderboard" });
		// the root took its children from the draft without a model call; the drafted modules were assessed
		expect(
			progress.map(({ path, outcome, seeded, checked, pending }) => [path, outcome, seeded, checked, pending]),
		).toEqual([
			["root", "split", true, 1, 2],
			["root.1", "split", false, 2, 3],
			["root.2", "leaf", false, 3, 2],
			["root.1.1", "leaf", false, 4, 1],
			["root.1.2", "leaf", false, 5, 0],
		]);
	});

	it("marks every node whose children come from a submitted tree as seeded", async () => {
		const progress: LivePlanProgress[] = [];
		await buildLivePlan("Build app", async () => ({ splittable: false }), {
			modules: [
				{ title: "Read", purpose: "Read", instructions: "Read" },
				{ title: "Write", purpose: "Write", instructions: "Write" },
				{ title: "Help", purpose: "Help", instructions: "Help" },
			],
			tree: {
				goal: "Build app",
				children: [{ goal: "Storage", children: [{ goal: "Read" }, { goal: "Write" }] }, { goal: "Help" }],
			},
			onProgress: (p) => progress.push(p),
		});
		expect(progress.map(({ goal, seeded }) => [goal, seeded])).toEqual([
			["Build app", true],
			["Storage", true],
			["Help", false],
			["Read", false],
			["Write", false],
		]);
	});

	it("retains the actual user request as instructions when the root is the only leaf", async () => {
		const request = "Implement add(a, b) returning their sum";
		const plan = await buildLivePlan(request, async () => ({ splittable: false }));
		expect(plan.modules).toHaveLength(1);
		expect(plan.modules[0]?.instructions).toContain(request);
		expect(plan.tree.moduleId).toBe("M1");
	});

	it("applies the maxDepth and maxNodes it is given (the knobs) instead of the tree builder's defaults", async () => {
		const spec = (goal: string) => ({ goal, description: goal, input: [], output: [goal] });
		const split = (...goals: string[]) => ({ splittable: true as const, children: goals.map(spec) });
		// root (depth 0) may split with maxDepth 1; its child at depth 1 may not
		await expect(
			buildLivePlan(
				"Build app",
				async ({ node }) => (node.depth < 2 ? split(`${node.goal} a`, `${node.goal} b`) : { splittable: false }),
				{
					maxDepth: 1,
				},
			),
		).rejects.toThrow("Plan tree exceeds maxDepth at root.1.");
		// the root plus three children is four nodes
		await expect(
			buildLivePlan(
				"Build app",
				async ({ node }) => (node.depth === 0 ? split("A", "B", "C") : { splittable: false }),
				{
					maxNodes: 3,
				},
			),
		).rejects.toThrow("Plan tree exceeds maxNodes.");
		const plan = await buildLivePlan(
			"Build app",
			async ({ node }) => (node.depth === 0 ? split("A", "B", "C") : { splittable: false }),
			{ maxNodes: 4, maxDepth: 1 },
		);
		expect(plan.modules.map((module) => module.id)).toEqual(["M1", "M2", "M3"]);
	});
});
