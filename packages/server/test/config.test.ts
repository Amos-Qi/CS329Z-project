import { join } from "node:path";
import { DEFAULT_KNOBS } from "@vcm/protocol";
import { describe, expect, it } from "vitest";
import {
	codeVersion,
	config,
	MAX_TIMEOUT_MS,
	readCodeVersion,
	readProtocolKnobs,
	shutdownMsProblem,
} from "../src/config.ts";

describe("readProtocolKnobs", () => {
	it("gives DEFAULT_KNOBS for an empty environment (gate all, 2 calls before a plan, limits 8/200/200)", () => {
		expect(readProtocolKnobs({})).toEqual(DEFAULT_KNOBS);
		expect(readProtocolKnobs({})).toMatchObject({
			gate: "all",
			prePlanCalls: 2,
			prePlanPolicy: "block",
			maxDepth: 8,
			maxNodes: 200,
			maxDraftModules: 200,
		});
	});

	it("keeps the older opt-out: VCM_GATE_EDITS=0 gives gate off", () => {
		expect(readProtocolKnobs({ VCM_GATE_EDITS: "0" }).gate).toBe("off");
		expect(readProtocolKnobs({ VCM_GATE_EDITS: "1" }).gate).toBe("all");
	});

	it("an explicit VCM_GATE wins over VCM_GATE_EDITS", () => {
		expect(readProtocolKnobs({ VCM_GATE: "edits", VCM_GATE_EDITS: "0" }).gate).toBe("edits");
		expect(readProtocolKnobs({ VCM_GATE: "all", VCM_GATE_EDITS: "0" }).gate).toBe("all");
		expect(readProtocolKnobs({ VCM_GATE: "off" }).gate).toBe("off");
	});

	it("reads every knob variable", () => {
		expect(
			readProtocolKnobs({
				VCM_PLAN_MAX_DEPTH: "4",
				VCM_PLAN_MAX_NODES: " 50 ",
				VCM_PLAN_MAX_DRAFTS: "10",
				VCM_GATE: "edits",
				VCM_PREPLAN_CALLS: "0",
				VCM_PREPLAN_POLICY: "remind",
				VCM_PLAN_RETRIES: "0",
				VCM_REQUIRE_CRITERIA: "0",
				VCM_REQUIRE_EVIDENCE: "false",
				VCM_FINISH_REJECT_LIMIT: "5",
			}),
		).toEqual({
			...DEFAULT_KNOBS,
			maxDepth: 4,
			maxNodes: 50,
			maxDraftModules: 10,
			gate: "edits",
			prePlanCalls: 0,
			prePlanPolicy: "remind",
			planNodeRetries: 0,
			requireCriteria: false,
			requireEvidence: false,
			finishRejectLimit: 5,
		});
		expect(readProtocolKnobs({ VCM_PREPLAN_POLICY: "remind" })).toEqual({ ...DEFAULT_KNOBS, prePlanPolicy: "remind" });
	});

	it("treats an empty variable as unset", () => {
		expect(readProtocolKnobs({ VCM_PLAN_MAX_NODES: "", VCM_GATE: "  " })).toEqual(DEFAULT_KNOBS);
	});

	it("throws on an invalid value, naming the variable", () => {
		expect(() => readProtocolKnobs({ VCM_PLAN_MAX_NODES: "abc" })).toThrow("VCM_PLAN_MAX_NODES");
		expect(() => readProtocolKnobs({ VCM_PLAN_MAX_NODES: "abc" })).toThrow("expected an integer");
		expect(() => readProtocolKnobs({ VCM_PLAN_MAX_NODES: "2.5" })).toThrow("VCM_PLAN_MAX_NODES");
		expect(() => readProtocolKnobs({ VCM_PLAN_MAX_NODES: "0" })).toThrow(/VCM_PLAN_MAX_NODES.*1 to 1000/);
		expect(() => readProtocolKnobs({ VCM_PLAN_MAX_DEPTH: "-1" })).toThrow("VCM_PLAN_MAX_DEPTH");
		expect(() => readProtocolKnobs({ VCM_PLAN_MAX_DEPTH: "33" })).toThrow("VCM_PLAN_MAX_DEPTH");
		expect(() => readProtocolKnobs({ VCM_PLAN_MAX_DRAFTS: "1001" })).toThrow("VCM_PLAN_MAX_DRAFTS");
		expect(() => readProtocolKnobs({ VCM_PREPLAN_CALLS: "21" })).toThrow("VCM_PREPLAN_CALLS");
		expect(() => readProtocolKnobs({ VCM_GATE: "sometimes" })).toThrow("VCM_GATE");
		expect(() => readProtocolKnobs({ VCM_GATE: "ALL" })).toThrow("VCM_GATE");
		expect(() => readProtocolKnobs({ VCM_PREPLAN_POLICY: "warn" })).toThrow("VCM_PREPLAN_POLICY");
		expect(() => readProtocolKnobs({ VCM_PLAN_RETRIES: "6" })).toThrow(/VCM_PLAN_RETRIES.*0 to 5/);
		expect(() => readProtocolKnobs({ VCM_PLAN_RETRIES: "one" })).toThrow("VCM_PLAN_RETRIES");
		expect(() => readProtocolKnobs({ VCM_REQUIRE_CRITERIA: "yes" })).toThrow(
			/VCM_REQUIRE_CRITERIA="yes": expected 1, 0, true or false/,
		);
		expect(() => readProtocolKnobs({ VCM_REQUIRE_EVIDENCE: "constructor" })).toThrow("VCM_REQUIRE_EVIDENCE");
		expect(() => readProtocolKnobs({ VCM_FINISH_REJECT_LIMIT: "11" })).toThrow(/VCM_FINISH_REJECT_LIMIT.*0 to 10/);
		expect(() => readProtocolKnobs({ VCM_FINISH_REJECT_LIMIT: "two" })).toThrow("VCM_FINISH_REJECT_LIMIT");
	});

	it("reads the validation knobs' booleans as 1/0 or true/false, case ignored", () => {
		expect(readProtocolKnobs({ VCM_REQUIRE_CRITERIA: "1", VCM_REQUIRE_EVIDENCE: "TRUE" })).toMatchObject({
			requireCriteria: true,
			requireEvidence: true,
		});
		expect(readProtocolKnobs({ VCM_REQUIRE_CRITERIA: " False ", VCM_REQUIRE_EVIDENCE: "0" })).toMatchObject({
			requireCriteria: false,
			requireEvidence: false,
		});
		// strict by default (protocol 2.2)
		expect(readProtocolKnobs({})).toMatchObject({ requireCriteria: true, requireEvidence: true, finishRejectLimit: 2 });
	});
});

describe("config", () => {
	it("records the knobs of this process's environment", () => {
		expect(config.knobs).toEqual(readProtocolKnobs(process.env));
		expect(config).not.toHaveProperty("gateEdits");
	});
});

describe("codeVersion", () => {
	it("is computed once per process", () => {
		expect(codeVersion()).toBe(codeVersion());
	});

	it("reports the checkout's sha and dirty flag, when git can tell", () => {
		const version = readCodeVersion(config.repoRoot);
		if (version.sha === undefined) {
			// no git or no checkout here (e.g. a container): nothing is reported
			expect(version).toEqual({});
			return;
		}
		expect(version.sha).toMatch(/^[0-9a-f]{40,64}$/);
		expect(typeof version.dirty).toBe("boolean");
		expect(codeVersion().sha).toBe(version.sha);
	});

	it("reports nothing outside a git checkout", () => {
		expect(readCodeVersion(join(config.repoRoot, "no-such-directory"))).toEqual({});
	});
});

describe("shutdownMsProblem", () => {
	it("takes 2000 ms up to the longest delay setTimeout keeps", () => {
		expect(shutdownMsProblem(5000)).toBeUndefined();
		expect(shutdownMsProblem(2000)).toBeUndefined();
		expect(shutdownMsProblem(MAX_TIMEOUT_MS)).toBeUndefined();
	});

	it("refuses too short, not a number, and a delay Node would cut to 1 ms", () => {
		for (const ms of [1999, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMEOUT_MS + 1, 3e9, 1e10])
			expect(shutdownMsProblem(ms)).toMatch(/VCM_SHUTDOWN_MS/);
		expect(MAX_TIMEOUT_MS).toBe(2 ** 31 - 1);
	});
});
