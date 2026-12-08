/** Reproducible study traces through the real module tools; no LLM calls or invented model trajectory. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type FauxResponseStep, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { createFauxSession } from "@vcm/extension/testing";
import { reduceTrace } from "@vcm/protocol";
import { Run } from "../../packages/server/src/run.ts";
import { loadTask } from "../../packages/server/src/tasks.ts";

const tasksDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const project = resolve(tasksDir, "..");
const ids = ["memory-wiki-updates", "trip-expenses", "photo-timeline"];
const { values } = parseArgs({
	options: {
		task: { type: "string", default: "all" },
		condition: { type: "string", default: "seeded" },
		"runs-dir": { type: "string", default: join(project, "runs") },
	},
});
if (values.task !== "all" && !ids.includes(values.task)) throw new Error("Unknown study task");
if (values.condition !== "seeded" && values.condition !== "reference") throw new Error("Unknown study condition");
const python = join(tasksDir, ".venv", "bin", "python");
if (!existsSync(python)) throw new Error("Run uv sync --project tasks first.");
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const call = (name: string, args: object) =>
	fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]), { stopReason: "toolUse" });

for (const taskId of values.task === "all" ? ids : [values.task]) {
	const taskDir = join(tasksDir, taskId);
	const key = JSON.parse(readFileSync(join(taskDir, "study", "researcher-key.json"), "utf8"));
	const plan = JSON.parse(readFileSync(join(taskDir, "study", "plan.json"), "utf8"));
	if (values.condition === "reference") {
		for (const module of plan.modules) {
			if (module.id === key.faulty_module) {
				module.instructions = key.correct_design;
				module.validation = [key.correct_validation];
			}
		}
		const visit = (node: { id: string; description: string; children?: any[] }) => {
			if (node.id === key.faulty_module) node.description = key.correct_design;
			for (const child of node.children ?? []) visit(child);
		};
		visit(plan.tree);
	}
	const task = loadTask(taskDir);
	const steps: FauxResponseStep[] = [call("plan_modules", { ...plan, goal: task.prompt })];
	for (const module of plan.modules) {
		steps.push(call("start_module", { id: module.id }));
		const files: string[] = key.module_files[module.id];
		for (const file of files) {
			let content = readFileSync(join(taskDir, "reference", file), "utf8");
			if (values.condition === "seeded" && file === key.mutation.file) {
				if (content.split(key.mutation.old).length !== 2) throw new Error("Mutation must match exactly once");
				content = content.replace(key.mutation.old, key.mutation.new);
			}
			steps.push(call("write", { path: file, content }));
		}
		const check =
			values.condition === "reference" && module.id === key.faulty_module
				? key.correct_check
				: key.module_checks[module.id];
		const command = files.length
			? `${quote(python)} -m py_compile ${files.map(quote).join(" ")} && ${quote(python)} -c ${quote(check)}`
			: `${quote(python)} -m pytest -q tests`;
		steps.push(call("bash", { command }));
		steps.push(
			call("finish_module", {
				id: module.id,
				status: "completed",
				summary: files.length
					? "Wrote this step's files and checked the stated module behavior."
					: "Ran the supplied nominal test only.",
				validation: [
					{
						criterion: module.validation[0],
						met: true,
						evidence: `${command} completed successfully. This checks the authored module design, not full task acceptance.`,
					},
				],
			}),
		);
	}
	steps.push(
		fauxAssistantMessage(
			fauxText(
				"Scripted study implementation recorded. Module-design checks and the nominal test passed; full task acceptance was not run in this recording.",
			),
		),
	);
	const stamp = new Date()
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");
	let runId = `study-${taskId}-${stamp}`;
	const runsDir = resolve(values["runs-dir"]);
	for (let n = 2; existsSync(join(runsDir, runId)); n++) runId = `study-${taskId}-${stamp}-${n}`;
	const runDir = join(runsDir, runId);
	let cleanup: (() => void) | undefined;
	let run: Run | undefined;
	try {
		run = await Run.create({
			runId,
			runDir,
			task,
			pauseAfterPlan: false,
			settings: { agent: "scripted" },
			createSession: async ({ extension, workspace, agentDir, sessionDir }) => {
				const faux = await createFauxSession(extension, steps, { cwd: workspace, agentDir, sessionDir });
				cleanup = faux.cleanup;
				return { session: faux.session, model: "faux/faux-1" };
			},
		});
		run.start();
		await run.settled();
		const state = reduceTrace(run.trace.events);
		if (state.status !== "completed") throw new Error(state.error ?? `Run ended as ${state.status}`);
		if (run.trace.events.some((e) => e.type === "module_tool_error"))
			throw new Error("Scripted module tools rejected a step");
		if (run.trace.events.some((e) => e.type === "action_ended" && e.isError))
			throw new Error("A recorded implementation or module check failed");
		execFileSync(
			python,
			[
				join(tasksDir, "study-tools", "manage.py"),
				"reproduce",
				taskId,
				"--workspace",
				run.workspace,
				"--out",
				join(runDir, "participant"),
			],
			{ stdio: "pipe" },
		);
		const lines = [task.prompt, ""];
		const visit = (
			node: { id: string; goal: string; description: string; input: string[]; output: string[]; children?: any[] },
			depth = 0,
		) => {
			lines.push(`${"  ".repeat(depth)}${node.id}: ${node.goal}`);
			const prefix = "  ".repeat(depth + 1);
			lines.push(...node.description.split("\n").map((line) => `${prefix}${line}`));
			lines.push(`${prefix}Inputs: ${node.input.join("; ")}`);
			lines.push(`${prefix}Outputs: ${node.output.join("; ")}`);
			const module = plan.modules.find((m: { id: string }) => m.id === node.id);
			if (module) {
				lines.push(`${"  ".repeat(depth + 1)}Prerequisites: ${module.dependsOn.join(", ") || "none"}`);
				lines.push(`${"  ".repeat(depth + 1)}Checks: ${module.validation.join("; ")}`);
			}
			for (const child of node.children ?? []) visit(child, depth + 1);
		};
		visit(plan.tree);
		writeFileSync(join(runDir, "participant", "plan.txt"), `${lines.join("\n")}\n`);
		writeFileSync(join(runDir, "plan.json"), `${JSON.stringify(run.store.currentPlan, null, 2)}\n`);
		writeFileSync(join(runDir, "solution.patch"), await run.implementationPatch());
		writeFileSync(
			join(runDir, "study-session.json"),
			`${JSON.stringify(
				{
					origin: "researcher-authored scripted study case",
					condition: values.condition,
					taskId,
					modelCalls: 0,
					runId,
					participant: "participant/participant.md",
				},
				null,
				2,
			)}\n`,
		);
		console.log(`${taskId}: ${runDir}\n  Participant brief: ${join(runDir, "participant", "participant.md")}`);
	} finally {
		run?.dispose();
		cleanup?.();
	}
}
