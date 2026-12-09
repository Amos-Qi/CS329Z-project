/**
 * Pins the pi 1.4.0 behaviour that the stop and steering design relies on (host.ts boundary contract,
 * halt.ts, the server's note queue). If a pi upgrade changes any of it, these tests say so.
 *
 * pi polls its steering queue after every tool batch, also after an abort: a queued message enters the
 * transcript unanswered and pi streams once more with the aborted signal. session.abort() leaves the
 * rest of the queue for the next prompt. session.clearQueue() empties it, steered custom messages
 * included.
 */

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { contentText } from "../src/capture.ts";
import { HALTED_LABEL } from "../src/halt.ts";
import { createModulesExtension } from "../src/index.ts";
import { createFauxSession, type FauxSession } from "../src/testing.ts";

const NOTE = "[Overseer] Note: x";
const LATER = "[Overseer] Note: y";

type Session = FauxSession["session"];

function call(name: string, args: object) {
	return fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]), {
		stopReason: "toolUse",
	});
}

const PLAN = {
	rationale: "Write and verify.",
	modules: [
		{ title: "Write", purpose: "Write a.txt", instructions: "Write a.txt", validation: ["a.txt exists"] },
		{ title: "Verify", purpose: "Check a.txt", instructions: "Check a.txt", validation: ["a.txt is correct"] },
	],
};

/** plan_modules, then start_module M1, which the host holds and stops (the aborted stream asks the model nothing). */
const RESPONSES = [call("plan_modules", PLAN), call("start_module", { id: "M1" })];

const send = {
	steer: (session: Session, text: string) => session.steer(text),
	custom: (session: Session, text: string) =>
		session.sendCustomMessage(
			{ customType: "vcm-overseer", content: text, display: true, details: { kind: "note", interventionId: "i1" } },
			{ deliverAs: "steer" },
		),
};

function text(message: Session["messages"][number] | undefined): string {
	if (!message || !("content" in message)) return "";
	const { content } = message;
	return typeof content === "string" ? content : contentText(content);
}

describe("pi 1.4.0 steering queue around a boundary stop", () => {
	let ctx: FauxSession | undefined;
	afterEach(() => ctx?.cleanup());

	/** A host that queues messages while it holds before_start, optionally clears the queue, then stops. */
	function holdThenStop(queue: (session: Session) => Promise<unknown>, clear: boolean) {
		return createModulesExtension({
			emit: () => {},
			async boundary(request) {
				if (request.boundary !== "before_start") return { action: "continue" };
				const session = ctx?.session as Session;
				await queue(session);
				if (clear) session.clearQueue();
				return { action: "stop" };
			},
		}).factory;
	}

	it.each(["steer", "custom"] as const)(
		"pi puts a queued %s message into the transcript after an abort",
		async (kind) => {
			ctx = await createFauxSession(
				holdThenStop((session) => send[kind](session, NOTE), false),
				RESPONSES,
			);
			await ctx.session.prompt("Go.");

			const messages = ctx.session.messages;
			const note = messages.findIndex((m) => text(m) === NOTE);
			expect(messages[note]).toMatchObject(
				kind === "steer" ? { role: "user" } : { role: "custom", details: { interventionId: "i1" } },
			);
			expect(messages[note - 1]).toMatchObject({ role: "toolResult", toolName: "start_module" });
			// pi streamed once more with the aborted signal (and the extension labelled the empty message)
			expect(messages[note + 1]).toMatchObject({ role: "assistant", stopReason: "aborted", content: [] });
			expect(messages[note + 1]).toMatchObject({ errorMessage: HALTED_LABEL });
			expect(messages).toHaveLength(note + 2);
		},
	);

	it.each(["steer", "custom"] as const)("clearQueue() before the stop keeps a queued %s message out", async (kind) => {
		ctx = await createFauxSession(
			holdThenStop((session) => send[kind](session, NOTE), true),
			RESPONSES,
		);
		await ctx.session.prompt("Go.");

		const messages = ctx.session.messages;
		expect(messages.some((m) => text(m).includes(NOTE))).toBe(false);
		// no extra stream: pi stores its empty message as "error" ("This operation was aborted") before the label
		expect(
			messages.some((m) => m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")),
		).toBe(false);
		expect(messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "start_module" });
		expect(ctx.session.pendingMessageCount).toBe(0);
	});

	it("an abort leaves the rest of the queue for the next prompt", async () => {
		ctx = await createFauxSession(
			holdThenStop(async (session) => {
				await session.steer(NOTE);
				await session.steer(LATER);
			}, false),
			[...RESPONSES, fauxAssistantMessage(fauxText("ok"))],
		);
		await ctx.session.prompt("Go.");
		// steering drains one message at a time: the first landed after the abort, the second is still queued
		expect(ctx.session.messages.filter((m) => text(m) === NOTE)).toHaveLength(1);
		expect(ctx.session.getSteeringMessages()).toEqual([LATER]);

		await ctx.session.prompt("Next.");
		const tail = ctx.session.messages.slice(-3).map((m) => `${m.role}:${text(m)}`);
		expect(tail).toEqual(["user:Next.", `user:${LATER}`, "assistant:ok"]);
	});
});
