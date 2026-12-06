/**
 * Host-mode pins for a batch that a boundary stopped (K-halt-side-effects, steering-stop §3.5): the server
 * aborts the session itself, so the other calls of the batch never run and the trace never records them; when the
 * conversation goes on on the same branch (a goal change at the hold), the model reads HALTED_REASON for them
 * instead of pi-ai's "No result provided". Faux model only (no network).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { HALTED_LABEL, HALTED_REASON, PAUSED_TEXT } from "@vcm/extension/halt";
import { reduceTrace } from "@vcm/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Run } from "../src/run.ts";
import { loadTask } from "../src/tasks.ts";
import { call, fauxFactory, makeTask, PLAN, toolCall, waitFor } from "./helpers.ts";

type Block = { type?: string; text?: string };
type Message = { role?: string; toolCallId?: string; toolName?: string; content?: string | Block[] };

const textOf = (message: Message | undefined): string => {
	const content = message?.content;
	if (typeof content === "string") return content;
	return (content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
};

describe("a batch stopped at a boundary, in host mode", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("Stop: the skipped call is never run nor traced, and the run ends aborted without an error", async () => {
		const root = makeTask(cleanups);
		const factory = fauxFactory(
			[
				fauxAssistantMessage([toolCall("plan_modules", PLAN), toolCall("write", { path: "late.txt", content: "x" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxText("never")),
			],
			cleanups,
		);
		const run = await Run.create({
			runId: "halt-stop",
			runDir: join(root, "runs", "halt-stop"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
			pauseAfterPlan: true,
		});
		run.onControl((state) => {
			if (state.pending) setTimeout(() => void run.stop(), 0);
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "run_ended");
		await run.settled();

		expect(existsSync(join(run.workspace, "late.txt"))).toBe(false);
		const events = run.trace.events;
		expect(events.some((e) => e.type === "action_started" && JSON.stringify(e.action.args).includes("late.txt"))).toBe(
			false,
		);
		const ended = events.filter((e) => e.type === "run_ended");
		expect(ended).toHaveLength(1);
		expect(ended[0]).toMatchObject({ status: "aborted", reason: "stopped" });
		expect(ended[0]).not.toHaveProperty("error");
		// the context hook changes what the model reads, never the trace: no action was recorded
		expect(reduceTrace(events).actionOrder).toEqual([]);
		// pi's empty message after the abort, if it streamed one, reads as the overseer's stop, never as an error
		for (const m of factory.sessions[0]!.session.messages) {
			if (m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error"))
				expect(m).toMatchObject({ stopReason: "aborted", errorMessage: HALTED_LABEL });
		}
	});

	it("a goal change at the hold: the next request reads HALTED_REASON for the skipped call", async () => {
		const root = makeTask(cleanups);
		const write = toolCall("write", { path: "late.txt", content: "x" });
		let afterRepair: Message[] = [];
		const factory = fauxFactory(
			[
				fauxAssistantMessage([toolCall("plan_modules", PLAN), write], { stopReason: "toolUse" }),
				(context) => {
					afterRepair = context.messages as Message[];
					return call("start_module", { id: "M1" }); // holds: the repair armed a pause
				},
				fauxAssistantMessage(fauxText("never")),
			],
			cleanups,
		);
		const run = await Run.create({
			runId: "halt-goal",
			runDir: join(root, "runs", "halt-goal"),
			task: loadTask(join(root, "tasks", "toy")),
			createSession: factory,
			pauseAfterPlan: true,
		});
		run.start();
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "after_plan");
		await run.editGoal({
			planVersion: 1,
			nodeId: "M1",
			goal: "Write a short draft",
			description: "Write a.txt, short",
			input: [],
			output: ["a.txt"],
		});
		await waitFor(run.trace.events, run, (e) => e.type === "boundary_paused" && e.boundary === "before_start");

		expect(existsSync(join(run.workspace, "late.txt"))).toBe(false);
		const planned = afterRepair.find((m) => m.role === "toolResult" && m.toolName === "plan_modules");
		expect(textOf(planned)).toBe(PAUSED_TEXT);
		const skipped = afterRepair.filter((m) => m.role === "toolResult" && m.toolCallId === write.id);
		expect(skipped).toHaveLength(1);
		expect(textOf(skipped[0])).toBe(HALTED_REASON);
		expect(skipped[0]).toMatchObject({ toolName: "write", isError: true });
		// it sits with its batch, before the prompt that follows the repair
		const at = afterRepair.indexOf(skipped[0]!);
		expect(afterRepair[at - 1]).toBe(planned);
		expect(textOf(afterRepair[at + 1])).toContain("The goal and related workflow have been revised");
		// the trace still has no action for it
		expect(reduceTrace(run.trace.events).actionOrder).toEqual([]);
		await run.stop();
	});
});
