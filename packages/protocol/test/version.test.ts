import { describe, expect, it } from "vitest";
import { DEFAULT_KNOBS, PROTOCOL_VERSION, type ProtocolKnobs, resolveKnobs, TRACE_VERSION } from "../src/index.ts";

describe("versions", () => {
	it("names the protocol and numbers the trace format", () => {
		expect(PROTOCOL_VERSION).toBe("vcm-modules/2.2");
		expect(TRACE_VERSION).toBe(4);
	});
});

describe("protocol knobs", () => {
	it("defaults to today's behaviour: gate all, block after 2 calls, limits 8/200/200, 1 planner retry, criteria and evidence required, 2 rejected finishes", () => {
		expect(DEFAULT_KNOBS).toEqual({
			planner: "bfs",
			maxDepth: 8,
			maxNodes: 200,
			maxDraftModules: 200,
			gate: "all",
			prePlanCalls: 2,
			prePlanPolicy: "block",
			requirePlan: false,
			remindUnassigned: true,
			planNodeRetries: 1,
			requireCriteria: true,
			requireEvidence: true,
			finishRejectLimit: 2,
		});
		expect(Object.isFrozen(DEFAULT_KNOBS)).toBe(true);
	});

	it("merges over the defaults; an undefined value keeps the default", () => {
		expect(resolveKnobs()).toEqual(DEFAULT_KNOBS);
		expect(resolveKnobs()).not.toBe(DEFAULT_KNOBS);
		expect(resolveKnobs({ maxNodes: 3, gate: "edits", requirePlan: undefined })).toEqual({
			...DEFAULT_KNOBS,
			maxNodes: 3,
			gate: "edits",
		});
		expect(resolveKnobs({ maxDepth: 0, prePlanCalls: 0, prePlanPolicy: "remind", gate: "off" })).toMatchObject({
			maxDepth: 0,
			prePlanCalls: 0,
			prePlanPolicy: "remind",
			gate: "off",
		});
		expect(resolveKnobs({ maxDepth: 32, maxNodes: 1000, maxDraftModules: 1, prePlanCalls: 20 })).toMatchObject({
			maxDepth: 32,
			maxNodes: 1000,
			maxDraftModules: 1,
			prePlanCalls: 20,
		});
		expect(resolveKnobs({ planNodeRetries: 0 }).planNodeRetries).toBe(0);
		expect(resolveKnobs({ planNodeRetries: 5 }).planNodeRetries).toBe(5);
		expect(resolveKnobs({ requireCriteria: false, requireEvidence: false, finishRejectLimit: 0 })).toMatchObject({
			requireCriteria: false,
			requireEvidence: false,
			finishRejectLimit: 0,
		});
		expect(resolveKnobs({ finishRejectLimit: 10 }).finishRejectLimit).toBe(10);
	});

	it("range-checks and names the bad knob", () => {
		expect(() => resolveKnobs({ maxNodes: 0 })).toThrow(/maxNodes: 0 \(expected an integer from 1 to 1000\)/);
		expect(() => resolveKnobs({ maxDepth: -1 })).toThrow(/maxDepth/);
		expect(() => resolveKnobs({ maxDepth: 33 })).toThrow(/maxDepth/);
		expect(() => resolveKnobs({ maxDraftModules: 1001 })).toThrow(/maxDraftModules/);
		expect(() => resolveKnobs({ prePlanCalls: 2.5 })).toThrow(/prePlanCalls/);
		expect(() => resolveKnobs({ maxNodes: Number.NaN })).toThrow(/maxNodes/);
		expect(() => resolveKnobs({ gate: "some" as never })).toThrow(/gate: "some"/);
		expect(() => resolveKnobs({ prePlanPolicy: "warn" as never })).toThrow(/prePlanPolicy/);
		expect(() => resolveKnobs({ planner: "agent" as never })).toThrow(/planner/);
		expect(() => resolveKnobs({ requirePlan: "yes" as never })).toThrow(/requirePlan/);
		expect(() => resolveKnobs({ remindUnassigned: 1 as never })).toThrow(/remindUnassigned/);
		expect(() => resolveKnobs({ planNodeRetries: 6 })).toThrow(
			/planNodeRetries: 6 \(expected an integer from 0 to 5\)/,
		);
		expect(() => resolveKnobs({ planNodeRetries: -1 })).toThrow(/planNodeRetries/);
		expect(() => resolveKnobs({ requireCriteria: "yes" as never })).toThrow(
			/requireCriteria: "yes" \(expected true or false\)/,
		);
		expect(() => resolveKnobs({ requireEvidence: 1 as never })).toThrow(/requireEvidence/);
		expect(() => resolveKnobs({ finishRejectLimit: 11 })).toThrow(
			/finishRejectLimit: 11 \(expected an integer from 0 to 10\)/,
		);
		expect(() => resolveKnobs({ finishRejectLimit: -1 })).toThrow(/finishRejectLimit/);
		expect(() => resolveKnobs({ finishRejectLimit: 1.5 })).toThrow(/finishRejectLimit/);
		expect(() => resolveKnobs({ maxNode: 3 } as Partial<ProtocolKnobs>)).toThrow("Unknown protocol knob: maxNode");
	});
});
