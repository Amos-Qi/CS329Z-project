/** Shared helpers for server tests that drive a Run with pi's scripted faux provider (no network, no cost). */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type FauxResponseFactory,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/compat";
import { createFauxSession, type FauxSession, type FauxSessionOptions } from "@vcm/extension/testing";
import type { TraceEvent } from "@vcm/protocol";
import type { Run } from "../src/run.ts";
import type { SessionFactory } from "../src/session.ts";

export function toolCall(name: string, args: object) {
	return fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]);
}

/** An assistant turn that makes one tool call. */
export function call(name: string, args: object) {
	return fauxAssistantMessage(toolCall(name, args), { stopReason: "toolUse" });
}

/**
 * A completed finish_module with one result and its evidence (protocol 2.2 rejects a completed finish without
 * evidence). A single-criterion module matches the result by position, so it needs no criterion text.
 */
export function done(id: string, summary: string, evidence = "checked by the fixture") {
	return call("finish_module", {
		id,
		status: "completed",
		summary,
		validation: [{ criterion: `${id} is done`, met: true, evidence }],
	});
}

/**
 * A model call that does not answer until it is aborted (Stop, a redo, a goal edit): the agent is "thinking".
 * `called` resolves when the call starts, so a test can act mid-module without a sleeping subprocess.
 */
export function untilAborted(): { step: FauxResponseFactory; called: Promise<void> } {
	let entered!: () => void;
	const called = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const step: FauxResponseFactory = (_context, options) =>
		new Promise((resolve) => {
			entered();
			const signal = options?.signal;
			// pi sees the aborted signal and records an aborted message instead of this text
			const answer = () => resolve(fauxAssistantMessage(fauxText("(interrupted)")));
			if (signal?.aborted) answer();
			else signal?.addEventListener("abort", answer, { once: true });
		});
	return { step, called };
}

/** A two-module plan: M1 writes a.txt, M2 (depends on M1) writes b.txt. */
export const PLAN = {
	rationale: "Two steps.",
	modules: [
		{ title: "Draft", purpose: "Write a draft", instructions: "Write a.txt with v1", validation: ["a.txt exists"] },
		{ title: "Finish", purpose: "Write b.txt", instructions: "Write b.txt", dependsOn: ["Draft"] },
	],
};

/** Faux options a test may set; the workspace and pi dirs always come from the Run. */
export type FauxPlanning = Omit<FauxSessionOptions, "cwd" | "agentDir" | "sessionDir">;

/** A SessionFactory that also keeps every FauxSession it created, so tests can read `session.messages`. */
export type FauxFactory = SessionFactory & { sessions: FauxSession[] };

export function fauxFactory(
	responses: FauxResponseStep[],
	cleanups: (() => void)[],
	planning: FauxPlanning = {},
): FauxFactory {
	const sessions: FauxSession[] = [];
	const factory: SessionFactory = async ({ workspace, agentDir, sessionDir, extension }) => {
		const faux = await createFauxSession(extension, responses, { cwd: workspace, agentDir, sessionDir, ...planning });
		cleanups.push(faux.cleanup);
		sessions.push(faux);
		return { session: faux.session, model: "faux/faux-1" };
	};
	return Object.assign(factory, { sessions });
}

/** Resolves once `predicate` matches an event already in `events` or a later one appended to the run's trace. */
export function waitFor(events: TraceEvent[], run: Run, predicate: (e: TraceEvent) => boolean): Promise<void> {
	return new Promise((resolve) => {
		if (events.some(predicate)) return resolve();
		const off = run.trace.subscribe((e) => {
			if (predicate(e)) {
				off();
				resolve();
			}
		});
	});
}

/**
 * A temp root holding the task `tasks/toy` (repo: README.md plus `repoFiles`, path → content) and room
 * for `runs/`. Returns the root; `cleanups` removes it.
 */
export function makeTask(cleanups: (() => void)[], repoFiles: Record<string, string> = {}): string {
	const root = mkdtempSync(join(tmpdir(), "vcm-run-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const taskDir = join(root, "tasks", "toy");
	mkdirSync(join(taskDir, "repo"), { recursive: true });
	writeFileSync(join(taskDir, "repo", "README.md"), "toy\n");
	for (const [path, content] of Object.entries(repoFiles)) {
		mkdirSync(dirname(join(taskDir, "repo", path)), { recursive: true });
		writeFileSync(join(taskDir, "repo", path), content);
	}
	writeFileSync(
		join(taskDir, "task.yaml"),
		"id: toy\ntitle: Toy\nsplit: dev\nsource:\n  path: repo\nprompt: Write the files.\ntest_command: 'true'\n",
	);
	return root;
}
