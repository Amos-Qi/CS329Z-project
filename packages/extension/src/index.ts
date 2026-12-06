/**
 * The modules extension: makes one pi agent's work visible and controllable as modules.
 *
 * - plan_modules / start_module / finish_module tools (the agent announces structure)
 * - tool_call / tool_result / message_end hooks (every action is attributed to the active module)
 * - boundary gates in the module tools (the host can pause, edit, revise or stop)
 *
 * See docs/design.md §3–§7.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	type BoundaryKind,
	type GoalEdit,
	isTestCommand,
	type ModuleVersion,
	type PlanVersion,
	type ValidationResult,
	writesFiles,
} from "@vcm/protocol";
import { Type } from "typebox";
import { captureArgs, contentText, fileChangesFor, parseTestRun, preview, stripAnsi } from "./capture.ts";
import { goalEditIsUnchanged, repairGoalPlan } from "./goal-repair.ts";
import { fillHaltedResults, HALTED_REASON, labelHaltedMessage, MODULE_TOOLS, PAUSED_TEXT } from "./halt.ts";
import type { BoundaryDecision, ModulesExtensionOptions, ModulesHost } from "./host.ts";
import { buildLivePlan } from "./live-plan.ts";
import type { PlanNodeDecision } from "./plan-tree.ts";
import { MODULE_PROTOCOL } from "./prompt.ts";
import { formatModule, ModuleStore, type PlannedGoalInput } from "./store.ts";

export { captureArgs, contentText, preview, stripAnsi } from "./capture.ts";
export { goalEditIsUnchanged } from "./goal-repair.ts";
export { MODULE_TOOLS } from "./halt.ts";
export type {
	BoundaryDecision,
	BoundaryRequest,
	CheckpointRequest,
	ModulesExtensionOptions,
	ModulesHost,
} from "./host.ts";
export {
	AgentPlanTreeNode,
	buildAgentPlanTree,
	buildPlanNodePrompt,
	type PlanNodeContext,
	type PlanNodeDecision,
	type PlanNodeDecomposer,
	type PlanNodeSpec,
	type PlanTreeOptions,
} from "./plan-tree.ts";
export { MODULE_PROTOCOL } from "./prompt.ts";
export { formatModule, ModuleStore, type PlannedGoalInput, type PlannedModuleInput } from "./store.ts";

const EDIT_TOOLS = new Set(["edit", "write"]);

const UNASSIGNED_REMINDER =
	"[modules] Note: no module is active, so this action is recorded as unassigned. Call start_module before working on a module.";
const PLAN_REQUIRED =
	"[modules] This request needs more than two tool calls. Break the remaining work into subgoals and call plan_modules, then start_module, before continuing.";
const COMMAND_REMINDER =
	"[modules] Note: change files with the edit and write tools, not with shell commands, so the overseer can review the diff.";
const GATE_REASON =
	"[modules] Blocked: no module is active. Call plan_modules (if you have no plan yet) and start_module first; then retry this change.";

const ModuleInput = Type.Object({
	id: Type.Optional(
		Type.String({ description: "Existing module id (e.g. M2) to keep or revise. Omit for a new module." }),
	),
	title: Type.String({
		description:
			"The smallest meaningful independently verifiable subgoal, named with a verb and object. Separate infrastructure from the features it supports.",
	}),
	label: Type.Optional(
		Type.String({ description: "One or two words for the plan overview, e.g. 'Rounding'. Defaults to the title." }),
	),
	purpose: Type.String({
		description: "The single outcome this module delivers and how it contributes to the user's larger goal.",
	}),
	instructions: Type.String({
		description: "Concrete steps serving only this module's one outcome, including focused verification.",
	}),
	inputs: Type.Optional(Type.Array(Type.String(), { description: "Files, facts or artifacts this module needs." })),
	outputs: Type.Optional(Type.Array(Type.String(), { description: "Files or artifacts this module produces." })),
	dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Ids (or titles) of prerequisite modules." })),
	validation: Type.Optional(
		Type.Array(Type.String(), { description: "Observable criteria verifying this module's single outcome." }),
	),
	skills: Type.Optional(Type.Array(Type.String(), { description: "Names of skills this module uses, if any." })),
});

const GoalNodeSchema = Type.Object({
	id: Type.Optional(Type.String()),
	goal: Type.String({ minLength: 1 }),
	description: Type.Optional(Type.String()),
	input: Type.Optional(Type.Array(Type.String())),
	output: Type.Optional(Type.Array(Type.String())),
	moduleId: Type.Optional(Type.String({ description: "Leaf only: matching executable module id or title." })),
	children: Type.Optional(Type.Array(Type.Ref("#/$defs/GoalNode"))),
});

const PlanParams = Type.Object(
	{
		rationale: Type.String({ description: "Why the work is split this way, or what changed since the last plan." }),
		goal: Type.Optional(
			Type.String({
				minLength: 1,
				description: "The user's full goal. The runtime recursively builds and checks the plan tree.",
			}),
		),
		modules: Type.Optional(
			Type.Array(ModuleInput, {
				minItems: 1,
				maxItems: 200,
				description:
					"Optional draft subgoals or existing modules to refine. The runtime checks each leaf and splits it further when needed; this is not a final flat plan.",
			}),
		),
		tree: Type.Optional(
			Type.Unsafe<PlannedGoalInput>(
				Type.Ref("#/$defs/GoalNode", {
					description:
						"Goal hierarchy rooted at the user's request. Parent goals contain children; each leaf links to one module by moduleId or matching goal/title. Include every module exactly once.",
				}),
			),
		),
	},
	{ $defs: { GoalNode: GoalNodeSchema } },
);

const StartParams = Type.Object({ id: Type.String({ description: "Module id from the current plan." }) });

const FinishParams = Type.Object({
	id: Type.String({ description: "The active module's id." }),
	status: StringEnum(["completed", "failed"] as const),
	summary: Type.String({ description: "What was done, in two or three sentences." }),
	outputs: Type.Optional(Type.Array(Type.String())),
	validation: Type.Optional(
		Type.Array(
			Type.Object({
				criterion: Type.String(),
				met: Type.Boolean(),
				evidence: Type.Optional(Type.String({ description: "E.g. the test command and its result." })),
			}),
		),
	),
});

function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

function describeEdits(versions: ModuleVersion[], note: string | undefined): string {
	const parts = versions.map(
		(v) => `The overseer edited ${v.moduleId} (now instructions v${v.version}):\n${formatModule(v)}`,
	);
	if (note) parts.push(`Overseer note: ${note}`);
	return parts.length ? `\n\n${parts.join("\n\n")}` : "";
}

/** The session entry just before the assistant message that issued `toolCallId` (rewind target). */
function entryBeforeToolCall(ctx: ExtensionContext, toolCallId: string): string | null | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message") continue;
		const message = entry.message as { role?: string; content?: unknown };
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		if (
			message.content.some(
				(block: { type?: string; id?: string }) => block.type === "toolCall" && block.id === toolCallId,
			)
		) {
			return entry.parentId;
		}
	}
	return undefined;
}

export interface ModulesExtension {
	factory: ExtensionFactory;
	store: ModuleStore;
	reviseGoal(edit: GoalEdit, signal?: AbortSignal): Promise<{ plan: PlanVersion; affected: string[] }>;
}

async function planningJson(
	ctx: ExtensionContext,
	prompt: string,
	signal?: AbortSignal,
	maxTokens = 4096,
): Promise<unknown> {
	if (!ctx.model) throw new Error("No model is configured for plan decomposition.");
	const response = await ctx.modelRegistry.complete(
		ctx.model,
		{
			messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
		},
		{ signal, maxTokens },
	);
	if (response.stopReason === "error" || response.stopReason === "aborted")
		throw new Error(response.errorMessage ?? "Planning was interrupted.");
	return JSON.parse(
		contentText(response.content)
			.trim()
			.replace(/^```(?:json)?\s*\n?/, "")
			.replace(/\s*```$/, ""),
	);
}

export function createModulesExtension(host: ModulesHost, options: ModulesExtensionOptions = {}): ModulesExtension {
	const store = new ModuleStore((event) => host.emit(event));
	const testPattern = options.testCommandPattern;
	const isTest = (command: unknown): command is string =>
		typeof command === "string" && isTestCommand(command, testPattern);
	const remind = options.remindUnassigned ?? true;
	const gateEdits = options.gateEdits ?? false;
	let boundaryCounter = 0;
	// pi ends a run after a tool batch only if every call in it terminates, and keeps going for queued
	// messages, so a boundary that stops the run aborts it (as the server does) and blocks whatever is
	// left of the batch (halt.ts tidies what the stop leaves in the conversation); cleared when the next
	// run starts
	let halted = false;
	let directCalls = 0;
	let userRequest: string | undefined;
	let modelContext: ExtensionContext | undefined;

	function halt(ctx: ExtensionContext) {
		halted = true;
		ctx.abort();
		return { content: text(PAUSED_TEXT), details: undefined, terminate: true };
	}

	async function gate(
		boundary: BoundaryKind,
		moduleId: string | undefined,
		signal: AbortSignal | undefined,
	): Promise<BoundaryDecision> {
		const boundaryId = `b${++boundaryCounter}`;
		return host.boundary({ boundaryId, boundary, moduleId, attemptId: store.activeAttemptId ?? undefined }, signal);
	}

	async function checkpoint(boundary: BoundaryKind, attemptId: string | undefined, sessionEntryId?: string | null) {
		const cp = await host.checkpoint?.({ boundary, attemptId, sessionEntryId, planVersion: store.planVersion });
		if (cp) host.emit({ type: "checkpoint", checkpoint: cp });
		return cp;
	}

	const factory: ExtensionFactory = (pi: ExtensionAPI) => {
		pi.on("before_agent_start", (event, ctx) => {
			modelContext = ctx;
			halted = false;
			if (event.messageType === "user") directCalls = 0;
			if (event.messageType === "user" && userRequest === undefined) userRequest = event.prompt;
			event.systemPromptOptions.sections.module_protocol = MODULE_PROTOCOL;
			if (options.requirePlan)
				event.systemPromptOptions.sections.benchmark_workflow =
					"This benchmark requires a module plan. Call plan_modules with the user's full request before implementation, even for a simple fix. Read tools may inspect the repository before planning. Execute and verify all planned leaves through start_module and finish_module.";
		});

		pi.registerTool({
			name: "plan_modules",
			label: "Plan modules",
			description:
				"For complex work, supply goal and rationale. The runtime builds a complete BFS plan tree, checking every subgoal until unsplittable, and returns executable leaf module ids. Optional modules/tree are drafts to refine, not final plans. Call again to revise the plan.",
			promptSnippet: "plan_modules: declare or revise the ordered list of modules (subgoals)",
			parameters: PlanParams,
			executionMode: "sequential",
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				const goal = userRequest ?? params.goal ?? params.tree?.goal;
				if (!goal?.trim()) throw new Error("Provide the user's goal to build a plan tree.");
				const refined = await buildLivePlan(
					goal,
					async ({ prompt }) => {
						onUpdate?.({ content: text("Building the goal tree…"), details: undefined });
						return (await planningJson(ctx, prompt, signal)) as PlanNodeDecision;
					},
					{ modules: params.modules, tree: params.tree, signal },
				);
				const plan = store.plan(refined.modules, params.rationale, "agent", refined.tree);
				await checkpoint("after_plan", undefined);
				const decision = await gate("after_plan", undefined, signal);
				if (decision.action !== "continue") return halt(ctx);
				const edited = store.applyEdits(decision.edits ?? []);
				const listing = plan.moduleOrder
					.map((id) => {
						const m = store.latest(id);
						return m
							? `- ${id}: ${m.title}${m.dependsOn.length ? ` (after ${m.dependsOn.join(", ")})` : ""}`
							: `- ${id}`;
					})
					.join("\n");
				return {
					content: text(
						`Plan v${plan.version} recorded:\n${listing}\n\nNext: call start_module with the first module's id.${describeEdits(edited, decision.note)}`,
					),
					details: { planVersion: plan.version, moduleOrder: plan.moduleOrder },
				};
			},
		});

		pi.registerTool({
			name: "start_module",
			label: "Start module",
			description:
				"Start working on one module from the current plan. Returns the module's authoritative definition, which may include edits from the overseer. Only one module can be active.",
			promptSnippet: "start_module: begin one planned module; returns its authoritative instructions",
			parameters: StartParams,
			executionMode: "sequential",
			async execute(toolCallId, params, signal, _onUpdate, ctx) {
				if (!store.hasModule(params.id) || !store.currentPlan?.moduleOrder.includes(params.id)) {
					throw new Error(
						`Unknown module "${params.id}". Known modules: ${store.currentPlan?.moduleOrder.join(", ") ?? "none (call plan_modules first)"}.`,
					);
				}
				const active = store.activeAttempt;
				if (active) {
					throw new Error(
						`Module ${active.moduleId} is still active. Call finish_module for it before starting ${params.id}.`,
					);
				}
				const decision = await gate("before_start", params.id, signal);
				if (decision.action !== "continue") return halt(ctx);
				store.applyEdits(decision.edits ?? []);

				const startEntryId = entryBeforeToolCall(ctx, toolCallId);
				const cp = await host.checkpoint?.({
					boundary: "before_start",
					sessionEntryId: startEntryId,
					planVersion: store.planVersion,
				});
				const attempt = store.startAttempt(params.id, startEntryId, cp?.commit);
				if (cp) host.emit({ type: "checkpoint", checkpoint: { ...cp, attemptId: attempt.attemptId } });

				const version = store.latest(params.id) as ModuleVersion;
				const note = decision.note ? `\n\nOverseer note: ${decision.note}` : "";
				return {
					content: text(
						`Started ${attempt.attemptId} (attempt ${attempt.n}).\n\n${formatModule(version)}${note}\n\nWhen done, call finish_module with id "${params.id}".`,
					),
					details: { attemptId: attempt.attemptId, moduleVersion: version.version },
				};
			},
		});

		pi.registerTool({
			name: "finish_module",
			label: "Finish module",
			description:
				"Finish the active module with an honest status, a summary, its outputs and one validation result per criterion.",
			promptSnippet: "finish_module: end the active module with status, summary and validation results",
			parameters: FinishParams,
			executionMode: "sequential",
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const attempt = store.activeAttempt;
				if (!attempt) throw new Error("No module is active. Call start_module first.");
				if (attempt.moduleId !== params.id) {
					throw new Error(`The active module is ${attempt.moduleId}, not ${params.id}.`);
				}
				const cp = await checkpoint("after_finish", attempt.attemptId);
				const diffed =
					cp && attempt.startCheckpoint && host.diffCheckpoints
						? await host.diffCheckpoints(attempt.startCheckpoint, cp.commit)
						: undefined;
				const validation: ValidationResult[] | undefined = params.validation?.map((v) => ({
					criterion: v.criterion,
					met: v.met,
					evidence: v.evidence,
				}));
				store.endAttempt(attempt.attemptId, {
					status: params.status,
					summary: params.summary,
					outputs: params.outputs,
					validation,
					endCheckpoint: cp?.commit,
					fileChanges: diffed,
				});

				const decision = await gate("after_finish", params.id, signal);
				if (decision.action !== "continue") return halt(ctx);
				const edited = store.applyEdits(decision.edits ?? []);
				const next = store.nextUnfinishedModule();
				const hint = next ? ` Next in the plan: ${next}.` : " All planned modules are finished.";
				return {
					content: text(
						`Finished ${attempt.attemptId} as ${params.status}.${hint}${describeEdits(edited, decision.note)}`,
					),
					details: { attemptId: attempt.attemptId, status: params.status },
				};
			},
		});

		pi.on("tool_call", (event) => {
			if (halted) return { block: true, reason: HALTED_REASON, terminate: true };
			if (MODULE_TOOLS.has(event.toolName) || event.parentToolCallId) return;
			const input = event.input as Record<string, unknown>;
			const hasPlan = store.planVersion > 0;
			if (options.requirePlan && !hasPlan && event.toolName !== "read")
				return {
					block: true,
					reason: "[modules] Call plan_modules before implementation; this benchmark requires a plan.",
				};
			if (!hasPlan && directCalls >= 2) return { block: true, reason: PLAN_REQUIRED };
			// Shell commands can write files too. Once a plan exists, every work tool must belong
			// to a module instead of relying on the model to honor the prompt or shell heuristics.
			if (gateEdits && hasPlan && !store.activeAttemptId) {
				return { block: true, reason: GATE_REASON };
			}
			if (!hasPlan) directCalls++;
			host.emit({
				type: "action_started",
				action: {
					actionId: event.toolCallId,
					attemptId: store.activeAttemptId,
					tool: event.toolName,
					args: captureArgs(input),
					startedAt: Date.now(),
					isTest: event.toolName === "bash" && isTest(input.command),
				},
			});
		});

		pi.on("tool_result", (event) => {
			if (MODULE_TOOLS.has(event.toolName) || event.parentToolCallId) return;
			let content = event.content;
			let changed = false;
			const original = contentText(content);
			const rewritten = host.rewriteToolResult?.(event.toolName, event.input, original);
			if (rewritten !== undefined) {
				content = text(rewritten);
				changed = true;
			}
			const seen = stripAnsi(rewritten ?? original);
			const command = typeof event.input.command === "string" ? event.input.command : undefined;
			host.emit({
				type: "action_ended",
				actionId: event.toolCallId,
				isError: event.isError,
				resultPreview: preview(seen),
				fileChanges: fileChangesFor(event.toolName, event.input, event.details),
				test: event.toolName === "bash" && isTest(command) ? parseTestRun(command, seen, event.isError) : undefined,
			});
			const writes = EDIT_TOOLS.has(event.toolName) || (!!command && writesFiles(command));
			if (remind && writes) {
				const reminder =
					!store.activeAttemptId && store.planVersion > 0
						? UNASSIGNED_REMINDER
						: event.toolName === "bash"
							? COMMAND_REMINDER
							: undefined;
				if (reminder) {
					content = [...content, ...text(reminder)];
					changed = true;
				}
			}
			return changed ? { content } : undefined;
		});

		// The other calls of a batch that a boundary stopped never ran: they read HALTED_REASON, not pi-ai's
		// "No result provided", if the conversation goes on (stateless, never in the trace)
		pi.on("context", (event) => {
			const filled = fillHaltedResults(event.messages);
			return filled ? { messages: filled } : undefined;
		});

		pi.on("message_end", (event) => {
			// the empty message pi stores when it streams once more after a halt is our stop, not a model error
			const labelled = halted ? labelHaltedMessage(event.message) : undefined;
			if (labelled) return { message: labelled };
			const message = event.message as { role?: string; content?: unknown };
			if (message.role !== "assistant" || !Array.isArray(message.content)) return;
			const said = contentText(message.content).trim();
			if (said) host.emit({ type: "assistant_text", attemptId: store.activeAttemptId, text: said });
		});
	};

	return {
		factory,
		store,
		async reviseGoal(edit, signal) {
			const current = store.currentPlan;
			if (!current || current.version !== edit.planVersion)
				throw new Error("The plan changed. Reopen the goal before saving.");
			if (!modelContext) throw new Error("No agent model is available for goal repair.");
			const ctx = modelContext;
			const modules = current.moduleOrder.map((id) => {
				const version = store.latest(id) as ModuleVersion;
				return { ...version, id: version.moduleId };
			});
			const tree = current.tree ?? {
				id: "root",
				goal: userRequest ?? "User request",
				description: "",
				input: [],
				output: [],
				children: modules.map((module) => ({
					id: `goal-${module.id}`,
					goal: module.title,
					description: module.instructions,
					input: module.inputs,
					output: module.outputs,
					moduleId: module.id,
					children: [],
				})),
			};
			if (goalEditIsUnchanged(tree, edit)) return { plan: current, affected: [] };
			const revised = await repairGoalPlan(
				tree,
				modules,
				edit,
				{
					review: (prompt) => planningJson(ctx, prompt, signal, 8192),
					decompose: async ({ prompt }) => (await planningJson(ctx, prompt, signal)) as PlanNodeDecision,
				},
				signal,
			);
			if (
				store.currentPlan?.version !== current.version ||
				modules.some((module) => store.latest(module.id)?.version !== module.version)
			) {
				throw new Error("The plan changed during repair. Reopen the goal before saving.");
			}
			signal?.throwIfAborted();
			const touched = new Set(revised.affected);
			if (store.activeAttempt) touched.add(store.activeAttempt.moduleId);
			const plan = store.plan(
				revised.modules,
				`Goal ${edit.nodeId} contract revised; related workflow adapted`,
				"user",
				revised.tree,
			);
			store.invalidateModules(touched, `Goal ${edit.nodeId} changed; recompute affected results`);
			userRequest = revised.tree.goal;
			return { plan, affected: [...touched] };
		},
	};
}
