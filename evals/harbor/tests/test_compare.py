"""The comparison driver's bookkeeping: what counts as tried, what was spent, and the paired score."""

import json
import tempfile
import time
import unittest
from pathlib import Path

from vcm_harbor.compare import collect, mcnemar, report, spent


def trial(job: Path, task: str, reward=None, cost=0.0, exception=None, execution=None):
    folder = job / f"{task}__abc"
    (folder / "agent").mkdir(parents=True)
    (folder / "result.json").write_text(
        json.dumps(
            {
                "task_name": task,
                "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
                "exception_info": exception,
                "reward_valid": exception is None and reward is not None,
            }
        )
    )
    if cost:
        (folder / "agent" / "vcm-summary.json").write_text(
            json.dumps(
                {
                    "status": "completed",
                    "execution": execution,
                    "usage": {"total": {"cost": cost, "tokens": {"total": 1000}}},
                }
            )
        )


class CompareBookkeeping(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.state = Path(self.temp.name) / "cmp"
        self.state.mkdir()

    def tearDown(self):
        self.temp.cleanup()

    def finished(self, name: str) -> Path:
        job = self.state.parent / f"cmp-{name}"
        job.mkdir()
        (job / "vcm-result.json").write_text("{}")
        return job

    def test_an_interrupted_job_keeps_its_valid_results_and_reruns_the_rest(self):
        job = self.state.parent / "cmp-baseline-001"
        job.mkdir()
        trial(job, "a", reward=1, cost=0.05)
        trial(job, "b", exception={"exception_type": "CancelledError"}, cost=0.02)
        data = collect(self.state)
        self.assertEqual(data["baseline"]["attempted"], {"a"})
        # what the cancelled trial spent still counts against the cap
        self.assertAlmostEqual(spent(data), 0.07)

    def test_a_finished_job_marks_its_failures_as_tried_and_a_retry_replaces_them(self):
        trial(self.finished("vcm-001"), "a", exception={"exception_type": "RuntimeError"})
        self.assertEqual(collect(self.state)["vcm"]["attempted"], {"a"})
        self.assertFalse(collect(self.state)["vcm"]["best"]["a"]["valid"])
        trial(self.finished("vcm-retry"), "a", reward=0, cost=0.1)
        best = collect(self.state)["vcm"]["best"]["a"]
        self.assertTrue(best["valid"])
        self.assertFalse(best["resolved"])

    def test_a_later_failure_does_not_replace_a_valid_result(self):
        trial(self.finished("vcm-001"), "a", reward=1, cost=0.1)
        trial(self.finished("vcm-002"), "a", exception={"exception_type": "RuntimeError"})
        self.assertTrue(collect(self.state)["vcm"]["best"]["a"]["resolved"])

    def test_the_report_pairs_only_tasks_both_agents_evaluated(self):
        base, vcm = self.finished("baseline-001"), self.finished("vcm-001")
        trial(base, "a", reward=1, cost=0.04)
        trial(base, "b", reward=0, cost=0.04)
        trial(base, "c", reward=1, cost=0.04)
        trial(vcm, "a", reward=1, cost=0.08, execution="direct")
        trial(vcm, "b", reward=1, cost=0.08, execution="modules")
        trial(vcm, "c", exception={"exception_type": "RuntimeError"})
        result = report(self.state, ["a", "b", "c", "d"], 34.0, "running", time.time())
        self.assertEqual(result["agents"]["baseline"]["resolved"], 2)
        self.assertEqual(result["agents"]["vcm"]["errors"], 1)
        self.assertEqual(result["agents"]["vcm"]["not_run"], 1)
        paired = result["paired"]
        self.assertEqual((paired["tasks"], paired["both_resolved"], paired["only_vcm"], paired["only_baseline"]), (2, 1, 1, 0))
        self.assertEqual(paired["by_vcm_execution"]["modules"], {"tasks": 1, "baseline_resolved": 0, "vcm_resolved": 1})
        self.assertAlmostEqual(result["spent_usd"], 0.28)
        self.assertTrue((self.state / "compare-result.json").exists())

    def test_mcnemar_is_exact_and_two_sided(self):
        self.assertIsNone(mcnemar(0, 0))
        self.assertEqual(mcnemar(3, 3), 1.0)
        self.assertAlmostEqual(mcnemar(0, 5), 2 * 0.5**5)


if __name__ == "__main__":
    unittest.main()
