/**
 * The modules extension: makes one pi agent's work visible and controllable as modules.
 *
 * - plan_modules / start_module / finish_module tools (the agent announces structure)
 * - tool_call / tool_result / message_end hooks (every action is attributed to the active module)
 * - boundary gates in the module tools (the host can pause, edit, revise or stop)
 *
 * See docs/design.md §3–§7.
 */

import { StringEnum, type Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	type BlockKind,
	type BoundaryKind,
	GATE_TEXT,
	type GoalEdit,
	goalRepairInvalidation,
	goalRepairRationale,
	isTestCommand,
	type ModelUsage,
	type ModuleVersion,
	type PlanningPurpose,
	type PlanVersion,
	type ProtocolKnobs,
	resolveKnobs,
	type TraceEventBody,
	type ValidationResult,
	writesFiles,
} from "@vcm/protocol";
import { Type } from "typebox";
import { captureArgs, contentText, fileChangesFor, parseTestRun, preview, stripAnsi } from "./capture.ts";
import { goalEditIsUnchanged, repairGoalPlan } from "./goal-repair.ts";
import { fillHaltedResults, HALTED_REASON, labelHaltedMessage, MODULE_TOOLS, PAUSED_TEXT } from "./halt.ts";
import type { BoundaryDecision, ModulesExtensionOptions, ModulesHost } from "./host.ts";
import { buildLivePlan, type LivePlanProgress, type PlanAnswerRejection } from "./live-plan.ts";
import type { PlanNodeContext, PlanNodeDecision } from "./plan-tree.ts";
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
/** Pre-plan policy "remind": a change before any plan runs and is followed by this (main's pre-#17 behaviour). */
const UNPLANNED_REMINDER =
	"[modules] Note: there is no module plan yet, so this change is recorded outside any module. Call plan_modules, then start_module, before changing files.";
const COMMAND_REMINDER =
	"[modules] Note: change files with the edit and write tools, not with shell commands, so the overseer can review the diff.";

// The gate's refusals start with GATE_TEXT (protocol legacy.ts), so a trace reader can classify them by text
// too; halt.ts's HALTED_REASON starts with GATE_TEXT.halted.
const GATE_REASON = `${GATE_TEXT.no_module} Call plan_modules (if you have no plan yet) and start_module first; then retry this change.`;
const PLAN_FIRST_REASON = `${GATE_TEXT.plan_first}; this benchmark requires a plan.`;

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** The pre-plan block's text for an allowance of `n` direct tool calls per user prompt (n = 2: today's text). */
function planRequired(n: number): string {
	if (n <= 0)
		return `${GATE_TEXT.plan_required} a module plan before any tool call. Break the work into subgoals and call plan_modules, then start_module, before continuing.`;
	const count = COUNT_WORDS[n] ?? String(n);
	return `${GATE_TEXT.plan_required} more than ${count} tool call${n === 1 ? "" : "s"}. Break the remaining work into subgoals and call plan_modules, then start_module, before continuing.`;
}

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

/** plan_modules' parameters; `maxDraftModules` (knob) caps the draft list, and pi rejects a longer one before execute. */
function planParams(maxDraftModules: number) {
	return Type.Object(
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
					maxItems: maxDraftModules,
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
}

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
	/** The effective protocol knobs (options resolved once, aliases mapped): what a host records for the run. */
	readonly knobs: Readonly<ProtocolKnobs>;
	reviseGoal(edit: GoalEdit, signal?: AbortSignal): Promise<{ plan: PlanVersion; affected: string[] }>;
}

/** The knobs an extension runs with: the deprecated aliases first, then `options.knobs` (its unset keys ignored). */
function extensionKnobs(options: ModulesExtensionOptions): Readonly<ProtocolKnobs> {
	const explicit = Object.fromEntries(
		Object.entries(options.knobs ?? {}).filter(([, value]) => value !== undefined),
	) as Partial<ProtocolKnobs>;
	return Object.freeze(
		resolveKnobs({
			// the library's gate default is "off" (DEFAULT_KNOBS' "all" is the server's)
			gate: options.gateEdits ? "all" : "off",
			requirePlan: options.requirePlan,
			remindUnassigned: options.remindUnassigned,
			...explicit,
		}),
	);
}

// ---- planning: the planner's model calls are recorded as planning_started / _step / _ended -------------

/**
 * One planner run (a plan_modules tree, or a goal repair). Every model call is counted and its usage added
 * to the planning's total, also when its answer is rejected.
 */
interface Planning {
	/** A goal-repair review call; its step is recorded as soon as the answer parses. */
	review(prompt: string): Promise<unknown>;
	/**
	 * A node decision; its step is recorded when buildLivePlan reports the node (after the answer was accepted),
	 * or as "invalid" when buildLivePlan rejects it. Bad JSON throws the parse's SyntaxError, which
	 * buildLivePlan treats as a rejected answer (asked again while retries remain).
	 */
	decide(prompt: string, node: PlanNodeContext["node"]): Promise<PlanNodeDecision>;
	/** buildLivePlan's onProgress. A seeded node (children from the draft, no model call) counts but has no step. */
	progress(progress: LivePlanProgress): void;
	/** buildLivePlan's onInvalid: the node's last answer is recorded as an "invalid" step. */
	invalid(rejection: PlanAnswerRejection): void;
}

type PlanningStep = Extract<TraceEventBody, { type: "planning_step" }>;
/** What a model answer contributes to its step: everything except the outcome and the planning's counters. */
type PlanningAnswer = Omit<PlanningStep, "type" | "planningId" | "outcome" | "checked" | "pending">;

/** A fresh zero total for each planning (an emitted event never shares an object with another). */
function zeroUsage(): ModelUsage {
	return { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
}

/** pi's usage in stats.json's shape (tokens.total = totalTokens, cost = cost.total in USD). */
function modelUsage(usage: Usage): ModelUsage {
	return {
		tokens: {
			input: usage.input ?? 0,
			output: usage.output ?? 0,
			cacheRead: usage.cacheRead ?? 0,
			cacheWrite: usage.cacheWrite ?? 0,
			total: usage.totalTokens ?? 0,
		},
		cost: usage.cost?.total ?? 0,
	};
}

function addUsage(a: ModelUsage, b: ModelUsage): ModelUsage {
	return {
		tokens: {
			input: a.tokens.input + b.tokens.input,
			output: a.tokens.output + b.tokens.output,
			cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
			cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
			total: a.tokens.total + b.tokens.total,
		},
		cost: a.cost + b.cost,
	};
}

function clip(value: string, max: number): string {
	return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The planner's JSON answer, tolerating a Markdown code fence around it. */
function parseAnswer(content: string): unknown {
	return JSON.parse(
		content
			.trim()
			.replace(/^```(?:json)?\s*\n?/, "")
			.replace(/\s*```$/, ""),
	);
}

export function createModulesExtension(host: ModulesHost, options: ModulesExtensionOptions = {}): ModulesExtension {
	const knobs = extensionKnobs(options);
	// a repaired subtree is rebuilt with its own depth budget under an existing node, hence twice maxDepth
	const store = new ModuleStore((event) => host.emit(event), {
		treeNodes: knobs.maxNodes,
		treeDepth: 2 * knobs.maxDepth,
	});
	const treeLimits = { maxDepth: knobs.maxDepth, maxNodes: knobs.maxNodes };
	const testPattern = options.testCommandPattern;
	const isTest = (command: unknown): command is string =>
		typeof command === "string" && isTestCommand(command, testPattern);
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

	let planningCounter = 0;

	/**
	 * Runs `run` as one recorded planning: planning_started, a planning_step per model answer, then exactly one
	 * planning_ended (completed; aborted when `signal` was aborted; otherwise failed), and rethrows any error.
	 */
	async function withPlanning<T>(
		kind: "plan" | "repair",
		meta: { toolCallId: string } | { nodeId: string },
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		run: (planning: Planning) => Promise<T>,
	): Promise<T> {
		const planningId = `p${++planningCounter}`;
		const startedAt = Date.now();
		const versionBefore = store.planVersion;
		const purpose: PlanningPurpose = kind === "plan" ? "plan-node" : "repair-decompose";
		let checked = 0;
		let pending = 0;
		let calls = 0;
		let usage = zeroUsage();
		// node answers buildLivePlan has neither reported (progress) nor rejected (invalid) yet, by BFS path
		const unreported = new Map<string, PlanningAnswer>();
		const step = (
			answer: PlanningAnswer,
			outcome: PlanningStep["outcome"],
			fields: { error?: string; children?: number } = {},
		) => {
			const { usage: spent, model, durationMs, ...where } = answer;
			host.emit({
				type: "planning_step",
				planningId,
				...where,
				outcome,
				...fields,
				checked,
				pending,
				...(spent ? { usage: spent } : {}),
				model,
				durationMs,
			});
		};

		/** One model call: counted, its usage added; a provider error or abort is recorded as an "error" step and thrown. */
		async function ask(prompt: string, answer: Omit<PlanningAnswer, "durationMs">, maxTokens: number) {
			const model = ctx.model;
			if (!model) throw new Error("No model is configured for plan decomposition.");
			const started = Date.now();
			calls++;
			const response = await ctx.modelRegistry.complete(
				model,
				{ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
				{ signal, maxTokens },
			);
			const spent = response.usage ? modelUsage(response.usage) : undefined;
			if (spent) usage = addUsage(usage, spent);
			const recorded: PlanningAnswer = {
				...answer,
				...(spent ? { usage: spent } : {}),
				model: `${model.provider}/${model.id}`,
				durationMs: Date.now() - started,
			};
			if (response.stopReason === "error" || response.stopReason === "aborted") {
				const message = response.errorMessage ?? "Planning was interrupted.";
				step(recorded, "error", { error: clip(message, 300) });
				throw new Error(message);
			}
			return { text: contentText(response.content), recorded };
		}

		const planning: Planning = {
			async review(prompt) {
				const { text, recorded } = await ask(prompt, { purpose: "repair-review" }, 8192);
				let value: unknown;
				try {
					value = parseAnswer(text);
				} catch (error) {
					step(recorded, "error", { error: clip(errorText(error), 300) });
					throw error;
				}
				step(recorded, "review");
				return value;
			},
			async decide(prompt, node) {
				const at = { purpose, path: node.id, depth: node.depth, goal: clip(node.goal, 160) };
				const { text, recorded } = await ask(prompt, at, 4096);
				// stashed before parsing: a malformed answer is reported through invalid(), like any rejected one
				unreported.set(node.id, recorded);
				return parseAnswer(text) as PlanNodeDecision;
			},
			progress(progress) {
				checked++;
				pending = progress.pending;
				const answer = unreported.get(progress.path);
				if (!answer || progress.seeded) return;
				unreported.delete(progress.path);
				step(answer, progress.outcome, progress.children === undefined ? {} : { children: progress.children });
			},
			invalid(rejection) {
				const answer = unreported.get(rejection.path);
				if (!answer) return;
				unreported.delete(rejection.path);
				step(answer, "invalid", { error: clip(rejection.error, 300) });
			},
		};

		const end = (status: "completed" | "failed" | "aborted", error?: string) =>
			host.emit({
				type: "planning_ended",
				planningId,
				status,
				...(error === undefined ? {} : { error }),
				checked,
				calls,
				usage,
				durationMs: Date.now() - startedAt,
				...(status === "completed" && store.planVersion !== versionBefore ? { planVersion: store.planVersion } : {}),
			});

		host.emit({
			type: "planning_started",
			planningId,
			kind,
			...meta,
			// the limits buildLivePlan applies (the knobs), per tree or rebuilt subtree
			limits: { ...treeLimits },
		});
		let result: T;
		try {
			result = await run(planning);
		} catch (error) {
			if (signal?.aborted) end("aborted");
			else {
				// a parsed answer that hit a limit (maxDepth, maxNodes) is the reason; answers buildLivePlan rejected
				// were recorded through invalid() already
				for (const answer of unreported.values()) step(answer, "invalid", { error: clip(errorText(error), 300) });
				end("failed", clip(errorText(error), 500));
			}
			throw error;
		}
		end("completed");
		return result;
	}

	const factory: ExtensionFactory = (pi: ExtensionAPI) => {
		pi.on("before_agent_start", (event, ctx) => {
			modelContext = ctx;
			halted = false;
			if (event.messageType === "user") directCalls = 0;
			if (event.messageType === "user" && userRequest === undefined) userRequest = event.prompt;
			event.systemPromptOptions.sections.module_protocol = MODULE_PROTOCOL;
			if (knobs.requirePlan)
				event.systemPromptOptions.sections.benchmark_workflow =
					"This benchmark requires a module plan. Call plan_modules with the user's full request before implementation, even for a simple fix. Read tools may inspect the repository before planning. Execute and verify all planned leaves through start_module and finish_module.";
		});

		pi.registerTool({
			name: "plan_modules",
			label: "Plan modules",
			description:
				"For complex work, supply goal and rationale. The runtime builds a complete BFS plan tree, checking every subgoal until unsplittable, and returns executable leaf module ids. Optional modules/tree are drafts to refine, not final plans. Call again to revise the plan.",
			promptSnippet: "plan_modules: declare or revise the ordered list of modules (subgoals)",
			parameters: planParams(knobs.maxDraftModules),
			executionMode: "sequential",
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const goal = userRequest ?? params.goal ?? params.tree?.goal;
				if (!goal?.trim()) throw new Error("Provide the user's goal to build a plan tree.");
				// store.plan is part of the planning (its rejection fails it); the planning ends before the
				// checkpoint and the gate, which can hold for minutes
				const plan = await withPlanning("plan", { toolCallId }, ctx, signal, async (planning) => {
					const refined = await buildLivePlan(
						goal,
						async ({ prompt, node }) => {
							onUpdate?.({ content: text("Building the goal tree…"), details: undefined });
							return planning.decide(prompt, node);
						},
						{
							modules: params.modules,
							tree: params.tree,
							signal,
							...treeLimits,
							retries: knobs.planNodeRetries,
							onProgress: planning.progress,
							onInvalid: planning.invalid,
						},
					);
					return store.plan(refined.modules, params.rationale, "agent", refined.tree);
				});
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

		/**
		 * Refuses a call: it never runs. The call is recorded here as a blocked action that ended at once (pi calls
		 * no tool_result hook for it), so the host, which records every call missing from the trace, skips it.
		 */
		function block(
			event: { toolCallId: string; toolName: string; input: unknown },
			kind: BlockKind,
			reason: string,
			terminate?: true,
		) {
			host.emit({
				type: "action_started",
				action: {
					actionId: event.toolCallId,
					attemptId: store.activeAttemptId,
					tool: event.toolName,
					args: captureArgs(event.input as Record<string, unknown>),
					startedAt: Date.now(),
					blocked: kind,
				},
			});
			host.emit({ type: "action_ended", actionId: event.toolCallId, isError: true, resultPreview: preview(reason) });
			return terminate ? { block: true, reason, terminate } : { block: true, reason };
		}

		pi.on("tool_call", (event) => {
			const recorded = !MODULE_TOOLS.has(event.toolName) && !event.parentToolCallId;
			if (halted)
				return recorded
					? block(event, "halted", HALTED_REASON, true)
					: { block: true, reason: HALTED_REASON, terminate: true };
			if (!recorded) return;
			const input = event.input as Record<string, unknown>;
			const hasPlan = store.planVersion > 0;
			if (knobs.requirePlan && !hasPlan && event.toolName !== "read")
				return block(event, "plan_first", PLAN_FIRST_REASON);
			if (!hasPlan && knobs.prePlanPolicy === "block" && directCalls >= knobs.prePlanCalls)
				return block(event, "plan_required", planRequired(knobs.prePlanCalls));
			// Shell commands can write files too. Once a plan exists, every work tool must belong to a module
			// (gate "all") instead of relying on the model to honor the prompt or shell heuristics; gate "edits"
			// blocks only edit and write (the pre-#17 gate), and shell writes get a reminder instead.
			if (hasPlan && !store.activeAttemptId) {
				if (knobs.gate === "all" || (knobs.gate === "edits" && EDIT_TOOLS.has(event.toolName)))
					return block(event, "no_module", GATE_REASON);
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
			if (writes) {
				const hasPlan = store.planVersion > 0;
				// the remind policy's reminder is the policy itself; remindUnassigned governs the other two
				const reminder =
					!hasPlan && knobs.prePlanPolicy === "remind"
						? UNPLANNED_REMINDER
						: !knobs.remindUnassigned
							? undefined
							: !store.activeAttemptId && hasPlan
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
		knobs,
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
			return withPlanning("repair", { nodeId: edit.nodeId }, ctx, signal, async (planning) => {
				const revised = await repairGoalPlan(
					tree,
					modules,
					edit,
					{ review: planning.review, decompose: ({ prompt, node }) => planning.decide(prompt, node) },
					signal,
					{
						...treeLimits,
						retries: knobs.planNodeRetries,
						onProgress: planning.progress,
						onInvalid: planning.invalid,
					},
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
				const plan = store.plan(revised.modules, goalRepairRationale(edit.nodeId), "user", revised.tree);
				store.invalidateModules(touched, goalRepairInvalidation(edit.nodeId));
				userRequest = revised.tree.goal;
				return { plan, affected: [...touched] };
			});
		},
	};
}
