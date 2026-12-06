import type { GoalEdit, PlanGoalNode } from "@vcm/protocol";
import { describe, expect, it } from "vitest";
import { goalEditIsUnchanged, repairGoalPlan } from "../src/goal-repair.ts";
import type { PlanNodeDecomposer } from "../src/plan-tree.ts";
import type { PlannedModuleInput } from "../src/store.ts";

const leaf = (id: string, goal: string): PlanGoalNode => ({
	id,
	goal,
	description: goal,
	input: [],
	output: [goal],
	moduleId: id,
	children: [],
});
function fixture() {
	const tree: PlanGoalNode = {
		id: "root",
		goal: "Build workflow",
		description: "Use files",
		input: [],
		output: [],
		children: [
			{
				id: "M1",
				goal: "Storage",
				description: "Store in JSON",
				input: [],
				output: ["scores"],
				children: [leaf("M1.1", "Read JSON"), leaf("M1.2", "Write JSON")],
			},
			leaf("M2", "Render results"),
			leaf("M3", "Show help"),
			leaf("M4", "Prepare files"),
		],
	};
	const modules: PlannedModuleInput[] = ["M4", "M1.1", "M1.2", "M2", "M3"].map((id) => ({
		id,
		title: id,
		purpose: id,
		instructions: `Original ${id}`,
		inputs: [],
		outputs: [],
		validation: [],
		skills: [],
		dependsOn: id === "M1.1" ? ["M4"] : id === "M2" ? ["M1.1"] : [],
	}));
	const edit: GoalEdit = {
		planVersion: 1,
		nodeId: "M1",
		goal: "SQLite storage",
		description: "Persist scores in SQLite",
		input: ["scores"],
		output: ["stored rows"],
	};
	return { tree, modules, edit };
}
const decompose: PlanNodeDecomposer = async ({ node }) =>
	node.goal === "SQLite storage"
		? {
				splittable: true,
				children: ["Read SQL", "Write SQL"].map((goal) => ({ goal, description: goal, input: [], output: [goal] })),
			}
		: { splittable: false };

describe("goal workflow repair", () => {
	it("adapts unchanged contract fields to a new goal and ignores echoed unchanged branches", async () => {
		const { tree, modules, edit } = fixture();
		const old = tree.children[0] as PlanGoalNode;
		const result = await repairGoalPlan(
			tree,
			modules,
			{ ...edit, description: old.description, input: old.input, output: old.output },
			{
				decompose,
				review: async () => ({
					updates: [
						{ nodeId: "M1", description: "SQLite contract", input: ["database"], output: ["rows"] },
						{ nodeId: "M3", goal: "Show help", description: "Show help", dependsOn: [] },
					],
				}),
			},
		);
		expect(result.tree.children[0]).toMatchObject({
			goal: edit.goal,
			description: "SQLite contract",
			input: ["database"],
			output: ["rows"],
		});
		expect(result.affected).not.toContain("M3");
	});
	it("rebuilds the edited subtree and rewires consumers while preserving unrelated nodes and ordering", async () => {
		const { tree, modules, edit } = fixture();
		const previous = JSON.stringify(tree);
		const result = await repairGoalPlan(tree, modules, edit, { review: async () => ({ updates: [] }), decompose });
		expect(JSON.stringify(tree)).toBe(previous);
		expect(result.tree.children[0]).toMatchObject({
			id: "M1",
			goal: edit.goal,
			description: edit.description,
			input: edit.input,
			output: edit.output,
		});
		expect(result.tree.children[0]?.children.map((node) => node.id)).toEqual(["M1.3", "M1.4"]);
		expect(result.modules.find((module) => module.id === "M2")?.dependsOn).toEqual(["M1.3", "M1.4"]);
		expect(result.modules.find((module) => module.id === "M3")).toEqual(modules.find((module) => module.id === "M3"));
		expect(result.tree.children[2]).toEqual(tree.children[2]);
		expect(result.modules.map((module) => module.id)).toEqual(["M4", "M1.3", "M1.4", "M2", "M3"]);
		expect(result.affected).toEqual(expect.arrayContaining(["M1.1", "M1.2", "M2"]));
		expect(result.affected).not.toContain("M3");
		expect(result.affected).not.toContain("M4");
	});

	it("adapts reviewed prerequisites, dependents and ancestor metadata", async () => {
		const { tree, modules, edit } = fixture();
		const result = await repairGoalPlan(tree, modules, edit, {
			decompose,
			review: async () => ({
				updates: [
					{ nodeId: "M4", goal: "Open database", description: "Create a SQLite connection", output: ["connection"] },
					{ nodeId: "M2", goal: "Render database rows", description: "Display SQL scores", input: ["stored rows"] },
					{ nodeId: "root", description: "Use SQLite" },
				],
			}),
		});
		expect(result.tree.description).toBe("Use SQLite");
		expect(result.modules.find((module) => module.id === "M4")?.outputs).toEqual(["connection"]);
		expect(result.modules.find((module) => module.id === "M2")?.instructions).toContain("Display SQL scores");
		expect(result.affected).toContain("M4");
		expect(result.affected).not.toContain("M3");
	});

	it("can connect a new prerequisite without letting the reviewer override the user's goal", async () => {
		const { tree, modules, edit } = fixture();
		const result = await repairGoalPlan(tree, modules, edit, {
			decompose,
			review: async () => ({
				updates: [
					{ nodeId: "M1", goal: "Ignore user", dependsOn: ["M3"] },
					{ nodeId: "M3", description: "Supply a new storage configuration" },
				],
			}),
		});
		expect(result.tree.children[0]?.goal).toBe(edit.goal);
		expect(result.modules.find((module) => module.id === "M1.3")?.dependsOn).toEqual(["M3"]);
		expect(result.affected).toContain("M3");
	});

	it("preserves internal child dependencies when changing an ancestor's prerequisites", async () => {
		const { tree, modules, edit } = fixture();
		modules.find((module) => module.id === "M1.2")!.dependsOn = ["M1.1"];
		const target = tree.children[0]!.children[0]!;
		const result = await repairGoalPlan(
			tree,
			modules,
			{ ...edit, ...target, nodeId: target.id, goal: "Read SQLite" },
			{
				decompose,
				review: async () => ({ updates: [{ nodeId: "M1", dependsOn: ["M3"] }] }),
			},
		);
		expect(result.modules.find((module) => module.id === "M1.1")?.dependsOn).toEqual(["M3"]);
		expect(result.modules.find((module) => module.id === "M1.2")?.dependsOn).toEqual(["M1.1", "M3"]);
		expect(result.tree.children[0]?.children.map((node) => node.id)).toEqual(["M1.1", "M1.2"]);
	});

	it("rejects unrelated edits and cyclic workflows without mutating the original plan", async () => {
		const { tree, modules, edit } = fixture();
		const snapshot = JSON.stringify({ tree, modules });
		await expect(
			repairGoalPlan(tree, modules, edit, {
				decompose,
				review: async () => ({ updates: [{ nodeId: "M3", goal: "Unrelated change" }] }),
			}),
		).rejects.toThrow("unrelated");
		await expect(
			repairGoalPlan(tree, modules, edit, {
				decompose,
				review: async () => ({ updates: [{ nodeId: "M4", dependsOn: ["M2"] }] }),
			}),
		).rejects.toThrow(/dependency cycle: \S+ → /);
		await expect(
			repairGoalPlan(tree, modules, edit, {
				decompose,
				review: async () => ({ updates: [{ nodeId: "M4", dependsOn: ["M2"] }] }),
			}),
		).rejects.toThrow("Goal repair introduced a dependency cycle: M4 → M2 → M1.3 → M4");
		expect(JSON.stringify({ tree, modules })).toBe(snapshot);
	});

	it("checks the rebuilt subtree's planner answers and re-asks a rejected node (retries, onInvalid)", async () => {
		const { tree, modules, edit } = fixture();
		const prompts: string[] = [];
		const answers = [
			{
				splittable: true,
				children: [
					{ goal: "Read SQL", description: "Read SQL", input: [], output: ["rows"], dependsOn: ["Read SQL"] },
					{ goal: "Write SQL", description: "Write SQL", input: [], output: ["rows"] },
				],
			},
		];
		const rejections: string[] = [];
		const result = await repairGoalPlan(
			tree,
			modules,
			edit,
			{
				review: async () => ({ updates: [] }),
				decompose: async (context) => {
					prompts.push(context.prompt);
					return answers.shift() ?? (await decompose(context));
				},
			},
			undefined,
			{ retries: 1, onInvalid: (r) => rejections.push(`${r.path}#${r.answer}: ${r.error}`) },
		);
		expect(rejections).toEqual(['root#1: Goal "Read SQL" lists itself as a prerequisite.']);
		expect(prompts[1]).toContain('Your previous answer was rejected: Goal "Read SQL" lists itself as a prerequisite.');
		expect(result.tree.children[0]?.children.map((node) => node.goal)).toEqual(["Read SQL", "Write SQL"]);
		await expect(
			repairGoalPlan(
				tree,
				modules,
				edit,
				{
					review: async () => ({ updates: [] }),
					decompose: async () => ({
						splittable: true,
						children: [{ goal: "Only", description: "", input: [], output: [] }],
					}),
				},
				undefined,
				{ retries: 0 },
			),
		).rejects.toThrow('Planning "SQLite storage" (root) failed after 1 answer:');
	});

	it("keeps a one-module goal's real criteria while an edit leaves its outputs as they were", async () => {
		const { tree, modules } = fixture();
		const criteria = ["Scores render in a table", "An empty score list shows a hint"];
		tree.children[1] = { ...(tree.children[1] as PlanGoalNode), output: ["ui/results.py"] };
		const planned = modules.map((module) =>
			module.id === "M2" ? { ...module, outputs: ["ui/results.py"], validation: criteria } : module,
		);
		const repair = (edit: Partial<GoalEdit>) =>
			repairGoalPlan(
				tree,
				planned,
				{ planVersion: 1, nodeId: "M2", goal: "Render results", description: "", input: [], output: [], ...edit },
				{
					review: async () => ({ updates: [] }),
					decompose: async () => ({ splittable: false, validation: ["The planner's new check"] }),
				},
				undefined,
				{ requireCriteria: true },
			);
		const m2 = (result: { modules: PlannedModuleInput[] }) => result.modules.find((module) => module.id === "M2");
		// a new description: the done-when list is not replaced by the output file name
		const described = await repair({ description: "Render results, sorted by score.", output: ["ui/results.py"] });
		expect(m2(described)?.validation).toEqual(criteria);
		// a new output: the edited contract names it, as before
		const moved = await repair({ description: "Render results", output: ["ui/table.py"] });
		expect(m2(moved)?.validation).toEqual(["ui/table.py"]);
	});

	it("gives a one-module goal with no outputs new criteria when its goal text changes", async () => {
		const { tree, modules } = fixture();
		const criteria = ["Scores render in a table"];
		tree.children[1] = { ...(tree.children[1] as PlanGoalNode), output: [] };
		const planned = modules.map((module) => (module.id === "M2" ? { ...module, validation: criteria } : module));
		const repair = (edit: Partial<GoalEdit>) =>
			repairGoalPlan(
				tree,
				planned,
				{ planVersion: 1, nodeId: "M2", goal: "Render results", description: "", input: [], output: [], ...edit },
				{
					review: async () => ({ updates: [] }),
					decompose: async () => ({ splittable: false, validation: ["The planner's new check"] }),
				},
				undefined,
				{ requireCriteria: true },
			);
		const m2 = (result: { modules: PlannedModuleInput[] }) => result.modules.find((module) => module.id === "M2");
		// the same goal, a new description: the old checks stay
		expect(m2(await repair({ description: "Render results, sorted by score." }))?.validation).toEqual(criteria);
		// a new goal: the old checks are for the old goal, so the planner's checks replace them
		expect(m2(await repair({ goal: "Render a score chart" }))?.validation).toEqual(["The planner's new check"]);
	});

	it("aborts before rebuilding and recognizes an unchanged contract", async () => {
		const { tree, modules, edit } = fixture();
		const abort = new AbortController();
		await expect(
			repairGoalPlan(
				tree,
				modules,
				edit,
				{
					decompose,
					review: async () => {
						abort.abort(new Error("Stopped"));
						return { updates: [] };
					},
				},
				abort.signal,
			),
		).rejects.toThrow("Stopped");
		const target = tree.children[0] as PlanGoalNode;
		expect(goalEditIsUnchanged(tree, { ...edit, ...target, nodeId: target.id })).toBe(true);
	});
});
