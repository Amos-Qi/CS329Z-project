import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	CLIENT_MESSAGE_TYPES,
	type ClientMessage,
	checkClientMessage,
	checkStartRunRequest,
	clientMessageType,
	isRunId,
} from "../src/index.ts";

const runsDir = fileURLToPath(new URL("../../../runs", import.meta.url));

describe("isRunId", () => {
	it.skipIf(!existsSync(runsDir))("accepts every recorded run in runs/ (a folder with a trace.jsonl)", () => {
		const names = readdirSync(runsDir, { withFileTypes: true })
			.filter((d) => d.isDirectory() && existsSync(join(runsDir, d.name, "trace.jsonl")))
			.map((d) => d.name);
		expect(names.filter((name) => !isRunId(name))).toEqual([]);
	});

	it("accepts generated and benchmark ids", () => {
		for (const id of ["harbor-task", "20261106-210005-toy-shop-discounts-misleading-doc", "a", "harbor.job1.trial_1-2"])
			expect(isRunId(id)).toBe(true);
		expect(isRunId("a".repeat(200))).toBe(true);
	});

	it("refuses paths, dots, empty, too long and non-strings", () => {
		for (const id of [".", "..", "../x", "a/b", "a\\b", "", " a", "-a", ".hidden", "a b", "a%2Fb", "a".repeat(201)])
			expect(isRunId(id)).toBe(false);
		for (const id of [undefined, null, 42, ["a"], { id: "a" }]) expect(isRunId(id)).toBe(false);
	});
});

describe("checkStartRunRequest", () => {
	it("takes a request, dropping unknown keys and an empty variant", () => {
		expect(checkStartRunRequest({ taskId: "toy" })).toEqual({ request: { taskId: "toy" } });
		expect(
			checkStartRunRequest({ taskId: "toy", variant: "", agent: "scripted", pauseAfterPlan: true, extra: 1 }),
		).toEqual({ request: { taskId: "toy", agent: "scripted", pauseAfterPlan: true } });
		expect(checkStartRunRequest({ taskId: "toy", variant: null, agent: null, pauseAfterPlan: null })).toEqual({
			request: { taskId: "toy" },
		});
		expect(checkStartRunRequest({ taskId: "toy", variant: "misleading-doc", agent: "model" })).toEqual({
			request: { taskId: "toy", variant: "misleading-doc", agent: "model" },
		});
	});

	it.each([
		["not an object", "toy"],
		["null", null],
		["an array", [{ taskId: "toy" }]],
		["a missing taskId", {}],
		["an empty taskId", { taskId: "" }],
		["a taskId that is not a string", { taskId: 3 }],
		["a taskId over 200 characters", { taskId: "t".repeat(201) }],
		["a variant that is not a string", { taskId: "toy", variant: 2 }],
		["an unknown agent", { taskId: "toy", agent: "Scripted" }],
		["pauseAfterPlan that is not a boolean", { taskId: "toy", pauseAfterPlan: "yes" }],
	])("refuses %s", (_what, value) => {
		expect(checkStartRunRequest(value)).toEqual({ error: expect.any(String) });
	});

	it("names the agent choices", () => {
		expect(checkStartRunRequest({ taskId: "toy", agent: "gpt" })).toEqual({ error: "agent is model or scripted" });
	});
});

/** One valid example per ClientMessage type (a new type without an example fails the coverage test). */
const EXAMPLES: { [K in ClientMessage["type"]]: Extract<ClientMessage, { type: K }> } = {
	subscribe: { type: "subscribe", runId: "r1" },
	set_pause_at_boundary: { type: "set_pause_at_boundary", runId: "r1", value: true },
	resume: {
		type: "resume",
		runId: "r1",
		boundaryId: "b1",
		edits: [{ moduleId: "M1", changes: { instructions: "i", purpose: "p", validation: ["v"] }, note: "n" }],
		note: "go",
	},
	edit: { type: "edit", runId: "r1", edits: [{ moduleId: "M2", changes: { instructions: "x" } }], note: "why" },
	edit_goal: {
		type: "edit_goal",
		runId: "r1",
		edit: { planVersion: 2, nodeId: "G1", goal: "g", description: "d", input: ["a"], output: ["b", "c"] },
	},
	revise: {
		type: "revise",
		runId: "r1",
		attemptId: "M1#1",
		edits: [{ moduleId: "M1", changes: { instructions: "again" }, note: "n" }],
		note: "n",
	},
	note: { type: "note", runId: "r1", text: "careful", moduleId: "M1" },
	stop: { type: "stop", runId: "r1" },
};

describe("checkClientMessage", () => {
	it("has one example per message type", () => {
		expect(Object.keys(EXAMPLES).sort()).toEqual([...CLIENT_MESSAGE_TYPES].sort());
	});

	it.each(Object.values(EXAMPLES))("round-trips $type", (message) => {
		expect(checkClientMessage(JSON.parse(JSON.stringify(message)))).toEqual({ message });
	});

	it("takes the optional fields as absent, and drops unknown keys", () => {
		expect(checkClientMessage({ type: "resume", runId: "r1", boundaryId: "b1", note: null, extra: 1 })).toEqual({
			message: { type: "resume", runId: "r1", boundaryId: "b1" },
		});
		expect(checkClientMessage({ type: "note", runId: "r1", text: "hi" })).toEqual({
			message: { type: "note", runId: "r1", text: "hi" },
		});
		expect(checkClientMessage({ type: "stop", runId: "r1", value: "x" })).toEqual({
			message: { type: "stop", runId: "r1" },
		});
	});

	it("strips unknown keys inside a module edit's changes", () => {
		const checked = checkClientMessage({
			type: "edit",
			runId: "r1",
			edits: [{ moduleId: "M1", changes: { instructions: "x", title: "t", dependsOn: ["M0"] }, extra: 1 }],
		});
		expect(checked).toEqual({
			message: { type: "edit", runId: "r1", edits: [{ moduleId: "M1", changes: { instructions: "x" } }] },
		});
	});

	/** Each required field of each type, removed or of the wrong type. */
	const broken: [string, unknown][] = [
		["not an object", "x"],
		["null", null],
		["an array", []],
		["no type", { runId: "r1" }],
		["an unknown type", { type: "bogus", runId: "r1" }],
		["an inherited key as type", { type: "toString", runId: "r1" }],
		["no runId", { type: "subscribe" }],
		["a path as runId", { type: "subscribe", runId: "../x" }],
		["a runId that is not a string", { type: "stop", runId: 1 }],
		["set_pause_at_boundary without value", { type: "set_pause_at_boundary", runId: "r1" }],
		["resume without boundaryId", { type: "resume", runId: "r1" }],
		["resume with edits that are not a list", { type: "resume", runId: "r1", boundaryId: "b", edits: {} }],
		["resume with a note that is not a string", { type: "resume", runId: "r1", boundaryId: "b", note: 1 }],
		["edit without edits", { type: "edit", runId: "r1" }],
		["edit with an edit that is not an object", { type: "edit", runId: "r1", edits: ["x"] }],
		["edit without moduleId", { type: "edit", runId: "r1", edits: [{ changes: {} }] }],
		["edit without changes", { type: "edit", runId: "r1", edits: [{ moduleId: "M1" }] }],
		["edit with changes that are a list", { type: "edit", runId: "r1", edits: [{ moduleId: "M1", changes: [] }] }],
		[
			"edit with instructions that are not a string",
			{ type: "edit", runId: "r1", edits: [{ moduleId: "M1", changes: { instructions: 1 } }] },
		],
		[
			"edit with validation that is not a list of strings",
			{ type: "edit", runId: "r1", edits: [{ moduleId: "M1", changes: { validation: [1] } }] },
		],
		["edit_goal without edit", { type: "edit_goal", runId: "r1" }],
		...(["planVersion", "nodeId", "goal", "description", "input", "output"] as const).map(
			(field): [string, unknown] => {
				const edit: Record<string, unknown> = { ...EXAMPLES.edit_goal.edit };
				delete edit[field];
				return [`edit_goal without edit.${field}`, { type: "edit_goal", runId: "r1", edit }];
			},
		),
		[
			"edit_goal with input that is not a list of strings",
			{ type: "edit_goal", runId: "r1", edit: { ...EXAMPLES.edit_goal.edit, input: "a" } },
		],
		["revise without attemptId", { type: "revise", runId: "r1", edits: [] }],
		["revise without edits", { type: "revise", runId: "r1", attemptId: "M1#1" }],
		["note without text", { type: "note", runId: "r1" }],
		["note with a moduleId that is not a string", { type: "note", runId: "r1", text: "x", moduleId: 1 }],
	];
	it.each(broken)("refuses %s", (_what, value) => {
		expect(checkClientMessage(value)).toEqual({ error: expect.any(String) });
	});

	it("says which type a message has, when it names one", () => {
		expect(clientMessageType({ type: "note" })).toBe("note");
		expect(clientMessageType({ type: "toString" })).toBeUndefined();
		expect(clientMessageType("note")).toBeUndefined();
	});
});
