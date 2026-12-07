import argparse
import asyncio
import json
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from harbor.environments.base import ExecResult
from harbor.models.agent.context import AgentContext
from vcm_harbor.agent import ROOT, PiBaselineAgent, VCMAgent, bundle_source
from vcm_harbor.run import (
    agent_config, command_for, read_task_list, summarize, summarize_all,
    validate_task_list,
)


class FakeEnvironment:
    def __init__(self):
        self.uploads = {}
        self.calls = []

    async def upload_file(self, source, target):
        self.uploads[target] = Path(source).read_bytes()

    async def exec(self, command, **kwargs):
        self.calls.append((command, kwargs))
        return ExecResult(return_code=0, stdout="", stderr="")

    async def download_file(self, source, target):
        Path(target).write_text(json.dumps({"status": "completed", "modules": 3}))


class IntegrationTest(unittest.TestCase):
    def test_bundle_contains_runtime_but_no_credentials_or_verifiers(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "source.tgz"
            digest = bundle_source(ROOT, path)
            self.assertEqual(len(digest), 64)
            with tarfile.open(path) as archive:
                names = archive.getnames()
            self.assertIn("packages/server/src/benchmark-cli.ts", names)
            self.assertIn("packages/extension/src/plan-tree.ts", names)
            self.assertFalse(
                any(
                    ".env" in name
                    or "/test/" in name
                    or name.startswith(("tasks/", "runs/", "evals/"))
                    for name in names
                )
            )

    def test_job_config_is_accepted_by_the_pinned_harbor_schema(self):
        from harbor.models.job.config import JobConfig

        args = argparse.Namespace(model="openrouter/vendor/model", timeout_seconds=1800)
        config = JobConfig.model_validate(agent_config(args))
        self.assertEqual(config.agents[0].import_path, "vcm_harbor.agent:VCMAgent")
        self.assertEqual(config.agents[0].override_timeout_sec, 1920)
        self.assertFalse(config.verifier.disable)

    def test_one_exact_task_and_one_attempt(self):
        args = argparse.Namespace(
            model="openrouter/model",
            jobs_dir=Path("runs/harbor"),
            job_name="one",
            timeout_seconds=1800,
            path=None,
            task="django__django-11099",
            dataset="swebench-verified",
        )
        command = command_for(args)
        for flag in ("--n-concurrent", "--n-attempts", "--n-tasks"):
            self.assertEqual(command[command.index(flag) + 1], "1")
        self.assertEqual(command[command.index("--max-retries") + 1], "0")
        args.task = "django*"
        with self.assertRaises(ValueError):
            command_for(args)

    def test_local_dataset_directory_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            args = argparse.Namespace(
                model="openrouter/model",
                jobs_dir=Path(temp),
                job_name="one",
                timeout_seconds=1800,
                path=Path(temp),
                task=None,
            )
            with self.assertRaises(ValueError):
                command_for(args)

    def test_all_tasks_removes_selection_limits_but_keeps_one_attempt(self):
        args = argparse.Namespace(
            model="openrouter/model", jobs_dir=Path("runs/harbor"),
            job_name="full", timeout_seconds=1800, all_tasks=True,
            path=None, task=None, dataset="swebench-verified@head",
        )
        command = command_for(args)
        self.assertNotIn("--include-task-name", command)
        self.assertNotIn("--n-tasks", command)
        self.assertEqual(command[command.index("--dataset") + 1], args.dataset)
        for flag in ("--n-concurrent", "--n-attempts"):
            self.assertEqual(command[command.index(flag) + 1], "1")
        self.assertEqual(command[command.index("--max-retries") + 1], "0")

    def test_task_list_selects_every_exact_name_for_either_agent(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "tasks.txt"
            path.write_text("\ufeff# Selected tasks\n\npytest-dev__pytest-5787\n"
                            "sphinx-doc__sphinx-9258 # comment\n")
            names = read_task_list(path)
            self.assertEqual(names, ["pytest-dev__pytest-5787", "sphinx-doc__sphinx-9258"])
            args = argparse.Namespace(
                model="openrouter/model", jobs_dir=Path(temp), job_name="list",
                timeout_seconds=1800, task_list=path, path=None, task=None,
                dataset="swebench-verified", agent="vcm",
            )
            for agent in ("vcm", "baseline"):
                args.agent = agent
                command = command_for(args)
                selected = [command[i + 1] for i, flag in enumerate(command)
                            if flag == "--include-task-name"]
                self.assertEqual(selected, names)
                self.assertNotIn("--n-tasks", command)
                self.assertIn("--dataset", command)

    def test_task_list_rejects_empty_duplicate_and_nonexact_names(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "tasks.txt"
            for content in ("# nothing\n", "task\ntask\n", "task*\n", "one two\n", "../task\n"):
                with self.subTest(content=content):
                    path.write_text(content)
                    with self.assertRaises(ValueError):
                        read_task_list(path)

    def test_unknown_task_is_rejected_even_if_other_names_match(self):
        client = SimpleNamespace(get_dataset_metadata=AsyncMock(return_value=SimpleNamespace(
            task_ids=[SimpleNamespace(get_name=lambda: "known-task")],
        )))
        with patch("harbor.registry.client.RegistryClientFactory.create", return_value=client):
            asyncio.run(validate_task_list("swebench-verified", ["known-task"]))
            with self.assertRaisesRegex(ValueError, "unknown-task"):
                asyncio.run(validate_task_list("swebench-verified", ["known-task", "unknown-task"]))

    def test_curated_list_preserves_pilot_and_adds_190_distinct_tasks(self):
        path = ROOT / "evals/harbor/task-lists/planning-10.txt"
        names = read_task_list(path)
        self.assertEqual(len(names), 200)
        self.assertEqual(names[:10], [
            "scikit-learn__scikit-learn-25102",
            "scikit-learn__scikit-learn-25747",
            "scikit-learn__scikit-learn-26323",
            "pytest-dev__pytest-5787",
            "pytest-dev__pytest-10356",
            "sphinx-doc__sphinx-8548",
            "sphinx-doc__sphinx-11510",
            "sphinx-doc__sphinx-9461",
            "pydata__xarray-7233",
            "pydata__xarray-4687",
        ])
        metadata = json.loads(path.with_name("planning-200-metadata.json").read_text())
        self.assertEqual([task["name"] for task in metadata["tasks"]], names)
        self.assertEqual(sum(task["original_pilot"] for task in metadata["tasks"]), 10)
        self.assertNotIn("sphinx-doc__sphinx-8035", names)

    def test_baseline_uses_distinct_agent_and_identical_execution_settings(self):
        args = argparse.Namespace(
            model="openrouter/model", jobs_dir=Path("runs/harbor"),
            job_name="baseline", timeout_seconds=1800, all_tasks=True,
            path=None, task=None, dataset="swebench-verified", agent="baseline",
            thinking="low",
        )
        command = command_for(args)
        self.assertIn("vcm_harbor.agent:PiBaselineAgent", command)
        self.assertIn("thinking=low", command)
        self.assertEqual(agent_config(args)["agents"][0]["import_path"],
                         "vcm_harbor.agent:PiBaselineAgent")
        self.assertEqual(PiBaselineAgent.name(), "pi-baseline")

        async def exercise():
            with tempfile.TemporaryDirectory() as temp:
                env = FakeEnvironment()
                agent = PiBaselineAgent(
                    logs_dir=Path(temp), model_name="openrouter/model", thinking="low",
                )
                context = AgentContext()
                with patch.dict(os.environ, {"OPENROUTER_API_KEY": "test-only-secret"}):
                    await agent.run("Same original instruction\n", env, context)
                command, _ = env.calls[-1]
                self.assertIn("--agent baseline", command)
                self.assertIn("--thinking low", command)
                self.assertIn("baseline", context.metadata)
                self.assertEqual(env.uploads["/tmp/vcm-instruction.md"],
                                 b"Same original instruction\n")
        asyncio.run(exercise())

    def test_full_score_includes_errors_and_missing_trials_in_denominator(self):
        with tempfile.TemporaryDirectory() as temp:
            job = Path(temp)
            (job / "result.json").write_text(json.dumps({
                "n_total_trials": 4, "finished_at": "2026-12-07T00:00:00",
            }))
            for name, reward, error in [
                ("pass", 1, None), ("fail", 0, None),
                ("error", None, {"exception_type": "SetupError"}),
            ]:
                trial = job / name
                trial.mkdir()
                (trial / "result.json").write_text(json.dumps({
                    "verifier_result": {"rewards": {"reward": reward}},
                    "exception_info": error,
                }))
            report = summarize_all(job)
            self.assertEqual(report["total"], 4)
            self.assertEqual(report["evaluated"], 2)
            self.assertEqual(report["resolved"], 1)
            self.assertEqual(report["unresolved"], 1)
            self.assertEqual(report["errors"], 1)
            self.assertEqual(report["missing"], 1)
            self.assertEqual(report["resolved_percent"], 25)
            self.assertFalse(report["complete"])

    def test_full_evaluation_is_complete_even_when_a_task_is_unresolved(self):
        with tempfile.TemporaryDirectory() as temp:
            job = Path(temp)
            (job / "result.json").write_text(json.dumps({
                "n_total_trials": 1, "finished_at": "2026-12-07T00:00:00",
            }))
            trial = job / "fail"
            trial.mkdir()
            result = {"verifier_result": {"rewards": {"reward": 0}}}
            (trial / "result.json").write_text(json.dumps(result))
            report = summarize_all(job)
            self.assertTrue(report["complete"])
            self.assertEqual(report["resolved_percent"], 0)
            result["reward_valid"] = False
            (trial / "result.json").write_text(json.dumps(result))
            self.assertFalse(summarize_all(job)["complete"])

    def test_instruction_and_credentials_are_passed_separately(self):
        async def exercise():
            with tempfile.TemporaryDirectory() as temp:
                env = FakeEnvironment()
                agent = VCMAgent(
                    logs_dir=Path(temp), model_name="openrouter/vendor/model"
                )
                context = AgentContext()
                instruction = (
                    "Fix this bug.\nKeep 'quotes' and $(shell text) literally.\n"
                )
                with patch.dict(os.environ, {"OPENROUTER_API_KEY": "test-only-secret"}):
                    await agent.run(instruction, env, context)
                self.assertEqual(
                    env.uploads["/tmp/vcm-instruction.md"].decode(), instruction
                )
                command, kwargs = env.calls[-1]
                self.assertNotIn(instruction, command)
                self.assertNotIn("test-only-secret", command)
                self.assertEqual(
                    kwargs["env"], {"OPENROUTER_API_KEY": "test-only-secret"}
                )
                self.assertEqual(kwargs["cwd"], "/testbed")
                self.assertEqual(context.metadata["vcm"]["modules"], 3)

        asyncio.run(exercise())

    def test_reward_and_implementation_status_remain_distinct(self):
        with tempfile.TemporaryDirectory() as temp:
            job = Path(temp)
            trial = job / "trial"
            (trial / "agent").mkdir(parents=True)
            (trial / "result.json").write_text(
                json.dumps(
                    {
                        "verifier_result": {"rewards": {"reward": 0}},
                        "exception_info": None,
                    }
                )
            )
            (trial / "agent/vcm-summary.json").write_text(
                json.dumps({"status": "completed"})
            )
            result = summarize(job)
            self.assertEqual(result["rewards"], {"reward": 0})
            self.assertEqual(result["implementation"]["status"], "completed")
            (job / "unexpected").mkdir()
            (job / "unexpected/result.json").write_text("{}")
            with self.assertRaises(ValueError):
                summarize(job)


if __name__ == "__main__":
    unittest.main()
