"""Run one task list through the Pi baseline and VCM, chunk by chunk, under a spending cap.

Each chunk is one Harbor job per agent (the single-agent launcher in run.py), in a folder
<jobs-dir>/<name>-<agent>-<chunk>. After every chunk <jobs-dir>/<name>/compare-result.json is rewritten,
so a stopped comparison keeps paired results for the chunks it finished and a later call with the same
--name continues where it left off.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

from .run import read_task_list

AGENTS = ("baseline", "vcm")
# The prebuilt task images Harbor pulls. The images it builds on them are named after the task.
TASK_IMAGE_PREFIX = "swebench/sweb.eval."


def trial_rows(job_dir: Path) -> list[dict]:
    """One row per trial result in a job folder, finished or not."""
    rows = []
    for path in sorted(job_dir.glob("*/result.json")):
        try:
            raw = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        summary_path = path.parent / "agent" / "vcm-summary.json"
        try:
            summary = json.loads(summary_path.read_text()) if summary_path.exists() else None
        except (OSError, ValueError):
            summary = None
        reward = ((raw.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        valid = raw.get("exception_info") is None and raw.get("reward_valid") is not False and reward in (0, 1)
        total = ((summary or {}).get("usage") or {}).get("total") or {}
        exception = raw.get("exception_info") or {}
        rows.append(
            {
                "task": raw.get("task_name") or path.parent.name.rsplit("__", 1)[0],
                "job": job_dir.name,
                "valid": valid,
                "resolved": bool(valid and reward == 1),
                "cost": float(total.get("cost") or 0),
                "tokens": int((total.get("tokens") or {}).get("total") or 0),
                "status": (summary or {}).get("status"),
                "execution": (summary or {}).get("execution"),
                "modules": (summary or {}).get("modules"),
                "wall_seconds": (summary or {}).get("wallSeconds"),
                "error": exception.get("exception_type") or (None if valid else "no valid reward"),
            }
        )
    return rows


def agent_jobs(state: Path, agent: str) -> list[Path]:
    """An agent's Harbor jobs: folders next to the comparison's own, where the app lists Harbor trials."""
    return sorted(p for p in state.parent.glob(f"{state.name}-{agent}-*") if p.is_dir())


def collect(state: Path) -> dict[str, dict]:
    """Per agent: every trial row, the best row per task, and the tasks a finished job already tried."""
    result = {}
    for agent in AGENTS:
        rows, best, attempted = [], {}, set()
        for job in agent_jobs(state, agent):
            finished = (job / "vcm-result.json").exists()
            for row in trial_rows(job):
                rows.append(row)
                # an interrupted job's unfinished tasks run again; its valid evaluations stand
                if finished or row["valid"]:
                    attempted.add(row["task"])
                if row["valid"] or row["task"] not in best or not best[row["task"]]["valid"]:
                    best[row["task"]] = row
        result[agent] = {"rows": rows, "best": best, "attempted": attempted}
    return result


def spent(data: dict[str, dict]) -> float:
    return sum(row["cost"] for agent in AGENTS for row in data[agent]["rows"])


def mcnemar(only_a: int, only_b: int) -> float | None:
    """Exact two-sided McNemar p-value for the discordant pairs."""
    n = only_a + only_b
    if not n:
        return None
    tail = sum(math.comb(n, k) for k in range(min(only_a, only_b) + 1)) / 2**n
    return min(1.0, 2 * tail)


def report(state: Path, tasks: list[str], budget: float, status: str, started: float) -> dict:
    data = collect(state)
    agents = {}
    for agent in AGENTS:
        best = data[agent]["best"]
        valid = [row for row in best.values() if row["valid"]]
        resolved = sum(row["resolved"] for row in valid)
        cost = sum(row["cost"] for row in data[agent]["rows"])
        agents[agent] = {
            "requested": len(tasks),
            "evaluated": len(valid),
            "resolved": resolved,
            "errors": sum(1 for row in best.values() if not row["valid"]),
            # the agent hit the per-task time limit (or was interrupted) before it finished
            "aborted": sum(1 for row in valid if row["status"] == "aborted"),
            "not_run": len(tasks) - len(best),
            "resolved_percent_of_evaluated": round(100 * resolved / len(valid), 1) if valid else None,
            "cost_usd": round(cost, 4),
            "cost_per_trial_usd": round(cost / len(data[agent]["rows"]), 4) if data[agent]["rows"] else None,
            "tokens": sum(row["tokens"] for row in data[agent]["rows"]),
        }
    base, vcm = data["baseline"]["best"], data["vcm"]["best"]
    paired = [task for task in tasks if base.get(task, {}).get("valid") and vcm.get(task, {}).get("valid")]
    both = sum(base[t]["resolved"] and vcm[t]["resolved"] for t in paired)
    only_base = sum(base[t]["resolved"] and not vcm[t]["resolved"] for t in paired)
    only_vcm = sum(vcm[t]["resolved"] and not base[t]["resolved"] for t in paired)
    by_execution = {}
    for task in paired:
        group = by_execution.setdefault(
            vcm[task]["execution"] or "unknown", {"tasks": 0, "baseline_resolved": 0, "vcm_resolved": 0}
        )
        group["tasks"] += 1
        group["baseline_resolved"] += base[task]["resolved"]
        group["vcm_resolved"] += vcm[task]["resolved"]
    result = {
        "status": status,
        "updated": datetime.now(UTC).isoformat(timespec="seconds"),
        "elapsed_hours": round((time.time() - started) / 3600, 2),
        "budget_usd": budget,
        "spent_usd": round(spent(data), 4),
        "agents": agents,
        "paired": {
            "tasks": len(paired),
            "both_resolved": both,
            "only_baseline": only_base,
            "only_vcm": only_vcm,
            "neither": len(paired) - both - only_base - only_vcm,
            "mcnemar_p": mcnemar(only_base, only_vcm),
            # a VCM run whose plan is the root alone executes like the baseline after the split decision
            "by_vcm_execution": by_execution,
        },
        "tasks": {
            task: {agent: data[agent]["best"].get(task) for agent in AGENTS}
            for task in tasks
            if any(task in data[agent]["best"] for agent in AGENTS)
        },
    }
    (state / "compare-result.json").write_text(json.dumps(result, indent=2) + "\n")
    return result


def line(result: dict) -> str:
    parts = []
    for agent in AGENTS:
        a = result["agents"][agent]
        parts.append(
            f"{agent} {a['resolved']}/{a['evaluated']} resolved, {a['errors']} errors, ${a['cost_usd']:.2f}"
        )
    return f"{' | '.join(parts)} | spent ${result['spent_usd']:.2f} of ${result['budget_usd']:.2f}"


def remove_task_images(tasks: list[str]) -> None:
    """Free the Docker disk between chunks. Harbor removes its images after a trial; this catches what an
    interrupted trial left. Only this benchmark's images: the SWE-bench ones and those built for these tasks."""
    listed = subprocess.run(
        ["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"],
        capture_output=True, text=True, check=False,
    )
    built = tuple(f"{task.lower()}__" for task in tasks)
    names = [
        name
        for name in listed.stdout.split()
        if name.startswith(TASK_IMAGE_PREFIX) or (name.startswith(built) and "__env-main" in name)
    ]
    if names:
        subprocess.run(["docker", "image", "rm", "-f", *names], capture_output=True, check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task-list", type=Path, required=True)
    parser.add_argument("--model", required=True, help="provider/model-id, the same for both agents")
    parser.add_argument("--thinking", default="medium")
    parser.add_argument("--dataset", default="swebench-verified")
    parser.add_argument("--timeout-seconds", type=int, default=1800)
    parser.add_argument("--budget-usd", type=float, required=True, help="Stop before the recorded cost passes this")
    parser.add_argument("--chunk-size", type=int, default=10)
    parser.add_argument("--jobs-dir", type=Path, default=Path("runs/harbor"))
    parser.add_argument("--name", required=True, help="Folder under --jobs-dir; reuse it to continue a comparison")
    parser.add_argument("--limit", type=int, help="Only the first N tasks of the list")
    parser.add_argument(
        "--sequential", action="store_true", help="Run the two agents one after the other instead of side by side"
    )
    parser.add_argument("--no-retry", action="store_true", help="Skip the one retry of infrastructure failures")
    parser.add_argument("--keep-images", action="store_true", help="Do not remove task images between chunks")
    args = parser.parse_args()
    if args.budget_usd <= 0 or args.chunk_size < 1:
        parser.error("--budget-usd and --chunk-size must be positive.")
    try:
        tasks = read_task_list(args.task_list)[: args.limit]
    except (ValueError, OSError) as error:
        parser.error(str(error))
    state = (args.jobs_dir / args.name).resolve()
    (state / "lists").mkdir(parents=True, exist_ok=True)
    (state / "logs").mkdir(exist_ok=True)
    (state / "STOP").unlink(missing_ok=True)
    started = time.time()
    children: list[subprocess.Popen] = []
    interrupted = False

    def stop_children() -> None:
        # each launcher runs in its own process group: reach Harbor too, so it tears its containers down
        for child in children:
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGINT)
                except ProcessLookupError:
                    pass

    def interrupt(*_: object) -> None:
        nonlocal interrupted
        interrupted = True
        stop_children()

    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)

    def job_name(agent: str, label: str) -> str:
        name, n = f"{state.name}-{agent}-{label}", 1
        while (state.parent / name).exists():
            n += 1
            name = f"{state.name}-{agent}-{label}-r{n}"
        return name

    def launch(agent: str, label: str, names: list[str]) -> subprocess.Popen:
        name = job_name(agent, label)
        selection = state / "lists" / f"{name}.txt"
        selection.write_text("\n".join(names) + "\n")
        log = (state / "logs" / f"{name}.log").open("w")
        child = subprocess.Popen(
            [
                sys.executable, "-m", "vcm_harbor.run",
                "--task-list", str(selection), "--agent", agent, "--thinking", args.thinking,
                "--model", args.model, "--dataset", args.dataset, "--timeout-seconds", str(args.timeout_seconds),
                "--jobs-dir", str(state.parent), "--job-name", name,
            ],
            stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
        )
        children.append(child)
        return child

    def watch(running: list[subprocess.Popen]) -> str | None:
        """Wait for the jobs; stop them when the recorded cost reaches the cap."""
        stop = None
        while any(child.poll() is None for child in running):
            time.sleep(20)
            if stop is None and not interrupted and spent(collect(state)) >= args.budget_usd:
                stop = "budget_reached"
                stop_children()
        return stop or ("interrupted" if interrupted else None)

    def run_jobs(label: str, per_agent: dict[str, list[str]]) -> str | None:
        """Run one job per agent; returns why the comparison must stop, if it must."""
        running = []
        for agent, names in per_agent.items():
            if not names or interrupted:
                continue
            child = launch(agent, label, names)
            running.append(child)
            if args.sequential:
                stop = watch([child])
                if stop:
                    return stop
            else:
                # the first job fetches the chunk's tasks into Harbor's cache; let it get there first
                for _ in range(90):
                    if child.poll() is not None or any(state.parent.glob(f"{state.name}-{agent}-{label}*/*/config.json")):
                        break
                    time.sleep(2)
        return watch(running)

    chunks = [tasks[i : i + args.chunk_size] for i in range(0, len(tasks), args.chunk_size)]
    status = "complete"
    for index, chunk in enumerate(chunks, 1):
        data = collect(state)
        pending = {agent: [t for t in chunk if t not in data[agent]["attempted"]] for agent in AGENTS}
        if not any(pending.values()):
            continue
        if (state / "STOP").exists():
            status = "stopped"
            break
        # task images are several GB each while a trial runs
        if shutil.disk_usage(state).free < 15 * 2**30:
            status = "low_disk"
            break
        # Reserve what this chunk is likely to cost: 1.5 x the average so far, or a first guess.
        need = 0.0
        for agent in AGENTS:
            rows = data[agent]["rows"]
            average = sum(row["cost"] for row in rows) / len(rows) if rows else 0.15
            need += 1.5 * average * len(pending[agent])
        if spent(data) + need > args.budget_usd:
            status = "budget_reached"
            break
        print(f"[{datetime.now():%m-%d %H:%M}] chunk {index}/{len(chunks)}: {len(chunk)} tasks", flush=True)
        stop = run_jobs(f"{index:03d}", pending)
        if not args.keep_images:
            remove_task_images(tasks)
        print(f"  {line(report(state, tasks, args.budget_usd, stop or 'running', started))}", flush=True)
        if stop:
            status = stop
            break
    if status == "complete" and not args.no_retry:
        data = collect(state)
        failed = {
            agent: [t for t in tasks if t in data[agent]["best"] and not data[agent]["best"][t]["valid"]]
            for agent in AGENTS
        }
        failed = {agent: names for agent, names in failed.items() if names and not (state.parent / f"{state.name}-{agent}-retry").exists()}
        count = sum(len(names) for names in failed.values())
        rows = [row for agent in AGENTS for row in data[agent]["rows"]]
        average = sum(row["cost"] for row in rows) / len(rows) if rows else 0.15
        if count and spent(data) + 1.5 * average * count <= args.budget_usd:
            print(f"[{datetime.now():%m-%d %H:%M}] retrying {count} infrastructure failures", flush=True)
            status = run_jobs("retry", failed) or "complete"
            if not args.keep_images:
                remove_task_images(tasks)
        elif count:
            status = "budget_reached"
    result = report(state, tasks, args.budget_usd, status, started)
    print(f"{status}: {line(result)}", flush=True)
    paired = result["paired"]
    print(
        f"paired on {paired['tasks']} tasks: both {paired['both_resolved']}, only baseline {paired['only_baseline']}, "
        f"only vcm {paired['only_vcm']}, neither {paired['neither']}, McNemar p = {paired['mcnemar_p']}",
        flush=True,
    )
    print(f"details: {state / 'compare-result.json'}", flush=True)
    return 0 if status == "complete" else 1


if __name__ == "__main__":
    raise SystemExit(main())
