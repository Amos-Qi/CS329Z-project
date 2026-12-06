/**
 * What a boundary that stops the run leaves behind in the conversation, and how the extension tidies it.
 *
 * A module tool that the host stops (or revises) at a boundary returns PAUSED_TEXT, ends the batch and
 * aborts the run. Two side effects remain in hosts that do not rewind the conversation afterwards (the
 * TUI, a bare SDK host, the server after a goal edit):
 * - the other tool calls of that batch never run, so they have no result, and pi-ai would answer them
 *   with "No result provided" at the next request: fillHaltedResults gives them HALTED_REASON instead;
 * - pi may stream once more with the aborted signal and store an empty assistant message (in pi 1.4.0
 *   stopReason "error", "This operation was aborted", with any provider, the faux one included):
 *   labelHaltedMessage marks it as the overseer's stop.
 *
 * Pure helpers over pi messages; imported as "@vcm/extension/halt". See docs/design.md §7.
 */

import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { contentText } from "./capture.ts";

/** A message of pi's agent transcript (user, assistant, toolResult, custom, …). */
export type AgentMessage = ContextEvent["messages"][number];

/** The extension's own tools; they are not recorded as actions. */
export const MODULE_TOOLS = new Set(["plan_modules", "start_module", "finish_module"]);

/** A module tool's result when the host stopped (or revised) the run at its boundary. Matched exactly. */
export const PAUSED_TEXT =
	"[modules] The overseer stopped the run at this boundary. Do not call any more tools; wait for further instructions.";
/** The result of every other tool call of a batch that a boundary stopped. */
export const HALTED_REASON =
	"[modules] Not run: the overseer stopped the run at a module boundary earlier in this step. Wait for further instructions.";
/** errorMessage of the empty assistant message pi stores after a boundary stopped the run. */
export const HALTED_LABEL = "[modules] Stopped by the overseer at a module boundary.";

type ToolCall = Extract<Extract<AgentMessage, { role: "assistant" }>["content"][number], { type: "toolCall" }>;

/**
 * Tool calls that a boundary stop skipped (same assistant message as a module tool whose result is
 * PAUSED_TEXT, with no result of their own) get HALTED_REASON instead of pi-ai's "No result
 * provided". Each inserted result goes after the last result of its batch. Pure. Returns undefined
 * when nothing changes, so pi keeps the original array.
 */
export function fillHaltedResults(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
	const answered = new Set<string>();
	for (const message of messages) if (message.role === "toolResult") answered.add(message.toolCallId);

	const out: AgentMessage[] = [];
	let inserted = false;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i] as AgentMessage;
		out.push(message);
		if (message.role !== "assistant") continue;
		const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
		if (calls.length < 2) continue;

		let halted = false;
		for (let result = messages[i + 1]; result?.role === "toolResult"; result = messages[i + 1]) {
			if (MODULE_TOOLS.has(result.toolName) && contentText(result.content) === PAUSED_TEXT) halted = true;
			out.push(result);
			i++;
		}
		if (!halted) continue;
		for (const call of calls) {
			if (answered.has(call.id)) continue;
			answered.add(call.id);
			out.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: HALTED_REASON }],
				isError: true,
				timestamp: message.timestamp,
			});
			inserted = true;
		}
	}
	return inserted ? out : undefined;
}

function hasTextOrToolCall(content: readonly { type: string; text?: string }[]): boolean {
	return content.some((block) => block.type === "toolCall" || (block.type === "text" && !!block.text?.trim()));
}

/**
 * The empty assistant message pi stores when it streams once more after a boundary stopped the run
 * (pi 1.4.0 checks the signal before it calls the provider and stores stopReason "error" with "This
 * operation was aborted"; a provider that sees the abort itself stores "aborted"), relabelled as the
 * overseer's stop; undefined for any other message. Call it only while the run is halted: then the
 * abort is ours, so "error" becomes "aborted".
 */
export function labelHaltedMessage(message: AgentMessage): AgentMessage | undefined {
	if (message.role !== "assistant") return undefined;
	if (message.stopReason !== "aborted" && message.stopReason !== "error") return undefined;
	if (hasTextOrToolCall(message.content)) return undefined;
	return { ...message, stopReason: "aborted", errorMessage: HALTED_LABEL };
}
