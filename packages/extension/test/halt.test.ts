import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
// imported by subpath on purpose: this also proves the package's "./*" export resolves in tsc, vitest and biome
import {
	type AgentMessage,
	fillHaltedResults,
	MODULE_TOOLS as HALT_MODULE_TOOLS,
	HALTED_LABEL,
	HALTED_REASON,
	labelHaltedMessage,
	PAUSED_TEXT,
} from "@vcm/extension/halt";
import { describe, expect, it } from "vitest";
import { MODULE_TOOLS } from "../src/index.ts";

const T = 1_000;

function batch(...calls: [name: string, id: string][]): AgentMessage {
	return fauxAssistantMessage(
		calls.map(([name, id]) => fauxToolCall(name, {}, { id })),
		{ stopReason: "toolUse", timestamp: T },
	);
}

function result(toolName: string, toolCallId: string, text: string, isError = false): AgentMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: T + 1 };
}

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: T + 2 });

const halted = (toolCallId: string, toolName: string): AgentMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text: HALTED_REASON }],
	isError: true,
	timestamp: T,
});

describe("fillHaltedResults", () => {
	it("fills one skipped write after a halted start_module", () => {
		const messages = [
			user("Go."),
			batch(["start_module", "s1"], ["write", "w1"]),
			result("start_module", "s1", PAUSED_TEXT),
			user("Continue."),
		];
		expect(fillHaltedResults(messages)).toEqual([
			messages[0],
			messages[1],
			messages[2],
			halted("w1", "write"),
			messages[3],
		]);
	});

	it("leaves batches without PAUSED_TEXT alone", () => {
		const messages = [
			user("Go."),
			batch(["start_module", "s1"], ["write", "w1"]),
			result("start_module", "s1", "Started M1.1 (attempt 1)."),
			user("Continue."),
		];
		expect(fillHaltedResults(messages)).toBeUndefined();
		// PAUSED_TEXT from a tool that is not a module tool is not a halt
		const lookalike = [batch(["bash", "b1"], ["write", "w1"]), result("bash", "b1", PAUSED_TEXT)];
		expect(fillHaltedResults(lookalike)).toBeUndefined();
		// a halted call alone in its batch skipped nothing
		expect(fillHaltedResults([batch(["finish_module", "f1"]), result("finish_module", "f1", PAUSED_TEXT)])).toBe(
			undefined,
		);
		expect(fillHaltedResults([])).toBeUndefined();
	});

	it("does not duplicate a result that exists", () => {
		const messages = [
			batch(["write", "w0"], ["finish_module", "f1"], ["start_module", "s2"]),
			result("write", "w0", "Wrote early.txt"),
			result("finish_module", "f1", PAUSED_TEXT),
			user("Continue."),
		];
		const filled = fillHaltedResults(messages);
		expect(filled).toEqual([messages[0], messages[1], messages[2], halted("s2", "start_module"), messages[3]]);
		// once filled (or answered by anyone else), the hook has nothing more to do
		expect(fillHaltedResults(filled as AgentMessage[])).toBeUndefined();
		const answeredLater = [...messages, result("start_module", "s2", "late answer")];
		expect(fillHaltedResults(answeredLater)).toBeUndefined();
	});

	it("handles two halted batches", () => {
		const messages = [
			batch(["start_module", "s1"], ["write", "w1"], ["bash", "b1"]),
			result("start_module", "s1", PAUSED_TEXT),
			user("Continue."),
			batch(["write", "w2"], ["finish_module", "f2"], ["start_module", "s3"]),
			result("write", "w2", "ok"),
			result("finish_module", "f2", PAUSED_TEXT),
			user("Go on."),
		];
		expect(fillHaltedResults(messages)).toEqual([
			messages[0],
			messages[1],
			halted("w1", "write"),
			halted("b1", "bash"),
			messages[2],
			messages[3],
			messages[4],
			messages[5],
			halted("s3", "start_module"),
			messages[6],
		]);
	});

	it("puts the inserted result after the batch's last result and before the next user or custom message", () => {
		const note: AgentMessage = {
			role: "custom",
			customType: "vcm-overseer",
			content: "[Overseer] Note: x",
			display: true,
			timestamp: T + 2,
		};
		const aborted = fauxAssistantMessage([], { stopReason: "aborted", errorMessage: HALTED_LABEL, timestamp: T + 3 });
		const messages = [
			batch(["read", "r1"], ["start_module", "s1"], ["write", "w1"]),
			result("read", "r1", "contents"),
			result("start_module", "s1", PAUSED_TEXT),
			note,
			aborted,
			user("Continue."),
		];
		const filled = fillHaltedResults(messages) as AgentMessage[];
		expect(filled.map((m) => (m.role === "toolResult" ? `${m.role}:${m.toolCallId}` : m.role))).toEqual([
			"assistant",
			"toolResult:r1",
			"toolResult:s1",
			"toolResult:w1",
			"custom",
			"assistant",
			"user",
		]);
		// pure: the input is untouched
		expect(messages).toHaveLength(6);
	});

	it("uses the extension's module tools (one module instance through the subpath and index.ts)", () => {
		expect(HALT_MODULE_TOOLS).toBe(MODULE_TOOLS);
		expect([...MODULE_TOOLS].sort()).toEqual(["finish_module", "plan_modules", "start_module"]);
	});
});

describe("labelHaltedMessage", () => {
	it("labels an empty aborted message (a provider that saw the abort itself)", () => {
		const message = fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "Request was aborted" });
		expect(labelHaltedMessage(message)).toEqual({ ...message, stopReason: "aborted", errorMessage: HALTED_LABEL });
		expect(message).toMatchObject({ errorMessage: "Request was aborted" });
	});

	it("labels the empty error message pi 1.4.0 stores after an abort as aborted", () => {
		const message = fauxAssistantMessage([], { stopReason: "error", errorMessage: "This operation was aborted" });
		expect(labelHaltedMessage(message)).toMatchObject({ stopReason: "aborted", errorMessage: HALTED_LABEL });
		const blank = fauxAssistantMessage(fauxText("  "), { stopReason: "aborted" });
		expect(labelHaltedMessage(blank)).toMatchObject({ errorMessage: HALTED_LABEL });
	});

	it("leaves every other message alone", () => {
		expect(labelHaltedMessage(fauxAssistantMessage(fauxText("Partial answer"), { stopReason: "aborted" }))).toBe(
			undefined,
		);
		expect(
			labelHaltedMessage(fauxAssistantMessage(fauxToolCall("write", {}, { id: "w" }), { stopReason: "error" })),
		).toBeUndefined();
		expect(labelHaltedMessage(fauxAssistantMessage([], { stopReason: "stop" }))).toBeUndefined();
		expect(labelHaltedMessage(user("Go."))).toBeUndefined();
		expect(labelHaltedMessage(result("write", "w", ""))).toBeUndefined();
	});
});
