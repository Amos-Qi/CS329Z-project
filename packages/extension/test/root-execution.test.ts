import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { TraceEventBody } from "@vcm/protocol";
import { expect, it } from "vitest";
import { createModulesExtension } from "../src/index.ts";
import { createFauxSession } from "../src/testing.ts";

const call = (name: string, args: object) =>
	fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]), { stopReason: "toolUse" });

it("keeps an unsplit root, preserves investigation, and switches to normal coding without module tools", async () => {
	const events: TraceEventBody[] = [];
	const extension = createModulesExtension(
		{
			emit: (event) => {
				events.push(event);
			},
			boundary: async () => ({ action: "continue" }),
		},
		{ knobs: { requirePlan: true } },
	);
	const planning: Message[][] = [];
	const execution: string[] = [];
	const faux = await createFauxSession(
		(pi) => {
			extension.factory(pi);
			pi.on("context_with_system", (event) => {
				if (extension.store.currentPlan) execution.push(JSON.stringify(event.messages));
			});
		},
		[
			call("bash", { command: "ls" }),
			call("read", { path: "existing.txt" }),
			call("read", { path: "existing.txt" }),
			call("read", { path: "existing.txt" }),
			call("plan_modules", { goal: "Fix the file", rationale: "One focused change" }),
			call("write", { path: "fixed.txt", content: "implemented\n" }),
			fauxAssistantMessage(fauxText("Done")),
		],
		{ planMessages: planning },
	);
	try {
		writeFileSync(join(faux.dir, "existing.txt"), "repository context marker");
		await faux.session.prompt("Fix the file");
		expect(extension.store.currentPlan).toMatchObject({ moduleOrder: [], tree: { id: "root", children: [] } });
		expect(extension.store.currentPlan?.tree?.moduleId).toBeUndefined();
		expect(JSON.stringify(planning[0])).toContain("repository context marker");
		expect(readFileSync(join(faux.dir, "fixed.txt"), "utf8")).toBe("implemented\n");
		expect(faux.session.getActiveToolNames()).not.toContain("plan_modules");
		expect(execution.length).toBeGreaterThan(0);
		for (const context of execution) {
			expect(context).toContain("repository context marker");
			expect(context).not.toContain('"module_protocol"');
			expect(context).not.toContain('"benchmark_workflow"');
			expect(context).not.toContain('"toolName":"plan_modules"');
			expect(context).not.toContain('"name":"start_module"');
		}
		expect(events.some((e) => e.type === "attempt_started")).toBe(false);
		expect(events.filter((e) => e.type === "action_started" && e.action.blocked)).toEqual([]);
	} finally {
		faux.cleanup();
	}
});
