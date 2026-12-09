"""Participant-only materials from the two seeded, completed VCM recordings."""

import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TASKS = ("trip-expenses", "memory-wiki-updates")
PYTHON = ROOT / "tasks/.venv/bin/python"


def evidence_events(trace):
    """Keep the recorded work and instructions used by the app's evidence column."""
    events = []
    for event in trace:
        kind = event["type"]
        if kind == "plan_version":
            plan = {k: event["plan"][k] for k in ("version", "moduleOrder", "author", "createdAt")}
            events.append({**event, "plan": plan,
                           "modules": [{**m, "dependsOn": []} for m in event["modules"]]})
        elif kind == "module_version":
            events.append({**event, "module": {**event["module"], "dependsOn": []}})
        elif kind in ("run_started", "run_ended", "action_started", "action_ended",
                      "attempt_started", "attempt_ended", "assistant_text"):
            events.append(event)
    return events


def read_case(recordings, task):
    for path in sorted(recordings.glob(f"study-{task}-*"), reverse=True):
        marker = path / "study-session.json"
        if (
            marker.is_file()
            and json.loads(marker.read_text()).get("condition") == "seeded"
        ):
            break
    else:
        raise RuntimeError(
            f"Record the seeded task first: node tasks/study-tools/record.ts --task {task}"
        )
    workspace = path / "workspace"
    participant = path / "participant"
    package = "trip_expenses" if task == "trip-expenses" else "memory_wiki"
    sources = [
        workspace / "README.md",
        *sorted((workspace / package).glob("*.py")),
        *sorted((workspace / "tests").glob("*.py")),
    ]
    files = {str(f.relative_to(workspace)): f.read_text() for f in sources}
    examples = {
        str(f.relative_to(participant)): f.read_text()
        for f in sorted((participant / "input").iterdir())
        if f.is_file()
    }
    outputs = (
        ["result.json"]
        if task == "trip-expenses"
        else ["before.md", "output/wiki.md", "output/memories.json"]
    )
    examples.update({name: (participant / name).read_text() for name in outputs})
    # Use only this scripted trace. Normalize machine paths wherever they occur in evidence or command output.
    trace_text = (
        (path / "trace.jsonl")
        .read_text()
        .replace(str(PYTHON), "python")
        .replace(str(workspace), "/workspace")
        .replace(str(ROOT), "/project")
    )
    trace_text = re.sub(
        r"/(?:private/)?var/folders/[^\s'\"\\]+", "/tmp/study", trace_text
    )
    trace = [json.loads(line) for line in trace_text.splitlines()]
    if trace[-1].get("status") != "completed":
        raise ValueError(f"Incomplete recording for {task}")
    return {
        "files": files,
        "examples": examples,
        "diff": (path / "solution.patch").read_text(),
        "trace": trace,
        "evidence": evidence_events(trace),
        "source": workspace,
    }


def run_example(case, task, action):
    """Only fixed commands on a clean, isolated copy of the study example."""
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        for name, content in case["files"].items():
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content)
        shutil.copytree(case["source"] / "examples", root / "examples")

        def run(args):
            result = subprocess.run(
                [str(PYTHON), "-m", *args],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=12,
            )
            if result.returncode:
                raise RuntimeError("The supplied command could not finish.")
            return result.stdout.replace(str(root), "/workspace")

        if action == "test":
            return "$ python -m pytest -q tests\n" + run(["pytest", "-q", "tests"])
        if task == "trip-expenses":
            args = [
                "trip_expenses",
                "--expenses",
                "examples/dinner/expenses.json",
                "--attendance",
                "examples/dinner/attendance.json",
                "--out",
                "result.json",
            ]
            run(args)
            return (
                "$ python -m "
                + " ".join(args)
                + "\n"
                + (root / "result.json").read_text()
            )
        args = [
            "memory_wiki",
            "examples/notes",
            "--out",
            "output",
            "--person",
            "Alex Morgan",
        ]
        run(args)
        before = (root / "output/wiki.md").read_text()
        source = root / "examples/notes/career.txt"
        source.write_text(source.read_text().replace("2020", "2021"))
        run(args)
        return (
            'Command (run twice): python -m memory_wiki examples/notes --out output --person "Alex Morgan"\n\nFirst run\n'
            + before
            + "\nEdited source before second run\n"
            + source.read_text()
            + "\nSecond run\n"
            + (root / "output/wiki.md").read_text()
        )
