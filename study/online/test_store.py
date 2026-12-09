import hashlib
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from server import COOKIE, ParticipantHandler
from store import CURRENT_VERSION, LIMIT, Problem, Study, VISUALS


class SurveyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.now = 100000
        self.store = Study(Path(temp.name) / "preview.sqlite3", lambda: self.now)
        self.seq = 0

    def run_action(self, action, **fields):
        self.seq += 1
        return self.store.call(
            "test", action, {"index": 0, "requestId": str(self.seq), **fields}
        )

    def begin(self):
        self.run_action("consent", version=CURRENT_VERSION)
        self.run_action("background", python="1", debug="2", ai="3")
        self.run_action("practice")
        self.run_action("open")
        return self.run_action("ready")

    def events(self, kind):
        with closing(self.store.connect()) as db:
            return db.execute(
                "SELECT at,data FROM events WHERE kind=? ORDER BY id", (kind,)
            ).fetchall()

    def test_retired_question_preserves_only_answers_actually_submitted(self):
        for token, optional in (("new", {}), ("legacy", {"seen": "Neither"})):
            self.store.call(token, "consent", {"version": CURRENT_VERSION})
            self.store.call(token, "background", {
                "requestId": "background", "python": "1", "debug": "2", "ai": "3", **optional
            })
        self.assertEqual(
            [json.loads(row["data"]).get("seen") for row in self.events("background")],
            [None, "Neither"],
        )

    def test_concurrent_enrollment_and_repeat_consent(self):
        gate = threading.Barrier(8)

        def enroll(i):
            gate.wait()
            self.store.call(str(i), "consent", {"version": CURRENT_VERSION})
            self.store.call(str(i), "consent")

        with ThreadPoolExecutor(8) as workers:
            list(workers.map(enroll, range(8)))
        with closing(self.store.connect()) as db:
            self.assertEqual(
                dict(db.execute("SELECT arm,count(*) FROM sessions GROUP BY arm")),
                dict.fromkeys(("A1", "A2", "B1", "B2"), 2),
            )

    def test_interface_version_is_fixed_at_consent(self):
        self.assertIsNone(self.store.interface_version("new"))
        with self.assertRaises(Problem):
            self.store.call("new", "consent", {"version": CURRENT_VERSION - 1})
        self.assertIsNone(self.store.interface_version("new"))
        self.store.call("new", "consent", {"version": CURRENT_VERSION})
        self.store.call("new", "consent", {"version": CURRENT_VERSION - 1})
        self.assertEqual(self.store.interface_version("new"), CURRENT_VERSION)

    def test_expiry_preserves_timestamp_and_draft(self):
        start = self.begin()
        self.now += 100
        self.run_action("draft", location="file.py", explanation="first idea")
        self.assertEqual(self.store.call("test")["deadline"], start["deadline"])
        self.now = start["deadline"]
        self.store.maintain()
        self.assertEqual(self.store.call("test")["stage"], "followup")
        self.run_action("finish", explanation="arrived late")
        timeout = self.events("timeout")
        self.assertEqual(len(timeout), 1)
        self.assertEqual(timeout[0]["at"], start["started"] + LIMIT)
        self.assertEqual(json.loads(timeout[0]["data"])["explanation"], "first idea")
        self.assertEqual(len(self.events("late_finish")), 1)

    def test_two_distinct_tasks_and_feedback(self):
        first = self.begin()
        self.now += 50
        self.run_action("save", location="first", requestId="retry")
        self.run_action("save", location="first", requestId="retry")
        self.now += 10
        self.run_action("finish", location="second", explanation="mechanism")
        nxt = self.run_action("followup", used=["Commands and tests", "Diff"], lead="Diff")
        self.assertNotEqual(nxt["task"], first["task"])
        self.assertNotEqual(nxt["visual"], first["visual"])
        with self.assertRaises(Problem):
            self.run_action("open", index=0)
        self.run_action("open", index=1)
        self.run_action("ready", index=1)
        self.run_action("unresolved", index=1)
        self.run_action("followup", index=1, used=["None"], lead="No likely location")
        self.assertEqual(
            self.run_action(
                "feedback",
                ease0="3",
                ease1="2",
                best=["None helped"],
                comment="Larger text",
                applications="Reviewing a code change",
                **dict.fromkeys(VISUALS, "Did not use"),
            )["stage"],
            "done",
        )
        self.assertEqual([r["at"] for r in self.events("save")], [100050])
        self.assertEqual([r["at"] for r in self.events("finish")], [100060])
        self.assertEqual(len(self.events("feedback")), 1)
        feedback = json.loads(self.events("feedback")[0]["data"])
        self.assertEqual(feedback["comment"], "Larger text")
        self.assertEqual(feedback["applications"], "Reviewing a code change")
        self.assertEqual(
            Study(self.store.path, lambda: self.now).call("test")["stage"], "done"
        )

    def test_loading_issue_and_timed_out_abandoned_tab(self):
        self.begin()
        self.run_action("issue", issue="viewer could not load")
        self.run_action("followup", used=["None"], lead="No likely location")
        state = self.run_action("open", index=1)
        self.now = state["readyBy"] + LIMIT + 1
        self.store.maintain()
        self.assertEqual(self.store.call("test")["outcome"], "timeout")

    def test_materials_and_feedback_follow_the_served_version_and_current_task(self):
        case = {
            "diff": "diff --git a/sample.py b/sample.py",
            "trace": ["plan"],
            "evidence": ["instructions"],
            "files": {},
            "examples": {},
        }
        for stored, preview in (
            (1, False), (2, False), (3, False), (3, True), (4, False), (4, True), (5, False)
        ):
            with self.subTest(stored=stored, preview=preview):
                study = Study(self.store.path, lambda: self.now, preview=preview)
                raw = hashlib.sha256(f"{stored}-{preview}".encode()).hexdigest()
                token = hashlib.sha256(raw.encode()).hexdigest()
                study.call(token, "consent", {"version": CURRENT_VERSION})
                with closing(study.connect()) as db:
                    db.execute("UPDATE sessions SET arm='A1' WHERE token=?", (token,))
                    # Re-create an existing enrollment as written by the old service.
                    db.execute(
                        "UPDATE events SET data=? WHERE kind='consent' AND token=?",
                        (json.dumps({"version": stored}), token),
                    )

                handler = object.__new__(ParticipantHandler)
                handler.server = SimpleNamespace(
                    study=study, preview=preview,
                    cases=dict.fromkeys(("trip-expenses", "memory-wiki-updates"), case),
                )
                handler.headers = {"Cookie": f"{COOKIE}={raw}"}
                handler.reply = Mock()

                def get(path):
                    handler.path = path
                    handler.do_GET()
                    return handler.reply.call_args.args

                def act(action, index=0, **fields):
                    self.seq += 1
                    return study.call(token, action, {"index": index, "requestId": str(self.seq), **fields})

                version = CURRENT_VERSION if preview else stored
                self.assertEqual(study.call(token)["version"], version)
                self.assertEqual(get("/api/diff")[0], 403)
                act("background", python="3", debug="3", ai="3")
                act("practice")
                act("open")
                self.assertEqual(get("/api/diff"), (200, {"diff": case["diff"]}))
                modern = version >= 4
                for path in ("/api/materials", "/api/evidence"):
                    self.assertEqual(get(path)[0], 403 if modern else 200)
                self.assertEqual(get("/api/trace")[0], 403)
                act("ready")
                act("view", view="Diff")
                if modern:
                    for name in ("Steps", "Instruction versions", "Module map"):
                        with self.assertRaises(Problem):
                            act("view", view=name)
                else:
                    act("view", view="Steps")
                act("unresolved")
                if modern:
                    with self.assertRaises(Problem):
                        act("followup", used=["Instruction versions"], lead="Instruction versions")
                used = ["Diff"] if modern else ["Steps"]
                act("followup", used=used, lead=used[0])
                act("open", index=1)
                self.assertEqual(get("/api/trace"), (200, case["trace"]))
                self.assertEqual(get("/api/evidence"), (200, case["evidence"]))
                act("ready", index=1)
                act("view", index=1, view="3D workflow tree")
                if version >= 5:
                    for name in ("Instruction versions", "Source code", "Task instructions"):
                        with self.assertRaises(Problem):
                            act("view", index=1, view=name)
                    act("view", index=1, view="Steps")
                act("unresolved", index=1)
                if version >= 5:
                    with self.assertRaises(Problem):
                        act("followup", index=1, used=["Instruction versions"], lead="Instruction versions")
                    with self.assertRaises(Problem):
                        act("followup", index=1, used=["Diff"], lead="Instruction versions")
                    selected = ["Steps", "Test output", "Diff"]
                else:
                    selected = ["Instruction versions"]
                self.assertEqual(
                    act("followup", index=1, used=selected, lead=selected[0])["stage"], "feedback"
                )


if __name__ == "__main__":
    unittest.main()
