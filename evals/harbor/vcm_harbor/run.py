"""A deliberately single-task Harbor launcher and result summarizer."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path


def agent_config(args: argparse.Namespace) -> dict:
    return {
        "agents": [
            {
                "import_path": "vcm_harbor.agent:VCMAgent",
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
            "vcm_harbor.agent:VCMAgent",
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
    ]
    if args.path:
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
    trial = json.loads(trials[0].read_text())
    vcm = trials[0].parent / "agent" / "vcm-summary.json"
    return {
        "trial": str(trials[0].parent),
        "rewards": (trial.get("verifier_result") or {}).get("rewards"),
        "exception": trial.get("exception_info"),
        "implementation": json.loads(vcm.read_text()) if vcm.exists() else None,
        "harbor_result": str(trials[0]),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument(
        "--task", help="One exact task name from the Harbor SWE-bench registry"
    )
    selection.add_argument(
        "--path", type=Path, help="One locally converted Harbor SWE-bench task"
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
        help="Print the single-task command without Docker, credentials, or API calls",
    )
    args = parser.parse_args()
    if not args.model or "/" not in args.model:
        parser.error("Set VCM_MODEL/VCM_PROVIDER or pass --model provider/model-id.")
    if args.timeout_seconds <= 0:
        parser.error("--timeout-seconds must be positive.")
    try:
        command = command_for(args)
    except ValueError as error:
        parser.error(str(error))
    if args.dry_run:
        print(shlex.join(command))
        return 0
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
        result = subprocess.run(command_for(args, config_path), check=False)
    try:
        report = summarize(args.jobs_dir / args.job_name)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return result.returncode or 1
    print(json.dumps(report, indent=2))
    (args.jobs_dir / args.job_name / "vcm-result.json").write_text(
        json.dumps(report, indent=2) + "\n"
    )
    # A reward of zero is a valid benchmark failure, not a broken evaluation process.
    return result.returncode or (
        1 if report["exception"] or report["rewards"] is None else 0
    )


if __name__ == "__main__":
    raise SystemExit(main())
