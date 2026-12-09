import { createContext } from "react";
import type { EvTab } from "../state/ui.ts";
import type { IconName } from "./icons.tsx";

export const evidenceTabs: { k: EvTab; icon: IconName; lbl: string }[] = [
	{ k: "steps", icon: "list", lbl: "Steps" },
	{ k: "diff", icon: "filediff", lbl: "Diff" },
	{ k: "tests", icon: "flask", lbl: "Test output" },
	{ k: "versions", icon: "history", lbl: "Instruction versions" },
];

export const surveyEvidenceTabs = evidenceTabs.filter((tab) => tab.k !== "versions");
export const EvidenceTabsContext = createContext(evidenceTabs);
