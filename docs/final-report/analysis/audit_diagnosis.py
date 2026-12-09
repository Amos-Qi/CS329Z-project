"""Locate the three seeded diagnosis files in recorded module attempts.

Generate inputs with: node tasks/study-tools/record.ts --task all
Run: python3 docs/final-report/analysis/audit_diagnosis.py [--runs-dir PATH]
"""

import argparse
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]  # docs/final-report/analysis -> repository root
TASKS = ("memory-wiki-updates", "trip-expenses", "photo-timeline")


def inspect(trace_path, target_file):
    events = [json.loads(line) for line in trace_path.read_text().splitlines()]
    modules = {
        e["attempt"]["attemptId"]: e["attempt"]["moduleId"]
        for e in events if e["type"] == "attempt_started"
    }
    owners = sorted({
        e["attemptId"] for e in events if e["type"] == "attempt_ended"
        and any(change["path"] == target_file for change in e.get("fileChanges", []))
    })
    actions = [e["action"] for e in events if e["type"] == "action_started"]
    local = [a["tool"] for a in actions if a.get("attemptId") in owners]
    return [(attempt, modules[attempt]) for attempt in owners], len(actions), local


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs-dir", type=Path, default=ROOT / "runs")
    runs_dir = parser.parse_args().runs_dir
    matched = 0
    print("Task | seeded file | owning attempt(s) | whole-run calls | owning-attempt calls")
    for task in TASKS:
        key = json.loads((ROOT / "tasks" / task / "study/researcher-key.json").read_text())
        target = key["mutation"]["file"]
        results = []
        for manifest in sorted(runs_dir.glob(f"study-{task}-*/study-session.json")):
            session = json.loads(manifest.read_text())
            if session["taskId"] == task and session["condition"] == "seeded":
                results.append(inspect(manifest.parent / "trace.jsonl", target))
        if not results:
            raise SystemExit(f"No seeded recording for {task} in {runs_dir}. Run the fixture recorder first.")
        owners, total, local = results[0]
        if any(result != results[0] for result in results[1:]):
            raise SystemExit(f"Seeded recordings differ for {task}. Select one set with --runs-dir.")
        if len(owners) == 1 and owners[0][1] == key["faulty_module"]:
            matched += 1
        owner_ids = ", ".join(attempt for attempt, _ in owners) or "(none)"
        print(f"{task} | {target} | {owner_ids} | {total} | {len(local)} ({', '.join(local)})")
    print(f"Unique file-changing attempt belongs to the seeded module: {matched}/{len(TASKS)} tasks.")


if __name__ == "__main__":
    main()
