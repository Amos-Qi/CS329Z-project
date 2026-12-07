/**
 * Test helpers: a pi AgentSession driven by pi's scripted faux provider (no network, no cost).
 * Imported by tests only, as "@vcm/extension/testing".
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxText,
	type RegisterFauxProviderOptions,
	registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { PlanNodeDecision } from "./plan-tree.ts";

/** The scripted planner's default answer: a leaf, with the criterion protocol 2.2 requires of every leaf. */
export const DEFAULT_LEAF: PlanNodeDecision = { splittable: false, validation: ["The scripted check passes"] };

export interface FauxSession {
	session: AgentSession;
	dir: string;
	cleanup: () => void;
}

export interface FauxSessionOptions {
	/** Workspace; a fresh temp dir by default (removed by cleanup()). */
	cwd?: string;
	agentDir?: string;
	/** Persist the session JSONL here instead of keeping it in memory. */
	sessionDir?: string;
	/** Faux provider options, e.g. { tokensPerSecond } to make streaming take realistic time. */
	faux?: RegisterFauxProviderOptions;
	/**
	 * Isolated responses for the extension's planning API calls, separate from agent execution. A string is sent
	 * verbatim (e.g. a malformed answer); a provider message is returned as it is (e.g.
	 * `fauxAssistantMessage("", { stopReason: "error", errorMessage })`, as a real provider reports a failure); a
	 * function is called with the prompt and signal (e.g. to hold planning until it is aborted) and may return any
	 * of these. Default: every node is a leaf with one done-when criterion (DEFAULT_LEAF).
	 */
	planDecisions?: PlanScript<PlanNodeDecision>[];
	/** Captures planning prompts for assertions about BFS traversal. */
	planPrompts?: string[];
	/** Full planner conversations, including repository investigation inherited from the execution session. */
	planMessages?: Message[][];
	/** Answers to goal-repair review calls, scripted like planDecisions. Default: no updates. */
	goalReviews?: PlanScript<unknown>[];
	/** Usage reported by every scripted plan decision and goal review (missing fields are 0). */
	planUsage?: Partial<Usage>;
	/** Wait this long before each scripted plan decision and goal review (an abort ends the wait). */
	planDelayMs?: number;
}

type PlanAnswer<T> = T | Error | string | AssistantMessage;
export type PlanScript<T> =
	| PlanAnswer<T>
	| ((prompt: string, signal: AbortSignal | undefined) => PlanAnswer<T> | Promise<PlanAnswer<T>>);

function isProviderMessage(value: unknown): value is AssistantMessage {
	if (typeof value !== "object" || value === null) return false;
	const message = value as Partial<AssistantMessage>;
	return message.role === "assistant" && Array.isArray(message.content) && typeof message.stopReason === "string";
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

export async function createFauxSession(
	extension: ExtensionFactory,
	responses: FauxResponseStep[],
	options: FauxSessionOptions = {},
): Promise<FauxSession> {
	const dir = options.cwd ?? mkdtempSync(join(tmpdir(), "vcm-test-"));
	const faux = registerFauxProvider(options.faux);
	faux.setResponses(responses);
	const model = faux.getModel();

	const modelRuntime = await ModelRuntime.create({
		authPath: join(options.agentDir ?? join(dir, ".pi"), "auth.json"),
		modelsPath: join(options.agentDir ?? join(dir, ".pi"), "models.json"),
		refreshOnCreate: false,
	});
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: model.api,
		apiKey: "faux-key",
		models: [
			{
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			},
		],
	});

	const agentDir = options.agentDir ?? join(dir, ".pi");
	const settingsManager = SettingsManager.inMemory();
	const planDecisions = options.planDecisions ? [...options.planDecisions] : undefined;
	const goalReviews = options.goalReviews ? [...options.goalReviews] : undefined;
	const planUsage = options.planUsage;
	const usage: Usage | undefined = planUsage && {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		...planUsage,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, ...planUsage.cost },
	};
	/** The next scripted answer as the provider's message: delayed, abortable, usage attached. */
	async function answer(
		script: PlanScript<unknown> | undefined,
		none: string,
		prompt: string,
		signal: AbortSignal | undefined,
	): Promise<AssistantMessage> {
		const value = typeof script === "function" ? await script(prompt, signal) : script;
		if (value === undefined) throw new Error(none);
		if (value instanceof Error) throw value;
		const message = isProviderMessage(value)
			? value
			: fauxAssistantMessage(fauxText(typeof value === "string" ? value : JSON.stringify(value)));
		return usage ? { ...message, usage: structuredClone(usage) } : message;
	}
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir,
		settingsManager,
		extensionFactories: [
			{ name: "vcm-modules", factory: extension },
			{
				name: "faux-plan-model",
				factory: (pi) => {
					pi.on("before_agent_start", (_event, ctx) => {
						const complete = ctx.modelRegistry.complete.bind(ctx.modelRegistry);
						ctx.modelRegistry.complete = async (model, context, requestOptions) => {
							const prompt = context.messages.at(-1)?.content;
							const signal = requestOptions?.signal;
							if (typeof prompt === "string" && prompt.startsWith("Revise this goal tree with minimal changes.")) {
								await delay(options.planDelayMs ?? 0, signal);
								signal?.throwIfAborted();
								const review = goalReviews ? goalReviews.shift() : { updates: [] };
								return answer(review, "No scripted goal review remains.", prompt, signal);
							}
							if (typeof prompt !== "string" || !prompt.includes("Assess only the current node."))
								return complete(model, context, requestOptions);
							await delay(options.planDelayMs ?? 0, signal);
							signal?.throwIfAborted();
							options.planPrompts?.push(prompt);
							options.planMessages?.push(structuredClone(context.messages));
							const decision = planDecisions ? planDecisions.shift() : DEFAULT_LEAF;
							return answer(decision, "No scripted plan decision remains.", prompt, signal);
						};
					});
				},
			},
		],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir,
		modelRuntime,
		model,
		settingsManager,
		resourceLoader,
		sessionManager: options.sessionDir ? SessionManager.create(dir, options.sessionDir) : SessionManager.inMemory(dir),
	});
	await session.bindExtensions({});

	return {
		session,
		dir,
		cleanup: () => {
			session.dispose();
			faux.unregister();
			if (!options.cwd) rmSync(dir, { recursive: true, force: true });
		},
	};
}
