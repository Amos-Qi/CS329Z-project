/** One-line descriptions of trace events, used by the log view and by analysis exports. */

import type { TraceEvent } from "./events.ts";
import { legacyCloseCause, legacyInvalidationCause, legacyPlanCause } from "./legacy.ts";
import type { Author } from "./model.ts";
import type { RunState } from "./reduce.ts";
import type { ModelUsage } from "./version.ts";

export interface LogRow {
	seq: number;
	t: number;
	type: TraceEvent["type"];
	/** Module the event belongs to, if any. */
	moduleId?: string;
	attemptId?: string | null;
	summary: string;
}

const MAX = 160;

function clip(text: string, max = MAX): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

const byWords = (author: Author): string => (author === "repair" ? "goal repair" : author);

const cost = (usage: ModelUsage | undefined): string => (usage ? `$${usage.cost.toFixed(2)}` : "");

function argSummary(tool: string, args: Record<string, unknown>): string {
	if (tool === "bash" && typeof args.command === "string") return clip(args.command, 120);
	if (typeof args.path === "string") return args.path;
	return clip(JSON.stringify(args), 120);
}

export function describeEvent(event: TraceEvent, state: RunState): LogRow {
	const base = { seq: event.seq, t: event.t, type: event.type };
	const moduleOfAttempt = (attemptId: string | null | undefined) =>
		attemptId ? state.attempts[attemptId]?.moduleId : undefined;

	switch (event.type) {
		case "run_started":
			return {
				...base,
				summary: `Run started on ${event.run.taskId} with ${event.run.model}${event.run.protocol ? ` (protocol ${event.run.protocol.version})` : ""}`,
			};
		case "plan_version": {
			// older traces: the cause the reducer classifies from the rationale
			const cause = event.plan.cause ?? legacyPlanCause(event.plan, event.modules);
			return {
				...base,
				summary: `Plan v${event.plan.version} (${byWords(event.plan.author)}${cause?.kind === "goal_edit" ? ` after goal ${cause.nodeId || "?"} changed` : ""}): ${event.plan.moduleOrder
					.map((id) => {
						const title = event.modules.find((m) => m.moduleId === id)?.title ?? state.modules[id]?.latest.title;
						return title ? `${id} ${title}` : id;
					})
					.join(" → ")}`,
			};
		}
		case "module_version":
			return {
				...base,
				moduleId: event.module.moduleId,
				summary: `${event.module.moduleId} instructions v${event.module.version} by ${byWords(event.module.author)}: ${clip(event.module.instructions)}`,
			};
		case "attempt_started":
			return {
				...base,
				moduleId: event.attempt.moduleId,
				attemptId: event.attempt.attemptId,
				summary: `start_module ${event.attempt.moduleId} (attempt ${event.attempt.n}, v${event.attempt.moduleVersion})`,
			};
		case "attempt_ended": {
			// a close without finish_module (older traces: the goal repair's, recognized by its summary)
			const cause = event.cause ?? legacyCloseCause(event.status, event.summary);
			return {
				...base,
				moduleId: moduleOfAttempt(event.attemptId),
				attemptId: event.attemptId,
				summary: `${cause ? `closed (${cause})` : "finish_module"} ${moduleOfAttempt(event.attemptId) ?? ""} → ${event.status}${event.summary ? `: ${clip(event.summary)}` : ""}${event.protocolWarnings?.length ? ` [${event.protocolWarnings.length} protocol warning(s)]` : ""}`,
			};
		}
		case "attempts_invalidated":
			return {
				...base,
				summary: `Invalidated ${event.attemptIds.length} attempt(s): ${event.reason} (${event.cause ?? legacyInvalidationCause(event.reason)})`,
			};
		case "action_started": {
			const a = event.action;
			return {
				...base,
				moduleId: moduleOfAttempt(a.attemptId),
				attemptId: a.attemptId,
				summary: `${a.tool} ${argSummary(a.tool, a.args)}${a.blocked ? ` (blocked: ${a.blocked})` : ""}`,
			};
		}
		case "action_ended": {
			const a = state.actions[event.actionId];
			const status = event.isError ? "error" : "ok";
			const test = event.test ? ` · tests ${event.test.passed ?? 0} passed, ${event.test.failed ?? 0} failed` : "";
			return {
				...base,
				moduleId: moduleOfAttempt(a?.attemptId),
				attemptId: a?.attemptId,
				summary: `${a ? `${a.tool} ${argSummary(a.tool, a.args)}` : "tool"} → ${status}${test}${event.resultPreview ? ` — ${clip(event.resultPreview, 100)}` : ""}`,
			};
		}
		case "assistant_text":
			return {
				...base,
				moduleId: moduleOfAttempt(event.attemptId),
				attemptId: event.attemptId,
				summary: clip(event.text),
			};
		case "checkpoint":
			return {
				...base,
				attemptId: event.checkpoint.attemptId,
				moduleId: moduleOfAttempt(event.checkpoint.attemptId),
				summary: `Checkpoint ${event.checkpoint.commit.slice(0, 8)} (${event.checkpoint.boundary ?? event.checkpoint.kind ?? "boundary"})`,
			};
		case "boundary_paused":
			return {
				...base,
				moduleId: event.moduleId,
				summary: `Paused at ${event.boundary}${event.moduleId ? ` ${event.moduleId}` : ""}${event.cause ? ` (${event.cause})` : ""}`,
			};
		case "boundary_resumed":
			return { ...base, summary: `Resumed (${event.decision})` };
		case "intervention": {
			const i = event.intervention;
			const target = i.moduleId ?? i.goal?.nodeId;
			return {
				...base,
				moduleId: i.moduleId,
				summary: `User ${i.kind}${target ? ` ${target}` : ""}${i.note ? `: ${clip(i.note)}` : ""}`,
			};
		}
		case "intervention_delivered":
			return {
				...base,
				summary: `Delivered ${event.interventionId} to the agent${event.via ? ` via ${event.via}` : ""}`,
			};
		case "intervention_dropped":
			return { ...base, summary: `Not delivered: ${event.interventionId} (${event.reason})` };
		case "goal_repair_ended":
			return {
				...base,
				summary: `Goal repair ${event.outcome}${event.planVersion ? ` (plan v${event.planVersion})` : ""}${event.error ? `: ${clip(event.error)}` : ""}`,
			};
		case "planning_started":
			return {
				...base,
				summary: `Planning ${event.planningId} started (${event.kind}${event.nodeId ? ` ${event.nodeId}` : ""})`,
			};
		case "planning_step": {
			const where = event.path ?? event.purpose;
			const goal = event.goal ? ` "${clip(event.goal, 60)}"` : "";
			const what =
				event.outcome === "split"
					? `split into ${event.children ?? "?"}`
					: event.outcome === "leaf"
						? "is a leaf"
						: event.outcome === "review"
							? "reviewed"
							: `${event.outcome}${event.error ? `: ${clip(event.error, 100)}` : ""}`;
			return { ...base, summary: `Planning ${event.planningId}: ${where}${goal} ${what}` };
		}
		case "planning_ended": {
			const facts = [`${event.checked} node(s)`, `${event.calls} call(s)`, cost(event.usage)]
				.filter(Boolean)
				.join(", ");
			return {
				...base,
				summary: `Planning ${event.planningId} ${event.status}${event.error ? `: ${clip(event.error)}` : ""} (${facts})`,
			};
		}
		case "module_tool_error":
			return {
				...base,
				moduleId: event.moduleId,
				attemptId: event.attemptId,
				summary: `${event.tool} rejected${event.moduleId ? ` for ${event.moduleId}` : ""}${event.code ? ` (${event.code})` : ""}: ${clip(event.message)}`,
			};
		case "audit":
			return {
				...base,
				summary: `Audit: ${event.report.unassignedActions} unassigned action(s), ${event.report.unattributedChanges.length} unattributed change(s), ${event.report.missingActions.length} missing${event.report.blockedActions ? `, ${event.report.blockedActions} blocked` : ""}`,
			};
		case "run_ended":
			return {
				...base,
				summary: `Run ${event.status}${event.error ? `: ${event.error}` : ""}${event.reason ? ` [${event.reason}]` : ""}${event.detail ? ` · ${event.detail}` : ""}`,
			};
	}
}
