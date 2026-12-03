/**
 * Test helpers: a pi AgentSession driven by pi's scripted faux provider (no network, no cost).
 * Imported by tests only, as "@vcm/extension/testing".
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	/** Isolated responses for the extension's planning API calls, separate from agent execution. */
	planDecisions?: (PlanNodeDecision | Error)[];
	/** Captures planning prompts for assertions about BFS traversal. */
	planPrompts?: string[];
	goalReviews?: (unknown | Error)[];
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
							if (typeof prompt === "string" && prompt.startsWith("Revise this goal tree with minimal changes.")) {
								requestOptions?.signal?.throwIfAborted();
								let review = goalReviews ? goalReviews.shift() : { updates: [] };
								if (typeof review === "function") review = await review(prompt, requestOptions?.signal);
								if (review === undefined) throw new Error("No scripted goal review remains.");
								if (review instanceof Error) throw review;
								return fauxAssistantMessage(fauxText(JSON.stringify(review)));
							}
							if (typeof prompt !== "string" || !prompt.includes("Assess only the current node."))
								return complete(model, context, requestOptions);
							requestOptions?.signal?.throwIfAborted();
							options.planPrompts?.push(prompt);
							const decision = planDecisions ? planDecisions.shift() : { splittable: false };
							if (!decision) throw new Error("No scripted plan decision remains.");
							if (decision instanceof Error) throw decision;
							return fauxAssistantMessage(fauxText(JSON.stringify(decision)));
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
