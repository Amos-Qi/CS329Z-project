import { describe, expect, it } from "vitest";
import { buildLivePlan } from "../src/live-plan.ts";

describe("live plan refinement", () => {
	it("recursively refines a flat draft instead of accepting its coarse modules as leaves", async () => {
		const visited: string[] = [];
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
			},
		);
		expect(visited).toEqual(["Server and leaderboard", "UI", "Serve files", "Save scores"]);
		expect(plan.modules.map((module) => module.id)).toEqual(["M1.1", "M1.2", "M2"]);
		expect(plan.modules[2]?.dependsOn).toEqual(["M1.1", "M1.2"]);
		expect(plan.tree.children?.[0]).toMatchObject({ id: "M1", goal: "Server and leaderboard" });
	});

	it("retains the actual user request as instructions when the root is the only leaf", async () => {
		const request = "Implement add(a, b) returning their sum";
		const plan = await buildLivePlan(request, async () => ({ splittable: false }));
		expect(plan.modules).toHaveLength(1);
		expect(plan.modules[0]?.instructions).toContain(request);
		expect(plan.tree.moduleId).toBe("M1");
	});
});
