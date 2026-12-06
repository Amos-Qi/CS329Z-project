// @vitest-environment happy-dom
/**
 * What the Now bar says to screen readers (useAnnounceState): each change of the agent's state once, not again
 * when only something it does not say changed. A goal repair's planning starts and ends while the bar reads
 * "Revising the plan after your goal change": the same message, so it is said once.
 */
import {
	type ModuleVersion,
	type RunControlState,
	reduceTrace,
	type TraceEvent,
	type TraceEventBody,
} from "@vcm/protocol";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NowBar } from "../src/components/NowBar.tsx";
import { buildPanel } from "../src/model/panel.ts";
import { bindActions, UiStore } from "../src/state/ui.ts";

const said = vi.hoisted(() => [] as string[]);
vi.mock("../src/ui/announce.tsx", async (original) => ({
	...(await original<typeof import("../src/ui/announce.tsx")>()),
	announce: (msg: string) => {
		said.push(msg);
	},
}));

const T0 = 1_000_000;
const USAGE = { tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 };

function trace() {
	const events: TraceEvent[] = [];
	const time = () => T0 + 1000 * events.length;
	const push = (body: TraceEventBody) => {
		events.push({ ...body, seq: events.length, t: time() } as TraceEvent);
	};
	const version = (moduleId: string): ModuleVersion => ({
		moduleId,
		version: 1,
		author: "agent",
		createdAt: time(),
		title: `Module ${moduleId}`,
		purpose: `Purpose of ${moduleId}`,
		instructions: `Do ${moduleId}`,
		skills: [],
		inputs: [],
		outputs: [],
		dependsOn: [],
		validation: [`${moduleId} works`],
	});
	push({ type: "run_started", run: { runId: "r1", taskId: "toy", model: "m", workspace: "/ws" }, prompt: "Go" });
	push({
		type: "plan_version",
		plan: { version: 1, moduleOrder: ["M1", "M2"], author: "agent", createdAt: time() },
		modules: [version("M1"), version("M2")],
	});
	push({
		type: "attempt_started",
		attempt: { attemptId: "M1.1", moduleId: "M1", moduleVersion: 1, n: 1, status: "running", startedAt: time() },
	});
	return { events, push, time };
}

describe("the Now bar's announcements during a goal repair", () => {
	let host: HTMLElement;
	let root: Root;
	beforeEach(() => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		said.length = 0;
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
	});
	afterEach(() => {
		act(() => root.unmount());
		host.remove();
	});

	it("says 'Revising the plan after your goal change' once, not again when its planning starts or ends", () => {
		const t = trace();
		const store = new UiStore();
		const ui = { ...bindActions(store), s: store.state };
		const draw = (busy: boolean) => {
			const control: RunControlState = {
				runId: "r1",
				live: true,
				pauseAtBoundary: false,
				busy,
				...(busy ? { busyReason: "goal_repair" as const, busySince: t.time() } : {}),
			};
			const panel = buildPanel(reduceTrace(t.events), {
				events: [...t.events],
				now: t.time() + 500,
				replaying: false,
				control,
			});
			act(() => root.render(createElement(NowBar, { panel, ui })));
		};
		draw(false);
		draw(true);
		t.push({
			type: "planning_started",
			planningId: "p1",
			kind: "repair",
			nodeId: "M2",
			limits: { maxDepth: 3, maxNodes: 24 },
		});
		draw(true);
		t.push({
			type: "planning_step",
			planningId: "p1",
			purpose: "repair-review",
			outcome: "review",
			checked: 1,
			pending: 0,
			durationMs: 900,
		});
		draw(true);
		t.push({
			type: "planning_ended",
			planningId: "p1",
			status: "completed",
			durationMs: 2000,
			checked: 1,
			calls: 1,
			usage: USAGE,
		});
		draw(true);
		expect(said.filter((m) => m === "Revising the plan after your goal change.")).toHaveLength(1);
	});
});
