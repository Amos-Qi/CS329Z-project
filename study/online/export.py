"""Print one JSON record per study event for offline analysis (no public results endpoint)."""

import argparse
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from store import SCHEDULE


def export(path):
    with sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        starts = {}
        for row in db.execute("""
            SELECT e.token,s.arm,e.task_index,e.kind,e.at,e.data FROM events e
            JOIN sessions s ON e.token=s.token ORDER BY e.id
        """):
            index = row["task_index"]
            key = (row["token"], index)
            if row["kind"] == "started":
                starts[key] = row["at"]
            assignment = SCHEDULE[row["arm"]][index] if index is not None else None
            yield {
                "participant": row["token"][:20],
                "group": row["arm"],
                "task_number": index + 1 if index is not None else None,
                "task": assignment[0] if assignment else None,
                "workspace": ("workflow" if assignment[1] else "code")
                if assignment
                else None,
                "event": row["kind"],
                "submitted_utc": datetime.fromtimestamp(
                    row["at"] / 1000, timezone.utc
                ).isoformat(),
                "seconds_from_start": (row["at"] - starts[key]) / 1000
                if key in starts
                else None,
                "response": json.loads(row["data"]),
            }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "--database",
        type=Path,
        default=Path(__file__).resolve().parents[2]
        / "runs/survey-service/responses.sqlite3",
    )
    for event in export(p.parse_args().database):
        print(json.dumps(event, ensure_ascii=False))
