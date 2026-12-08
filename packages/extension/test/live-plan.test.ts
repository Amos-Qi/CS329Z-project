import { describe, expect, it } from "vitest";
import { buildLivePlan, type LivePlanProgress, type PlanAnswerRejection } from "../src/live-plan.ts";
import type { PlanNodeContext, PlanNodeDecision } from "../src/plan-tree.ts";
import { MissingCriteriaError } from "../src/store.ts";

const spec = (goal: string, dependsOn?: string[]) => ({
	goal,
	description: goal,
	input: [],
	output: [goal],
	...(dependsOn ? { dependsOn } : {}),
});
const split = (...children: ReturnType<typeof spec>[]) => ({ splittable: true as const, children });

describe("live plan refinement", () => {
	it("preserves the supplied root approach when refining a draft tree", async () => {
		const description = "1. Read source data.\n2. Write the selected output.";
		const plan = await buildLivePlan("Build app", async () => ({ splittable: false }), {
			tree: {
				id: "root",
				goal: "Build app",
				description,
				children: [
					{ id: "M1", goal: "Read source data", description: "Read the input file." },
					{ id: "M2", goal: "Write output", description: "Write the requested file." },
				],
			},
		});
		expect(plan.tree.description).toBe(description);
	});

	it("uses a refined leaf method in both the tree and executable draft instructions", async () => {
		const how = "Divide each expense among its event attendees, distributing remaining cents alphabetically.";
		const plan = await buildLivePlan("Settle trip expenses", async () => ({ splittable: false, description: how }), {
			modules: [
				{ id: "M1", title: "Calculate shares", purpose: "Shares", instructions: "Calculate shares." },
				{ id: "M2", title: "Settle balances", purpose: "Settlement", instructions: "Settle balances." },
			],
		});
		expect(plan.tree.children?.[0]?.description).toBe(how);
		expect(plan.modules[0]?.instructions).toBe(`Calculate shares\n\n${how}`);
	});

	it("keeps human instructions in the tree and implementation even when the planner proposes another method", async () => {
		const human = "Use only each event's attendees. Never include the entire trip roster.";
		const plan = await buildLivePlan(
			"Settle trip expenses",
			async ({ node, prompt }) => {
				if (node.goal === "Calculate shares") expect(prompt).toContain(human);
				return { splittable: false, description: "Divide expenses among the entire trip roster." };
			},
			{
				modules: [
					{ id: "M1", title: "Calculate shares", purpose: "Shares", instructions: "Old draft." },
					{ id: "M2", title: "Settle balances", purpose: "Settlement", instructions: "Settle balances." },
				],
				protectedInstructions: new Map([["M1", human]]),
			},
		);
		expect(plan.modules[0]?.instructions).toBe(human);
		expect(plan.tree.children?.[0]?.description).toBe(human);
	});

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

	it("retains the actual user request as the only root, without inventing M1", async () => {
		const request = "Implement add(a, b) returning their sum";
		const plan = await buildLivePlan(request, async () => ({ splittable: false }));
		expect(plan.modules).toHaveLength(0);
		expect(plan.tree).toMatchObject({ id: "root", goal: request, children: [] });
		expect(plan.tree.moduleId).toBeUndefined();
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

	describe("checking planner answers at the node", () => {
		/** A decomposer that answers from a script per call and records the prompts it was given. */
		function scripted(answers: unknown[]) {
			const prompts: PlanNodeContext[] = [];
			const decompose = async (context: PlanNodeContext): Promise<PlanNodeDecision> => {
				prompts.push(context);
				const answer = answers.shift() ?? { splittable: false };
				if (answer instanceof Error) throw answer;
				return answer as PlanNodeDecision;
			};
			return { prompts, decompose };
		}
		const selfDependent = split(spec("A"), spec("B", ["B"]));

		it("with retries 0, a child that lists itself fails the planning at once", async () => {
			const { prompts, decompose } = scripted([selfDependent]);
			const rejections: PlanAnswerRejection[] = [];
			await expect(
				buildLivePlan("Build app", decompose, { retries: 0, onInvalid: (r) => rejections.push(r) }),
			).rejects.toThrow('Planning "Build app" (root) failed after 1 answer: Goal "B" lists itself as a prerequisite.');
			expect(prompts).toHaveLength(1);
			expect(rejections).toEqual([
				{
					path: "root",
					depth: 0,
					goal: "Build app",
					error: 'Goal "B" lists itself as a prerequisite.',
					answer: 1,
					retrying: false,
				},
			]);
		});

		it("with retries 1, a corrected second answer succeeds; the planner saw why the first was rejected", async () => {
			const { prompts, decompose } = scripted([selfDependent, split(spec("A"), spec("B", ["a"]))]);
			const rejections: PlanAnswerRejection[] = [];
			const plan = await buildLivePlan("Build app", decompose, { retries: 1, onInvalid: (r) => rejections.push(r) });
			expect(plan.modules.map((module) => [module.id, module.dependsOn])).toEqual([
				["M1", []],
				["M2", ["M1"]],
			]);
			expect(rejections.map((r) => [r.path, r.answer, r.retrying])).toEqual([["root", 1, true]]);
			expect(prompts[1]?.node.id).toBe("root");
			expect(prompts[1]?.prompt).toBe(
				`${prompts[0]?.prompt}\n\nYour previous answer was rejected: Goal "B" lists itself as a prerequisite.\nReturn corrected JSON only.`,
			);
		});

		it("re-asks after bad JSON (a SyntaxError) but never after a provider error", async () => {
			const bad = scripted([new SyntaxError("Unexpected token 'n'"), { splittable: false }]);
			const plan = await buildLivePlan("Build app", bad.decompose);
			expect(plan.modules).toHaveLength(0);
			expect(bad.prompts[1]?.prompt).toContain("Your previous answer was rejected: Unexpected token 'n'");
			const failing = scripted([new Error("429 Too Many Requests"), { splittable: false }]);
			await expect(buildLivePlan("Build app", failing.decompose)).rejects.toThrow(/^429 Too Many Requests$/);
			expect(failing.prompts).toHaveLength(1);
		});

		it("uses DEFAULT_KNOBS.planNodeRetries (1) when no retries are given", async () => {
			const { prompts, decompose } = scripted([selfDependent, selfDependent, { splittable: false }]);
			await expect(buildLivePlan("Build app", decompose)).rejects.toThrow(
				'Planning "Build app" (root) failed after 2 answers: Goal "B" lists itself',
			);
			expect(prompts).toHaveLength(2);
		});

		it("does not ask again once the planning was aborted, even with retries left", async () => {
			const abort = new AbortController();
			const prompts: PlanNodeContext[] = [];
			const rejections: PlanAnswerRejection[] = [];
			const decompose = async (context: PlanNodeContext): Promise<PlanNodeDecision> => {
				prompts.push(context);
				abort.abort();
				return selfDependent;
			};
			await expect(
				buildLivePlan("Build app", decompose, {
					signal: abort.signal,
					retries: 3,
					onInvalid: (r) => rejections.push(r),
				}),
			).rejects.toThrow(/aborted/);
			expect(prompts).toHaveLength(1);
			expect(rejections.map((r) => [r.answer, r.retrying])).toEqual([[1, false]]);
		});

		it("does not retry the depth limit (a limit, not a bad answer)", async () => {
			const { prompts, decompose } = scripted([split(spec("A"), spec("B")), split(spec("A1"), spec("A2"))]);
			await expect(buildLivePlan("Build app", decompose, { maxDepth: 1, retries: 3 })).rejects.toThrow(
				"Plan tree exceeds maxDepth at root.1.",
			);
			expect(prompts).toHaveLength(2);
		});

		it("rejects dependencies on non-siblings and on the parent, and sibling cycles", async () => {
			const fail = (decision: unknown) => buildLivePlan("Build app", scripted([decision]).decompose, { retries: 0 });
			await expect(fail(split(spec("A"), spec("B", ["Database"])))).rejects.toThrow(
				'Goal "B" depends on "Database", which is not one of its siblings ("A").',
			);
			await expect(fail(split(spec("A", ["Build app"]), spec("B")))).rejects.toThrow(
				"a subgoal cannot wait for its own parent",
			);
			await expect(fail(split(spec("A", ["B"]), spec("B", ["A"])))).rejects.toThrow(
				'Subgoals of "Build app" form a dependency cycle: A → B → A.',
			);
		});

		it("resolves a planner child's prerequisite to its sibling even when another branch has the same goal", async () => {
			const { decompose } = scripted([
				split(spec("Storage"), spec("Server")),
				split(spec("Schema"), spec("Tests", ["schema"])),
				split(spec("Schema"), spec("Routes", ["Schema"])),
			]);
			const plan = await buildLivePlan("Build app", decompose);
			expect(plan.modules.map((module) => [module.id, module.title, module.dependsOn])).toEqual([
				["M1.1", "Schema", []],
				["M1.2", "Tests", ["M1.1"]],
				["M2.1", "Schema", []],
				["M2.2", "Routes", ["M2.1"]],
			]);
		});

		it("accepts a planner child that repeats its parent's prerequisite (the prompt shows it); the child inherits it", async () => {
			const { prompts, decompose } = scripted([
				split(spec("Backend"), spec("Frontend", ["Backend"])),
				{ splittable: false },
				split(spec("UI"), spec("API client", ["Backend"])),
			]);
			const plan = await buildLivePlan("Build app", decompose, { retries: 0 });
			expect(prompts[2]?.prompt).toContain('"currentNode":{"goal":"Frontend","description":"Frontend"');
			expect(prompts[2]?.node.dependsOn).toEqual(["Backend"]);
			expect(plan.modules.map((module) => [module.id, module.title, module.dependsOn])).toEqual([
				["M1", "Backend", []],
				["M2.1", "UI", ["M1"]],
				["M2.2", "API client", ["M1"]],
			]);
			// a draft's prerequisite, repeated by a planner child of that draft
			const drafts = scripted([{ splittable: false }, split(spec("Load"), spec("Apply changes", ["Registry"]))]);
			const fromDrafts = await buildLivePlan("Build app", drafts.decompose, {
				modules: [
					{ id: "M1", title: "Registry", purpose: "Registry", instructions: "Registry" },
					{ id: "M2", title: "Apply", purpose: "Apply", instructions: "Apply", dependsOn: ["Registry"] },
				],
				retries: 0,
			});
			expect(fromDrafts.modules.map((module) => [module.id, module.dependsOn])).toEqual([
				["M1", []],
				["M2.1", ["M1"]],
				["M2.2", ["M1"]],
			]);
		});

		it("does not check seeded drafts like planner answers: drafts may depend across branches", async () => {
			const plan = await buildLivePlan("Build app", async () => ({ splittable: false }), {
				modules: [
					{ title: "Read", purpose: "Read", instructions: "Read" },
					{ title: "Write", purpose: "Write", instructions: "Write", dependsOn: ["Help"] },
					{ title: "Help", purpose: "Help", instructions: "Help" },
				],
				tree: {
					goal: "Build app",
					children: [{ goal: "Storage", children: [{ goal: "Read" }, { goal: "Write" }] }, { goal: "Help" }],
				},
				retries: 0,
			});
			expect(plan.modules.map((module) => [module.id, module.dependsOn])).toEqual([
				["M1.1", []],
				["M2", []],
				["M1.2", ["M2"]],
			]);
		});

		it("names the cycle of seeded drafts", async () => {
			await expect(
				buildLivePlan("Build app", async () => ({ splittable: false }), {
					modules: [
						{ id: "M1", title: "Read", purpose: "Read", instructions: "Read", dependsOn: ["Write"] },
						{ id: "M2", title: "Write", purpose: "Write", instructions: "Write", dependsOn: ["Read"] },
					],
				}),
			).rejects.toThrow("Plan has a dependency cycle: M1 → M2 → M1");
			// across branches of a submitted tree
			await expect(
				buildLivePlan("Build app", async () => ({ splittable: false }), {
					modules: [
						{ title: "Read", purpose: "Read", instructions: "Read", dependsOn: ["Help"] },
						{ title: "Write", purpose: "Write", instructions: "Write" },
						{ title: "Help", purpose: "Help", instructions: "Help", dependsOn: ["Read"] },
					],
					tree: {
						goal: "Build app",
						children: [{ goal: "Storage", children: [{ goal: "Read" }, { goal: "Write" }] }, { goal: "Help" }],
					},
				}),
			).rejects.toThrow("Plan has a dependency cycle: M1.1 → M2 → M1.1");
		});

		it("keeps the reason readable when the root goal is the user's whole request", async () => {
			const request = `Build a shop.\n\n${"Details. ".repeat(150)}`;
			const { decompose } = scripted([split(spec("A", ["B"]), spec("B", ["A"]))]);
			const error: Error = await buildLivePlan(request, decompose, { retries: 0 }).catch((e) => e);
			expect(error.message).toMatch(
				/^Planning "Build a shop\. Details\. [^"]*…" \(root\) failed after 1 answer: Subgoals of "[^"]*…" form a dependency cycle: A → B → A\.$/,
			);
			expect(error.message.length).toBeLessThan(300);
		});

		it("names the module whose draft prerequisite matches nothing", async () => {
			await expect(
				buildLivePlan("Build app", async () => ({ splittable: false }), {
					modules: [
						{ id: "M1", title: "Read", purpose: "Read", instructions: "Read" },
						{ id: "M2", title: "Write", purpose: "Write", instructions: "Write", dependsOn: ["Index"] },
					],
				}),
			).rejects.toThrow('Module "Write" (M2) depends on "Index", which matches no goal or module id in the plan.');
		});
	});
	describe("done-when criteria", () => {
		/** A decomposer answering by goal (a leaf without criteria by default), recording the goals it was asked. */
		function byGoal(answers: Record<string, unknown>) {
			const asked: string[] = [];
			const decompose = async ({ node }: PlanNodeContext): Promise<PlanNodeDecision> => {
				asked.push(node.goal);
				return (answers[node.goal] ?? { splittable: false }) as PlanNodeDecision;
			};
			return { asked, decompose };
		}
		const leaf = (...validation: string[]) => ({ splittable: false as const, validation });

		it("with requireCriteria, a planner leaf without criteria fails at its node (retries 0), naming the goal", async () => {
			// spec(goal)'s output is the goal itself: a placeholder, not a criterion
			const { asked, decompose } = byGoal({ "Build app": split(spec("Schema"), spec("Routes")) });
			const rejections: PlanAnswerRejection[] = [];
			const reason = 'Leaf "Schema" (root.1) has no done-when criteria; return {"splittable":false,"validation":[…]}.';
			await expect(
				buildLivePlan("Build app", decompose, {
					requireCriteria: true,
					retries: 0,
					onInvalid: (r) => rejections.push(r),
				}),
			).rejects.toThrow(`Planning "Schema" (root.1) failed after 1 answer: ${reason}`);
			// the rest of the tree was never asked
			expect(asked).toEqual(["Build app", "Schema"]);
			expect(rejections).toEqual([
				{ path: "root.1", depth: 1, goal: "Schema", error: reason, answer: 1, retrying: false },
			]);
			// the error is a MissingCriteriaError (a PlanAnswerError: asked again while retries remain)
			const error: Error = await buildLivePlan("Build app", decompose, { requireCriteria: true, retries: 0 }).catch(
				(e) => e,
			);
			expect(error.cause).toBeInstanceOf(MissingCriteriaError);
		});

		it("with requireCriteria, a leaf passes on its draft's criteria, its own, or real outputs; the first list wins", async () => {
			const { decompose } = byGoal({
				Read: leaf("ignored: the draft has criteria"),
				Write: leaf("write() stores a row"),
			});
			const plan = await buildLivePlan("Build app", decompose, {
				requireCriteria: true,
				modules: [
					{ title: "Read", purpose: "Read", instructions: "Read", validation: ["read() returns rows"] },
					{ title: "Write", purpose: "Write", instructions: "Write", outputs: ["db.py"] },
					{ title: "Index", purpose: "Index", instructions: "Index", outputs: ["index.py"] },
				],
			});
			expect(plan.modules.map((module) => [module.title, module.validation])).toEqual([
				["Read", ["read() returns rows"]],
				["Write", ["write() stores a row"]],
				// no criteria anywhere but a real output: the last resort
				["Index", ["index.py"]],
			]);
		});

		it('filters placeholders ("Verify X", "TBD", the goal itself) from every list', async () => {
			const { decompose } = byGoal({
				Read: leaf("TBD"),
				Write: leaf("Write", "Verify Write", "write() stores a row"),
			});
			const plan = await buildLivePlan("Build app", decompose, {
				requireCriteria: true,
				modules: [
					{
						title: "Read",
						purpose: "Read",
						instructions: "Read",
						validation: ["n/a", "Verify Read", "read() returns rows"],
					},
					{ title: "Write", purpose: "Write", instructions: "Write", validation: ["todo"] },
				],
			});
			expect(plan.modules.map((module) => module.validation)).toEqual([
				["read() returns rows"],
				["write() stores a row"],
			]);
			// a leaf whose lists hold only placeholders has no criteria
			await expect(
				buildLivePlan("Build app", byGoal({ "Build app": leaf("TBD", "Verify Build app") }).decompose, {
					requireCriteria: true,
					retries: 0,
				}),
			).rejects.toThrow('Leaf "Build app" (root) has no done-when criteria');
		});

		it("with retries, the corrected leaf answer's criteria are kept", async () => {
			const answers = [{ splittable: false }, leaf("add(2, 3) returns 5")];
			const prompts: string[] = [];
			const plan = await buildLivePlan(
				"Implement add(a, b)",
				async ({ prompt }) => {
					prompts.push(prompt);
					return answers.shift() as PlanNodeDecision;
				},
				{ requireCriteria: true, retries: 1, rootIsRequest: false },
			);
			expect(plan.modules[0]?.validation).toEqual(["add(2, 3) returns 5"]);
			expect(prompts[1]).toContain(
				'Your previous answer was rejected: Leaf "Implement add(a, b)" (root) has no done-when criteria',
			);
		});

		it("requireCriteria false (the default) keeps the old fallback", async () => {
			const { decompose } = byGoal({ "Build app": split(spec("Schema"), { ...spec("Routes"), output: [] }) });
			const plan = await buildLivePlan("Build app", decompose);
			expect(plan.modules.map((module) => [module.title, module.validation])).toEqual([
				["Schema", ["Schema"]],
				["Routes", ["Verify Routes"]],
			]);
			// a simple request stays one leaf with the root's auto-output
			const simple = await buildLivePlan("Add two numbers", async () => ({ splittable: false }));
			expect(simple.modules).toEqual([]);
			expect(simple.tree.output).toEqual(["Fulfill the user's request"]);
		});
	});

	describe("drafts by tree position", () => {
		it("a planner child whose goal equals a draft's title in another branch does not take that draft", async () => {
			const plan = await buildLivePlan(
				"Build app",
				async ({ node }) =>
					node.goal === "Apply"
						? split(spec("Load"), spec("Registry"))
						: { splittable: false, validation: [`${node.goal} works`] },
				{
					modules: [
						{ id: "M1", title: "Registry", purpose: "Registry", instructions: "Registry from the draft" },
						{ id: "M2", title: "Apply", purpose: "Apply", instructions: "Apply", dependsOn: ["M1"] },
					],
				},
			);
			// before, the second "Registry" took the draft's id M1 too
			expect(plan.modules.map((module) => [module.id, module.title, module.instructions])).toEqual([
				["M1", "Registry", "Registry from the draft"],
				["M2.1", "Load", "Load\n\nLoad"],
				["M2.2", "Registry", "Registry\n\nRegistry"],
			]);
			expect(plan.modules.map((module) => module.dependsOn)).toEqual([[], ["M1"], ["M1"]]);
		});

		it("a planner child whose goal equals a submitted parent goal elsewhere is asked, not seeded with its children", async () => {
			const asked: string[] = [];
			const plan = await buildLivePlan(
				"Build app",
				async ({ node }) => {
					asked.push(node.goal);
					return node.goal === "Help"
						? split(spec("Storage"), spec("Docs"))
						: { splittable: false, validation: [`${node.goal} works`] };
				},
				{
					modules: [
						{ title: "Read", purpose: "Read", instructions: "Read" },
						{ title: "Write", purpose: "Write", instructions: "Write" },
					],
					tree: {
						goal: "Build app",
						children: [{ goal: "Storage", children: [{ goal: "Read" }, { goal: "Write" }] }, { goal: "Help" }],
					},
				},
			);
			expect(asked).toEqual(["Help", "Read", "Write", "Storage", "Docs"]);
			expect(plan.modules.map((module) => [module.id, module.title])).toEqual([
				["M1.1", "Read"],
				["M1.2", "Write"],
				["M2.1", "Storage"],
				["M2.2", "Docs"],
			]);
		});
	});
});
