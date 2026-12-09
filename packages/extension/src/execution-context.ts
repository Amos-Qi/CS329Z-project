import type { convertToLlm } from "@earendil-works/pi-coding-agent";
import { MODULE_TOOLS } from "./halt.ts";

type Messages = Parameters<typeof convertToLlm>[0];

/** Keep repository investigation, but remove VCM routing instructions and module-tool exchanges. */
export function executionContext(messages: Messages): Messages {
	const result: Messages = [];
	for (const message of messages) {
		if (message.role === "system") {
			const sections = { ...message.sections };
			delete sections.module_protocol;
			delete sections.benchmark_workflow;
			if (typeof sections.tools === "string")
				sections.tools = sections.tools
					.split("\n")
					.filter((line) => ![...MODULE_TOOLS].some((name) => line.startsWith(`- ${name}:`)))
					.join("\n");
			result.push({
				...message,
				sections,
				toolsAdded: message.toolsAdded?.filter((tool) => !MODULE_TOOLS.has(tool.name)),
				toolsRemoved: message.toolsRemoved?.filter((tool) => !MODULE_TOOLS.has(tool.name)),
			});
		} else if (message.role === "toolResult" && MODULE_TOOLS.has(message.toolName)) {
		} else if (
			message.role === "assistant" &&
			message.content.some((part) => part.type === "toolCall" && MODULE_TOOLS.has(part.name))
		) {
			const content = message.content.filter(
				(part) => part.type === "text" || (part.type === "toolCall" && !MODULE_TOOLS.has(part.name)),
			);
			if (content.length) result.push({ ...message, content });
		} else result.push(message);
	}
	return result;
}
