import argparse
import asyncio
import json
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harbor.environments.base import ExecResult
from harbor.models.agent.context import AgentContext
from vcm_harbor.agent import ROOT, VCMAgent, bundle_source
from vcm_harbor.run import agent_config, command_for, summarize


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
