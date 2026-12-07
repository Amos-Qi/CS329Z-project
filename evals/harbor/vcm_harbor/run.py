"""Run one SWE-bench task or a full dataset through the VCM Harbor agent."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path


def read_task_list(path: Path) -> list[str]:
    names: list[str] = []
    for number, line in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
        name = line.split("#", 1)[0].strip()
        if not name:
            continue
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
            raise ValueError(f"{path}:{number}: expected one exact task name, without wildcards.")
        if name in names:
            raise ValueError(f"{path}:{number}: duplicate task name {name}.")
        names.append(name)
    if not names:
        raise ValueError(f"Task list is empty: {path}")
    return names


async def validate_task_list(dataset: str, names: list[str]) -> None:
    from harbor.registry.client import RegistryClientFactory

    metadata = await RegistryClientFactory.create().get_dataset_metadata(dataset)
    available = {task.get_name() for task in metadata.task_ids}
    missing = sorted(set(names) - available)
    if missing:
        raise ValueError(f"Tasks not found in {dataset}: {', '.join(missing)}")


def docker_env() -> dict[str, str]:
    """SWE-bench images exist for linux/amd64 only: on another host, have Docker emulate them."""
    env = dict(os.environ)
    if platform.machine().lower() not in ("x86_64", "amd64") and not env.get("DOCKER_DEFAULT_PLATFORM"):
        env["DOCKER_DEFAULT_PLATFORM"] = "linux/amd64"
        print(
            "This host is not x86_64: task images run as linux/amd64 under emulation (slower).",
            file=sys.stderr,
        )
    return env


def agent_path(args: argparse.Namespace) -> str:
    name = "PiBaselineAgent" if getattr(args, "agent", "vcm") == "baseline" else "VCMAgent"
    return f"vcm_harbor.agent:{name}"


def agent_config(args: argparse.Namespace) -> dict:
    return {
        "agents": [
            {
                "import_path": agent_path(args),
                "model_name": args.model,
                "skip_model_parsing": True,
                "override_timeout_sec": args.timeout_seconds + 120,
                "override_setup_timeout_sec": 900,
            }
        ],
        "verifier": {"disable": False},
    }


def command_for(args: argparse.Namespace, config_path: Path | None = None) -> list[str]:
    header = (
        ["--config", str(config_path)]
        if config_path
        else [
            "--agent",
            agent_path(args),
            "--model",
            args.model,
            "--skip-model-parsing",
        ]
    )
    command = [
        "harbor",
        "run",
        *header,
        "--n-concurrent",
        "1",
        "--n-attempts",
        "1",
        "--max-retries",
        "0",
        "--jobs-dir",
        str(args.jobs_dir),
        "--job-name",
        args.job_name,
        "--agent-kwarg",
        f"timeout_seconds={args.timeout_seconds}",
        "--agent-kwarg",
        f"source_dir={Path(__file__).resolve().parents[3]}",
        "--agent-kwarg",
        f"thinking={getattr(args, 'thinking', 'medium')}",
    ]
    if getattr(args, "task_list", None):
        names = getattr(args, "task_names", None) or read_task_list(args.task_list)
        command += ["--dataset", args.dataset]
        for name in names:
            command += ["--include-task-name", name]
    elif getattr(args, "all_tasks", False):
        command += ["--dataset", args.dataset]
    elif args.path:
        path = args.path.resolve()
        if (
            not (path / "task.toml").is_file()
            or not (path / "instruction.md").is_file()
        ):
            raise ValueError(
                "--path must identify one Harbor task containing task.toml and instruction.md."
            )
        command += ["--path", str(path)]
    else:
        if not args.task or any(char in args.task for char in "*?[]"):
            raise ValueError(
                "--task requires one exact SWE-bench task name; wildcards are not allowed."
            )
        command += [
            "--dataset",
            args.dataset,
            "--include-task-name",
            args.task,
            "--n-tasks",
            "1",
        ]
    return command


def summarize(job_dir: Path) -> dict:
    trials = [p for p in job_dir.glob("*/result.json") if p.is_file()]
    if len(trials) != 1:
        raise ValueError(
            f"Expected exactly one trial result; found {len(trials)} in {job_dir}."
        )
    return trial_summary(trials[0])


def trial_summary(result_path: Path) -> dict:
    trial = json.loads(result_path.read_text())
    vcm = result_path.parent / "agent" / "vcm-summary.json"
    return {
        "trial": str(result_path.parent),
        "rewards": (trial.get("verifier_result") or {}).get("rewards"),
        "exception": trial.get("exception_info"),
        "implementation": json.loads(vcm.read_text()) if vcm.exists() else None,
        "harbor_result": str(result_path),
    }


def summarize_all(job_dir: Path) -> dict:
    job = json.loads((job_dir / "result.json").read_text())
    total = job["n_total_trials"]
    if not isinstance(total, int) or total < 1:
        raise ValueError("Harbor reported no tasks for the dataset.")
    trials = [trial_summary(p) for p in sorted(job_dir.glob("*/result.json"))]
    if len(trials) > total:
        raise ValueError("More trial results than scheduled tasks.")
    evaluated = resolved = 0
    for trial in trials:
        raw = json.loads(Path(trial["harbor_result"]).read_text())
        reward = (trial["rewards"] or {}).get("reward")
        if trial["exception"] is not None or raw.get("reward_valid") is False:
            continue
        if reward not in (0, 1):
            continue
        evaluated += 1
        resolved += int(reward == 1)
    missing = total - len(trials)
    errors = len(trials) - evaluated
    return {
        "total": total,
        "evaluated": evaluated,
        "resolved": resolved,
        "unresolved": evaluated - resolved,
        "errors": errors,
        "missing": missing,
        "complete": bool(job.get("finished_at")) and evaluated == total,
        # Keep every scheduled task in the denominator, including errors/missing results.
        "resolved_percent": 100 * resolved / total,
        "trials": trials,
        "harbor_result": str(job_dir / "result.json"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--agent", choices=("vcm", "baseline"), default="vcm",
        help="VCM plan-tree workflow or Pi baseline without module controls",
    )
    parser.add_argument(
        "--thinking", choices=("off", "minimal", "low", "medium", "high"),
        default=os.environ.get("VCM_THINKING", "medium"),
        help="Same model thinking setting for either agent (default: VCM_THINKING or medium)",
    )
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument(
        "--task", help="One exact task name from the Harbor SWE-bench registry"
    )
    selection.add_argument(
        "--path", type=Path, help="One locally converted Harbor SWE-bench task"
    )
    selection.add_argument(
        "--all", dest="all_tasks", action="store_true",
        help="Run every task in --dataset (default: SWE-bench Verified), sequentially",
    )
    selection.add_argument(
        "--task-list", type=Path,
        help="Run exact task names from a UTF-8 file, one per line; blank lines and # comments allowed",
    )
    parser.add_argument(
        "--dataset",
        default="swebench-verified",
        help="Harbor dataset, optionally pinned as name@version",
    )
    model = os.environ.get("VCM_MODEL")
    parser.add_argument(
        "--model",
        default=f"{os.environ.get('VCM_PROVIDER', 'openrouter')}/{model}"
        if model
        else None,
    )
    parser.add_argument("--jobs-dir", type=Path, default=Path("runs/harbor"))
    parser.add_argument(
        "--job-name",
        default=datetime.now(UTC).strftime("swebench-%Y%m%d-%H%M%S-%f"),
    )
    parser.add_argument("--timeout-seconds", type=int, default=1800)
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the Harbor command without Docker, credentials, or API calls",
    )
    args = parser.parse_args()
    if not args.model or "/" not in args.model:
        parser.error("Set VCM_MODEL/VCM_PROVIDER or pass --model provider/model-id.")
    if args.timeout_seconds <= 0:
        parser.error("--timeout-seconds must be positive.")
    try:
        if args.task_list:
            args.task_names = read_task_list(args.task_list)
        command = command_for(args)
    except (ValueError, OSError) as error:
        parser.error(str(error))
    if args.dry_run:
        print(shlex.join(command))
        return 0
    if args.task_list:
        try:
            # Harbor otherwise silently skips unknown names if some selectors match.
            asyncio.run(validate_task_list(args.dataset, args.task_names))
        except Exception as error:
            parser.error(f"Could not validate task list: {error}")
    if (
        not shutil.which("docker")
        or subprocess.run(
            ["docker", "info"], capture_output=True, check=False, timeout=30
        ).returncode
    ):
        parser.error(
            "Docker is unavailable. Start Docker Desktop and enable this WSL distro, then retry."
        )
    with tempfile.TemporaryDirectory(prefix="vcm-harbor-config-") as temp:
        config_path = Path(temp) / "job.json"
        config_path.write_text(json.dumps(agent_config(args)))
        result = subprocess.run(command_for(args, config_path), check=False, env=docker_env())
    try:
        job_dir = args.jobs_dir / args.job_name
        batch = args.all_tasks or bool(args.task_list)
        report = summarize_all(job_dir) if batch else summarize(job_dir)
        if args.task_list:
            report["requested_tasks"] = args.task_names
            report["dataset"] = args.dataset
            if report["total"] != len(args.task_names):
                report["complete"] = False
                report["selection_error"] = "Scheduled task count differs from the requested list."
                report["resolved_percent"] = None
            (job_dir / "selected-tasks.txt").write_text("\n".join(args.task_names) + "\n")
    except (ValueError, OSError, KeyError) as error:
        print(str(error), file=sys.stderr)
        return result.returncode or 1
    print(json.dumps(report, indent=2))
    (args.jobs_dir / args.job_name / "vcm-result.json").write_text(
        json.dumps(report, indent=2) + "\n"
    )
    # A reward of zero is a valid benchmark failure, not a broken evaluation process.
    if batch:
        return result.returncode or (0 if report["complete"] else 1)
    return result.returncode or (
        1 if report["exception"] or report["rewards"] is None else 0
    )


if __name__ == "__main__":
    raise SystemExit(main())
