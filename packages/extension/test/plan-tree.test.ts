import { isPlaceholderCriterion, REQUEST_OUTPUT } from "@vcm/protocol";
import { describe, expect, it } from "vitest";
import {
	buildAgentPlanTree,
	type PlanNodeDecision,
	type PlanNodeSpec,
	type PlanTreeProgress,
} from "../src/plan-tree.ts";
import { PLAN_TREE_RULES } from "../src/prompt.ts";

function spec(goal: string): PlanNodeSpec {
	return { goal, description: `Deliver ${goal}`, input: [], output: [goal] };
}

describe("BFS agent plan tree", () => {
	it("refines parent and leaf methods and passes the parent method to its children", async () => {
		const root = await buildAgentPlanTree("Settle expenses", async ({ node, ancestors }) => {
			if (node.depth === 0)
				return {
					splittable: true,
					description: "Calculate attendee shares, then settle their balances.",
					children: [spec("Calculate shares"), spec("Settle balances")],
				};
			expect(ancestors[0]?.description).toBe("Calculate attendee shares, then settle their balances.");
			return { splittable: false, description: `Use the event's attendees to ${node.goal.toLowerCase()}.` };
		});
		expect(root.description).toBe("Calculate attendee shares, then settle their balances.");
		expect(root.children[0]?.description).toBe("Use the event's attendees to calculate shares.");
	});

	it("returns an unsplittable request as the root leaf", async () => {
		const root = await buildAgentPlanTree("Add two numbers", async ({ node, prompt }) => {
			expect(node.goal).toBe("Add two numbers");
			expect(prompt).toContain(PLAN_TREE_RULES);
			return { splittable: false };
		});
		expect(root.isLeaf).toBe(true);
		expect(root.getLeaves()).toEqual([root]);
	});

	it("assesses every node in BFS order and continues past leaves", async () => {
		const visited: string[] = [];
		const root = await buildAgentPlanTree(spec("Build app"), async ({ node, ancestors, prompt }) => {
			visited.push(node.goal);
			if (node.goal === "Build app") return { splittable: true, children: [spec("UI"), spec("Storage")] };
			if (node.goal === "Storage") return { splittable: true, children: [spec("Save"), spec("Load")] };
			if (node.goal === "Save") {
				expect(ancestors.map((ancestor) => ancestor.goal)).toEqual(["Build app", "Storage"]);
				expect(prompt).toContain('"rootGoal":"Build app"');
			}
			return { splittable: false };
		});
		expect(visited).toEqual(["Build app", "UI", "Storage", "Save", "Load"]);
		expect(root.status).toBe("branch");
		expect(root.getLeaves().map((node) => node.goal)).toEqual(["UI", "Save", "Load"]);
		expect(root.children[1]?.children[0]).toMatchObject({ id: "root.2.1", parentId: "root.2", depth: 2 });
		const serialized = JSON.parse(JSON.stringify(root));
		expect(serialized.children[1].children[1].output).toEqual(["Load"]);
	});

	it("reports each assessed node once, with how many are checked and still queued", async () => {
		const progress: PlanTreeProgress[] = [];
		await buildAgentPlanTree(
			spec("Build app"),
			async ({ node }) => {
				if (node.goal === "Build app") return { splittable: true, children: [spec("UI"), spec("Storage")] };
				if (node.goal === "Storage") return { splittable: true, children: [spec("Save"), spec("Load")] };
				return { splittable: false };
			},
			{ onProgress: (p) => progress.push(p) },
		);
		expect(progress).toEqual([
			{ path: "root", depth: 0, goal: "Build app", outcome: "split", children: 2, checked: 1, pending: 2 },
			{ path: "root.1", depth: 1, goal: "UI", outcome: "leaf", checked: 2, pending: 1 },
			{ path: "root.2", depth: 1, goal: "Storage", outcome: "split", children: 2, checked: 3, pending: 2 },
			{ path: "root.2.1", depth: 2, goal: "Save", outcome: "leaf", checked: 4, pending: 1 },
			{ path: "root.2.2", depth: 2, goal: "Load", outcome: "leaf", checked: 5, pending: 0 },
		]);
	});

	it("does not report a node whose decision is rejected", async () => {
		const progress: PlanTreeProgress[] = [];
		const split = async (): Promise<PlanNodeDecision> => ({ splittable: true, children: [spec("One"), spec("Two")] });
		await expect(
			buildAgentPlanTree("Task", split, { maxNodes: 2, onProgress: (p) => progress.push(p) }),
		).rejects.toThrow("maxNodes");
		await expect(
			buildAgentPlanTree("Task", async () => ({ splittable: "yes" }) as unknown as PlanNodeDecision, {
				onProgress: (p) => progress.push(p),
			}),
		).rejects.toThrow("splittable");
		expect(progress).toEqual([]);
	});

	it.each([
		{ splittable: false, description: " " },
		{ splittable: false, description: 42 },
		{ splittable: true, description: null, children: [spec("One"), spec("Two")] },
		{ splittable: true, children: [] },
		{ splittable: true, children: [spec("Only child")] },
		{ splittable: true, children: [spec("Valid"), { ...spec("Invalid"), input: "not an array" }] },
		{ splittable: false, children: [spec("Unexpected")] },
		{ splittable: "yes" },
	])("rejects malformed model decisions: %j", async (decision) => {
		await expect(buildAgentPlanTree("Task", async () => decision as PlanNodeDecision)).rejects.toThrow();
	});

	it.each([{ children: [spec(" task "), spec("Other")] }, { children: [spec("Same goal"), spec(" same   GOAL ")] }])(
		"rejects repeated ancestor and sibling goals",
		async ({ children }) => {
			await expect(buildAgentPlanTree("Task", async () => ({ splittable: true, children }))).rejects.toThrow(
				"Repeated",
			);
		},
	);

	it("rejects a repeated ancestor deeper in the tree", async () => {
		await expect(
			buildAgentPlanTree("Root task", async ({ node }) => ({
				splittable: true,
				children: node.depth === 0 ? [spec("Child"), spec("Other")] : [spec("Root task"), spec("New")],
			})),
		).rejects.toThrow("Repeated");
	});

	it("fails on limits rather than labeling unfinished nodes as leaves", async () => {
		const split = async (): Promise<PlanNodeDecision> => ({ splittable: true, children: [spec("One"), spec("Two")] });
		await expect(buildAgentPlanTree("Task", split, { maxDepth: 0 })).rejects.toThrow("maxDepth");
		await expect(buildAgentPlanTree("Task", split, { maxNodes: 2 })).rejects.toThrow("maxNodes");
		const leaf = await buildAgentPlanTree("Task", async () => ({ splittable: false }), { maxDepth: 0, maxNodes: 1 });
		expect(leaf.isLeaf).toBe(true);
	});

	it("keeps a leaf answer's validation on the node, and asks for it in the prompt", async () => {
		const prompts: string[] = [];
		const root = await buildAgentPlanTree(spec("Build app"), async ({ node, prompt }) => {
			prompts.push(prompt);
			if (node.goal === "Build app") return { splittable: true, children: [spec("UI"), spec("Storage")] };
			return node.goal === "UI"
				? { splittable: false, validation: ["The page renders the board"] }
				: { splittable: false };
		});
		expect(root.children.map((node) => [node.goal, node.validation])).toEqual([
			["UI", ["The page renders the board"]],
			["Storage", undefined],
		]);
		// a split node has no criteria of its own
		expect(root.validation).toBeUndefined();
		expect(prompts[0]).toContain(
			'If unsplittable, return {"splittable":false,"description":"…","validation":["…"]} with 1-4 observable checks that prove this',
		);
		expect(prompts[0]).toContain("Do not restate the goal.");
	});

	it.each([{ validation: "npm test passes" }, { validation: [1] }, { validation: null }])(
		"rejects a leaf answer whose validation is not an array of strings: %j",
		async (extra) => {
			await expect(
				buildAgentPlanTree("Task", async () => ({ splittable: false, ...extra }) as unknown as PlanNodeDecision),
			).rejects.toThrow("A leaf decision's validation must be an array of strings.");
		},
	);

	it("gives the request's root its auto-output (REQUEST_OUTPUT), which is not a criterion", async () => {
		const root = await buildAgentPlanTree("Add two numbers", async () => ({ splittable: false }));
		expect(root.output).toEqual([REQUEST_OUTPUT]);
		expect(isPlaceholderCriterion(root.output[0] as string, root.goal)).toBe(true);
	});

	it("stops between model calls when aborted", async () => {
		const controller = new AbortController();
		const visited: string[] = [];
		await expect(
			buildAgentPlanTree(
				"Task",
				async ({ node, signal }) => {
					visited.push(node.goal);
					expect(signal).toBe(controller.signal);
					controller.abort(new Error("User stopped planning"));
					return { splittable: true, children: [spec("One"), spec("Two")] };
				},
				{ signal: controller.signal },
			),
		).rejects.toThrow("User stopped planning");
		expect(visited).toEqual(["Task"]);
	});
});
