import { describe, expect, it } from "vitest";
import {
	blockKindOf,
	GATE_TEXT,
	GOAL_REVISION_SUMMARY,
	goalRepairInvalidation,
	goalRepairRationale,
	INCOMPLETE_PLAN_ERROR,
	incompletePlanError,
	legacyCloseCause,
	legacyGoalEdit,
	legacyGoalEditNote,
	legacyIncomplete,
	legacyInvalidationCause,
	legacyPlanCause,
	type ModuleVersion,
	redoInvalidation,
	redoRestoreRationale,
} from "../src/index.ts";

/** The exact texts servers and extensions have written since #17 (the contract these classifiers key on). */
const WRITTEN = {
	// packages/extension/src/index.ts (GATE_REASON, PLAN_REQUIRED, HALTED_REASON and the requirePlan block)
	gate: "[modules] Blocked: no module is active. Call plan_modules (if you have no plan yet) and start_module first; then retry this change.",
	planRequired:
		"[modules] This request needs more than two tool calls. Break the remaining work into subgoals and call plan_modules, then start_module, before continuing.",
	planFirst: "[modules] Call plan_modules before implementation; this benchmark requires a plan.",
	halted:
		"[modules] Not run: the overseer stopped the run at a module boundary earlier in this step. Wait for further instructions.",
	// packages/extension/src/index.ts reviseGoal; packages/server/src/run.ts editGoal, revise and endRun
	goalPlan: "Goal M2 contract revised; related workflow adapted",
	goalInvalidation: "Goal M2 changed; recompute affected results",
	goalNote: "Goal M2 contract revised; related workflow repaired",
	restore: "Restored the plan from before M1",
	redo: "The overseer revised M1",
	incomplete:
		"The agent stopped before completing the plan. Next unfinished module: M2.3. Planned modules must be started and finished through the module tools.",
	closed: "Interrupted for goal revision",
};

const version = (moduleId: string): ModuleVersion => ({
	moduleId,
	version: 2,
	author: "user",
	createdAt: 0,
	title: moduleId,
	purpose: "p",
	instructions: "i",
	skills: [],
	inputs: [],
	outputs: [],
	dependsOn: [],
	validation: [],
});

describe("legacy texts", () => {
	it("builds exactly the texts the code writes today", () => {
		expect(goalRepairRationale("M2")).toBe(WRITTEN.goalPlan);
		expect(goalRepairInvalidation("M2")).toBe(WRITTEN.goalInvalidation);
		expect(legacyGoalEditNote("M2")).toBe(WRITTEN.goalNote);
		expect(redoRestoreRationale("M1")).toBe(WRITTEN.restore);
		expect(redoInvalidation("M1")).toBe(WRITTEN.redo);
		expect(incompletePlanError("M2.3")).toBe(WRITTEN.incomplete);
		expect(INCOMPLETE_PLAN_ERROR).toBe("The agent stopped before completing the plan.");
		expect(GOAL_REVISION_SUMMARY).toBe(WRITTEN.closed);
		expect(GATE_TEXT).toEqual({
			no_module: "[modules] Blocked: no module is active.",
			plan_required: "[modules] This request needs",
			plan_first: "[modules] Call plan_modules before implementation",
			halted: "[modules] Not run: the overseer stopped the run",
		});
	});
});

describe("blockKindOf", () => {
	it("classifies each gate refusal by its prefix, also a parametric wording", () => {
		expect(blockKindOf(WRITTEN.gate)).toBe("no_module");
		expect(blockKindOf(WRITTEN.planRequired)).toBe("plan_required");
		expect(blockKindOf("[modules] This request needs a module plan before any tool call.")).toBe("plan_required");
		expect(blockKindOf("[modules] This request needs more than 3 tool calls. Break…")).toBe("plan_required");
		expect(blockKindOf(WRITTEN.planFirst)).toBe("plan_first");
		expect(blockKindOf(WRITTEN.halted)).toBe("halted");
	});

	it("leaves other errors, reminders and agent prose alone", () => {
		for (const text of [
			undefined,
			"",
			"ENOENT: no such file or directory",
			'Validation failed. Received arguments: {"path": "a.py"}',
			"[modules] Note: no module is active, so this action is recorded as unassigned.",
			"[modules] Note: change files with the edit and write tools, not with shell commands",
			"The gate said [modules] Blocked: no module is active.",
			" [modules] Blocked: no module is active.",
		]) {
			expect(blockKindOf(text), String(text)).toBeUndefined();
		}
	});
});

describe("legacyPlanCause", () => {
	it("a user plan from the goal repair: module versions or its rationale", () => {
		expect(legacyPlanCause({ author: "user", rationale: WRITTEN.goalPlan }, [version("M2")])).toEqual({
			kind: "goal_edit",
			nodeId: "M2",
		});
		expect(legacyPlanCause({ author: "user", rationale: WRITTEN.goalPlan }, [])).toEqual({
			kind: "goal_edit",
			nodeId: "M2",
		});
		// a repair plan whose rationale does not name the goal still is one (store.plan(…, "user") is only the repair's)
		expect(legacyPlanCause({ author: "user", rationale: "something" }, [version("M2")])).toEqual({
			kind: "goal_edit",
			nodeId: "",
		});
	});

	it("a user plan a redo restored", () => {
		expect(legacyPlanCause({ author: "user", rationale: WRITTEN.restore }, [])).toEqual({
			kind: "redo_restore",
			moduleId: "M1",
		});
	});

	it("agent plans and other user plans have no cause", () => {
		expect(legacyPlanCause({ author: "agent", rationale: WRITTEN.goalPlan }, [version("M2")])).toBeUndefined();
		expect(legacyPlanCause({ author: "agent", rationale: WRITTEN.restore }, [])).toBeUndefined();
		expect(legacyPlanCause({ author: "user", rationale: "Goal M2 looks done" }, [])).toBeUndefined();
		expect(legacyPlanCause({ author: "user" }, [])).toBeUndefined();
	});
});

describe("legacyInvalidationCause", () => {
	it("the goal repair's reason is a goal edit; anything else is a redo", () => {
		expect(legacyInvalidationCause(WRITTEN.goalInvalidation)).toBe("goal_edit");
		expect(legacyInvalidationCause("Goal root.2 changed; recompute affected results")).toBe("goal_edit");
		expect(legacyInvalidationCause(WRITTEN.redo)).toBe("redo");
		expect(legacyInvalidationCause("redo")).toBe("redo");
		expect(legacyInvalidationCause("Goal M2 changed; recompute affected results and more")).toBe("redo");
		expect(legacyInvalidationCause("Goal M2 looks done")).toBe("redo");
	});
});

describe("legacyGoalEdit", () => {
	it("the post-success edit_instructions of older servers", () => {
		expect(legacyGoalEdit({ kind: "edit_instructions", moduleId: "M2", note: WRITTEN.goalNote })).toEqual({
			nodeId: "M2",
		});
	});

	it("a real instructions edit, another goal's note or another kind is not one", () => {
		expect(legacyGoalEdit({ kind: "edit_instructions", moduleId: "M2", note: "Use Decimal" })).toBeUndefined();
		expect(legacyGoalEdit({ kind: "edit_instructions", moduleId: "M3", note: WRITTEN.goalNote })).toBeUndefined();
		expect(legacyGoalEdit({ kind: "edit_instructions", note: WRITTEN.goalNote })).toBeUndefined();
		expect(legacyGoalEdit({ kind: "note", moduleId: "M2", note: WRITTEN.goalNote })).toBeUndefined();
	});
});

describe("legacyIncomplete", () => {
	it("parses the next unfinished module, also a dotted tree id", () => {
		expect(legacyIncomplete(WRITTEN.incomplete)).toEqual({ next: "M2.3" });
		expect(legacyIncomplete(incompletePlanError("M1"))).toEqual({ next: "M1" });
		expect(legacyIncomplete(INCOMPLETE_PLAN_ERROR)).toEqual({});
	});

	it("other run errors are not an incomplete plan", () => {
		expect(legacyIncomplete(undefined)).toBeUndefined();
		expect(legacyIncomplete("Model call failed: 529 overloaded")).toBeUndefined();
		expect(legacyIncomplete("Redo failed: git exited with code 128")).toBeUndefined();
		expect(legacyIncomplete(`Model call failed: ${WRITTEN.incomplete}`)).toBeUndefined();
	});
});

describe("legacyCloseCause", () => {
	it("only the goal repair's abandoned close", () => {
		expect(legacyCloseCause("abandoned", WRITTEN.closed)).toBe("goal_revision");
		expect(legacyCloseCause("abandoned", undefined)).toBeUndefined();
		expect(legacyCloseCause("abandoned", "Stopped")).toBeUndefined();
		expect(legacyCloseCause("completed", WRITTEN.closed)).toBeUndefined();
	});
});
