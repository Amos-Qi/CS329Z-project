"""Transactional assignment, timed tasks and timestamped survey responses."""

import json
import random
import sqlite3
import time
from contextlib import closing
from pathlib import Path

SCHEDULE = {
    "A1": [("trip-expenses", False), ("memory-wiki-updates", True)],
    "A2": [("memory-wiki-updates", True), ("trip-expenses", False)],
    "B1": [("memory-wiki-updates", False), ("trip-expenses", True)],
    "B2": [("trip-expenses", True), ("memory-wiki-updates", False)],
}
CURRENT_VERSION = 7
CONTROL_VIEWS = ["Diff", "Commands and tests"]
VISUALS = ["Run summary", "Module map", "3D workflow tree"]
WORKFLOW_VIEWS = [*VISUALS, "Steps", "Diff", "Test output", "Commands and tests"]
LEGACY_VIEWS = [
    "Steps",
    "Diff",
    "Test output",
    "Instruction versions",
    "Source code",
    "Task instructions",
    "Inputs and outputs",
    "Changes",
    "Commands and tests",
]
TITLES = {"trip-expenses": "Trip expenses", "memory-wiki-updates": "Memory wiki"}
LIMIT = 300_000


class Problem(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def require(condition, message="Please check your answers.", status=400):
    if not condition:
        raise Problem(message, status)


def words(data, key, limit=2500):
    value = data.get(key, "")
    require(isinstance(value, str) and len(value) <= limit)
    return value.strip()


def diagnosis_fields(data, visual):
    keys = ("location", "explanation", "module") if visual else ("location", "explanation")
    return {key: words(data, key) for key in keys}


def choice(data, key, options):
    value = data.get(key)
    require(value in options, "Choose an answer for each question.")
    return value


def choices(data, key, options):
    values = data.get(key)
    require(
        isinstance(values, list)
        and 0 < len(values) <= len(options)
        and all(isinstance(v, str) and v in options for v in values)
    )
    require(len(values) == len(set(values)))
    return values


def now_ms():
    return int(time.time() * 1000)


def consent_version(db, token):
    row = db.execute(
        "SELECT json_extract(data, '$.version') FROM events WHERE token=? AND kind='consent' LIMIT 1",
        (token,),
    ).fetchone()
    return row[0] if row else None


class Study:
    def __init__(self, path, clock=now_ms, *, preview=False):
        self.path = Path(path)
        self.clock = clock
        self.preview = preview
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY, arm TEXT NOT NULL, enrolled INTEGER NOT NULL, state TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY, token TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE,
                    task_index INTEGER, kind TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL,
                    request_id TEXT, UNIQUE(token, request_id)
                );
                CREATE INDEX IF NOT EXISTS events_session ON events(token,id);
            """)
        self.maintain()

    def connect(self):
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def interface_version(self, token):
        with closing(self.connect()) as db:
            return consent_version(db, token)

    def maintain(self):
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            for row in db.execute(
                "SELECT token,state FROM sessions WHERE json_extract(state,'$.stage') IN ('active','loading')"
            ).fetchall():
                s = json.loads(row["state"])
                if self.expire(db, row["token"], s, self.clock()):
                    self.write(db, row["token"], s)
            db.commit()

    def write(self, db, token, s):
        db.execute("UPDATE sessions SET state=? WHERE token=?", (json.dumps(s), token))

    def event(self, db, token, s, kind, at, data, rid=None):
        db.execute(
            "INSERT INTO events(token,task_index,kind,at,data,request_id) VALUES(?,?,?,?,?,?)",
            (
                token,
                s["index"]
                if s.get("stage") in ("brief", "loading", "active", "diagnosis", "followup")
                else None,
                kind,
                at,
                json.dumps(data),
                rid,
            ),
        )

    def expire(self, db, token, s, at):
        promoted = s["stage"] == "loading" and at >= s["readyBy"]
        if promoted:
            self.event(
                db, token, s, "started", s["readyBy"], {"loadingGraceElapsed": True}
            )
            s.update(
                stage="active", started=s["readyBy"], deadline=s["readyBy"] + LIMIT
            )
        elif s["stage"] != "active":
            return False
        if at >= s["deadline"]:
            self.event(db, token, s, "timeout", s["deadline"], s["draft"])
            version = CURRENT_VERSION if self.preview else consent_version(db, token)
            s.update(stage="diagnosis" if version >= 7 else "followup", outcome="timeout")
            return True
        return promoted

    def call(self, token, action="state", data=None):
        data = data or {}
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            at = self.clock()
            row = db.execute(
                "SELECT * FROM sessions WHERE token=?", (token,)
            ).fetchone()
            if not row:
                if action == "state":
                    return {"stage": "welcome", "now": at}
                require(action == "consent", "Please start with consent.", 409)
                version = data.get("version")
                require(
                    type(version) is int and version == CURRENT_VERSION,
                    "The questionnaire has been updated. Reload this page to start.",
                    409,
                )
                counts = dict(
                    db.execute("SELECT arm,count(*) FROM sessions GROUP BY arm")
                )
                n = min(counts.get(g, 0) for g in SCHEDULE)
                arm = random.SystemRandom().choice(
                    [g for g in SCHEDULE if counts.get(g, 0) == n]
                )
                s = {"stage": "background", "index": 0, "draft": {}}
                db.execute(
                    "INSERT INTO sessions VALUES(?,?,?,?)",
                    (token, arm, at, json.dumps(s)),
                )
                self.event(db, token, s, "consent", at, {"version": version})
            else:
                version = CURRENT_VERSION if self.preview else consent_version(db, token)
                require(version is not None, "Could not verify your questionnaire version.", 409)
                s = json.loads(row["state"])
                arm = row["arm"]
                self.expire(db, token, s, at)
                if action not in ("state", "consent"):
                    rid = words(data, "requestId", 100)
                    require(bool(rid), "Missing submission ID.")
                    if not db.execute(
                        "SELECT 1 FROM events WHERE token=? AND request_id=?",
                        (token, rid),
                    ).fetchone():
                        self.advance(db, token, s, arm, version, action, data, rid, at)
            self.write(db, token, s)
            db.commit()
            task, visual = SCHEDULE[arm][s["index"]]
            public = {**s, "now": at, "task": task, "visual": visual, "version": version}
            if s["stage"] in ("feedback", "done"):
                public["order"] = [
                    {"title": TITLES[t], "visual": v} for t, v in SCHEDULE[arm]
                ]
            return public

    def advance(self, db, token, s, arm, version, action, data, rid, at):
        stage = s["stage"]
        idx = s["index"]
        _, visual = SCHEDULE[arm][idx]
        if not visual and version >= 4:
            views = CONTROL_VIEWS
        elif version >= 5:
            views = WORKFLOW_VIEWS
        else:
            views = LEGACY_VIEWS + (VISUALS if visual else [])
        if action == "leave":
            require(stage not in ("done", "left"), "This session has ended.", 409)
            self.event(db, token, s, "leave", at, {}, rid)
            s.update(stage="left")
            return
        if action == "background" and stage == "background":
            answers = {
                k: choice(data, k, ["1", "2", "3", "4", "5"])
                for k in ("python", "debug", "ai")
            }
            # Older, already-open forms may still send an answer to the retired item.
            if "seen" in data:
                answers["seen"] = choice(
                    data, "seen", ["Neither", "Trip expenses", "Memory wiki", "Both", "Unsure"]
                )
            self.event(db, token, s, action, at, answers, rid)
            s["stage"] = "practice"
            return
        if action == "practice" and stage == "practice":
            self.event(db, token, s, action, at, {}, rid)
            s["stage"] = "brief"
            return
        if action == "feedback" and stage == "feedback":
            scored = ["1", "2", "3", "4", "5"]
            answers = {
                k: choice(data, k, scored + ["Unable to judge"])
                for k in ("ease0", "ease1")
            }
            answers.update(
                {k: choice(data, k, scored + ["Did not use"]) for k in VISUALS}
            )
            best = choices(data, "best", VISUALS + ["None helped", "Did not use any"])
            require(len(best) == 1 or all(v in VISUALS for v in best))
            answers.update(
                best=best, why=words(data, "why"), comment=words(data, "comment")
            )
            if "applications" in data:
                answers["applications"] = words(data, "applications")
            self.event(db, token, s, action, at, answers, rid)
            s["stage"] = "done"
            return
        require(data.get("index") == idx, "This task has already closed.", 409)
        if action == "open" and stage == "brief":
            self.event(db, token, s, action, at, {}, rid)
            s.update(stage="loading", readyBy=at + 10_000, draft={})
        elif action == "ready" and stage in ("loading", "active"):
            self.event(db, token, s, action, at, {}, rid)
            if stage == "loading":
                self.event(db, token, s, "started", at, {})
                s.update(stage="active", started=at, deadline=at + LIMIT)
        elif (
            stage == "active"
            and action in ("draft", "save", "finish", "unresolved", "issue")
        ) or (stage == "loading" and action == "issue"):
            answer = diagnosis_fields(data, visual)
            if action in ("save", "finish"):
                require(
                    any(answer.values()),
                    "Add your findings or choose ‘Finish without a diagnosis’.",
                )
            if action == "issue":
                answer["issue"] = words(data, "issue")
                require(answer["issue"], "Describe the technical problem.")
            self.event(db, token, s, action, at, answer, rid)
            s["draft"] = answer
            if action in ("finish", "unresolved", "issue"):
                s.update(stage="followup", outcome=action)
        elif stage == "active" and action == "view":
            self.event(
                db, token, s, action, at, {"view": choice(data, "view", views)}, rid
            )
        elif stage == "diagnosis" and action in ("post_draft", "post_diagnosis"):
            answer = diagnosis_fields(data, visual)
            unresolved = data.get("unresolved", False)
            require(isinstance(unresolved, bool))
            answer["unresolved"] = unresolved
            if action == "post_diagnosis":
                require(
                    unresolved or (answer["location"] and answer["explanation"]),
                    "Enter a code location and explanation, or select that you could not identify the cause.",
                )
            self.event(db, token, s, action, at, answer, rid)
            s["postDraft"] = answer
            if action == "post_diagnosis":
                s["stage"] = "followup"
        elif (
            stage in ("diagnosis", "followup")
            and s.get("outcome") == "timeout"
            and action in ("draft", "save", "finish", "unresolved", "issue", "view")
        ):
            # Network-delayed text is retained separately; it cannot replace the on-time diagnosis.
            if action != "view":
                answer = {
                    k: words(data, k)
                    for k in ("location", "explanation", "module", "issue")
                }
                self.event(db, token, s, "late_" + action, at, answer, rid)
        elif stage == "followup" and action == "followup":
            used = choices(data, "used", views + ["None"])
            require("None" not in used or len(used) == 1)
            lead = choice(
                data,
                "lead",
                [v for v in used if v != "None"]
                + ["No single material", "No likely location"],
            )
            self.event(db, token, s, action, at, {"used": used, "lead": lead}, rid)
            if idx == 0:
                s.clear()
                s.update(stage="brief", index=1, draft={})
            else:
                s["stage"] = "feedback"
        else:
            raise Problem("This page has changed. Reload to continue.", 409)
