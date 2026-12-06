import type { AttemptCloseCause, AuditReport, TraceEvent, TraceEventBody } from "@vcm/protocol";
import { describe, expect, it } from "vitest";
import { Run } from "../src/run.ts";

/**
 * The trace of a Stop that landed while an edit ran (as recorded live on the scripted demo): pi wrote
 * cart.py, then reported "Operation aborted", and closeOpenAttempts gave the closed attempt a diff.
 */
function events(
	cause: AttemptCloseCause,
	edits: { path: string; result: string }[] = [{ path: "cart.py", result: "Operation aborted" }],
): TraceEvent[] {
	const out: TraceEvent[] = [];
	const push = (body: TraceEventBody) => out.push({ ...body, seq: out.length, t: 1000 * out.length } as TraceEvent);
	push({ type: "run_started", run: { runId: "r", taskId: "t", model: "m", workspace: "/ws" }, prompt: "go" });
	push({
		type: "plan_version",
		plan: { version: 1, moduleOrder: ["M1"], author: "agent", createdAt: 0 },
		modules: [
			{
				moduleId: "M1",
				version: 1,
				author: "agent",
				createdAt: 0,
				title: "Module M1",
				purpose: "p",
				instructions: "i",
				skills: [],
				inputs: [],
				outputs: [],
				dependsOn: [],
				validation: [],
			},
		],
	});
	push({
		type: "attempt_started",
		attempt: { attemptId: "M1.1", moduleId: "M1", moduleVersion: 1, n: 1, status: "running", startedAt: 0 },
	});
	// the edits of one message: pi starts them all, then each ends (with the abort, or its own error)
	for (const [i, { path }] of edits.entries()) {
		push({
			type: "action_started",
			action: { actionId: `e${i + 1}`, attemptId: "M1.1", tool: "edit", args: { path }, startedAt: 0 },
		});
	}
	for (const [i, { path, result }] of edits.entries()) {
		push({
			type: "action_ended",
			actionId: `e${i + 1}`,
			isError: true,
			resultPreview: result,
			fileChanges: [{ path, kind: "edit" }],
		});
	}
	push({ type: "intervention", intervention: { interventionId: "i1", kind: "stop", at: 0 } });
	push({
		type: "attempt_ended",
		attemptId: "M1.1",
		status: "abandoned",
		cause,
		endCheckpoint: "c1",
		fileChanges: edits.map(({ path }) => ({ path, kind: "diff" as const, patch: "@@\n-a\n+b" })),
	});
	return out;
}

/** Run.audit on a recorded trace, without a session: the final diff is skipped (no run_end commit given). */
function audit(trace: TraceEvent[]): Promise<AuditReport> {
	const self = { trace: { events: trace }, rawToolCalls: new Set<string>(), baseline: "" };
	const proto = Run.prototype as unknown as { audit(this: unknown, final: string | undefined): Promise<AuditReport> };
	return proto.audit.call(self, undefined);
}

describe("audit after a Stop during an edit", () => {
	it("counts the interrupted edit as explaining its file", async () => {
		expect((await audit(events("stop"))).unattributedChanges).toEqual([]);
	});

	it("still lists the file when the attempt was not closed by the host", async () => {
		expect((await audit(events("unfinished"))).unattributedChanges).toEqual([{ attemptId: "M1.1", path: "cart.py" }]);
	});

	it("counts every edit of a parallel batch the Stop cut short, not only the last one", async () => {
		const batch = [
			{ path: "a.py", result: "Operation aborted" },
			{ path: "b.py", result: "Operation aborted" },
		];
		expect((await audit(events("stop", batch))).unattributedChanges).toEqual([]);
	});

	it("still lists the file when the edit failed on its own (it wrote nothing), also after a Stop or a model error", async () => {
		const failed = [{ path: "cart.py", result: "Could not find the exact text in cart.py." }];
		for (const cause of ["stop", "error"] as const) {
			expect((await audit(events(cause, failed))).unattributedChanges).toEqual([
				{ attemptId: "M1.1", path: "cart.py" },
			]);
		}
	});
});
