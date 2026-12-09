"""Draw the ten study timelines at the report's printed width.

Rebuild using the private event export, which stays outside the paper package:

    python3 analysis/survey_timeline.py responses.jsonl figures/survey_timeline.pdf

Times are seconds from workspace load. Only the three timed answers have markers.
"""

import argparse
from collections import defaultdict
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle


HERE = Path(__file__).resolve().parent
OUTPUT = HERE.parent / "figures" / "survey_timeline.pdf"
LIMIT = 300
COLORS = {
    "Diff": "#505b64",
    "Commands and tests": "#c5cbd0",
    "3D workflow tree": "#3779b0",
    "Module map": "#df8b36",
    "Run summary": "#2b8b78",
}
TASK_NAMES = {"trip-expenses": "Trip expenses", "memory-wiki-updates": "Memory wiki"}
OUTCOME_LABELS = {
    "no_answer": "No answer",
    "left": "Left without answer",
    "correct": "Correct",
    "cache_untimed": "Cache area, untimed",
    "module_only": "Correct step only",
    "wrong_function": "Wrong function",
    "unidentified": "Could not identify",
}


# The authors graded these outcomes against the task answer keys. Marker times
# are the displayed whole-second times from the original figure.
GRADES = {
    (3, "code", "trip-expenses"): ("no_answer", None),
    (5, "code", "trip-expenses"): ("correct", 195),
    (6, "code", "memory-wiki-updates"): ("no_answer", None),
    (9, "code", "trip-expenses"): ("left", None),
    (12, "code", "memory-wiki-updates"): ("cache_untimed", None),
    (3, "workflow", "memory-wiki-updates"): ("no_answer", None),
    (5, "workflow", "memory-wiki-updates"): ("module_only", 296),
    (6, "workflow", "trip-expenses"): ("wrong_function", 279),
    (7, "workflow", "trip-expenses"): ("left", None),
    (12, "workflow", "trip-expenses"): ("unidentified", None),
}


def from_export(path):
    """Use the original consent ordering for the anonymized numbers and pairings."""
    with path.open() as source:
        events = [json.loads(line) for line in source if line.strip()]
    for event in events:
        if isinstance(event["response"], str):
            event["response"] = json.loads(event["response"])
    consents = sorted(
        (event for event in events if event["event"] == "consent"),
        key=lambda event: event["submitted_utc"],
    )
    participants = {
        event["participant"]: i for i, event in enumerate(consents, 1)
        if event["response"].get("version") in (6, 7)
    }
    groups = defaultdict(list)
    for event in events:
        person = participants.get(event["participant"])
        if person is not None and event["task"] is not None:
            groups[person, event["workspace"], event["task"]].append(event)

    started = {key for key, group in groups.items() if any(e["event"] == "started" for e in group)}
    if started != set(GRADES):
        raise ValueError("Started sessions in this export differ from those in the paper.")
    rows = []
    for (person, workspace, task), (outcome, marker) in GRADES.items():
        group = groups[person, workspace, task]
        switches = sorted(
            [e["seconds_from_start"], e["response"]["view"]]
            for e in group if e["event"] == "view"
        )
        # A missing finish was displayed to the study deadline in the original figure.
        end = next((e["seconds_from_start"] for e in group if e["event"] == "finish"), LIMIT)
        rows.append(dict(person=person, workspace=workspace, task=task,
                         outcome=outcome, marker=marker, views=switches, end=end))
    return rows


def draw(rows, output):
    # Coordinates are PDF points at the ICLR column width of 5.5 inches.
    width, height = 396, 189
    start_x, end_x = 108, 280
    def x(seconds):
        return start_x + (end_x - start_x) * seconds / LIMIT

    plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 8, "pdf.fonttype": 42})
    fig = plt.figure(figsize=(width / 72, height / 72))
    ax = fig.add_axes([0, 0, 1, 1], xlim=(0, width), ylim=(height, 0))
    ax.set_axis_off()
    ink = "#172831"
    muted = "#40515a"

    def label(left, top, words, *, size=8, weight="normal", color=ink, align="left"):
        ax.text(left, top, words, va="center", ha=align, fontsize=size, color=color, weight=weight)

    label(1, 5, "Participant", size=7.2, weight="semibold")
    label(49, 5, "Task", size=7.5, weight="semibold")
    label((start_x + end_x) / 2, 5, "Seconds since workspace opened",
          size=7.7, align="center", weight="semibold")
    label(288, 5, "Diagnosis", size=7.5, weight="semibold")

    for tick in range(0, LIMIT + 1, 60):
        label(x(tick), 17, str(tick), size=7.4, color=muted, align="center")
    for workspace, group_name, group_y in [
        ("code", "Code workspace", 17), ("workflow", "VCM workspace", 88)
    ]:
        group = [row for row in rows if row["workspace"] == workspace]
        if len(group) != 5:
            raise ValueError(f"Expected five rows in the {workspace} workspace.")
        label(1, group_y, group_name, size=8.4, weight="bold")
        first = group_y + 12
        for tick in range(0, LIMIT + 1, 60):
            ax.plot([x(tick)] * 2, [first - 5, first + 4 * 11 + 5],
                    color="#d4dce0", linewidth=.5, zorder=0)
        for index, row in enumerate(group):
            y = first + index * 11
            label(21, y, str(row["person"]), align="center")
            label(49, y, TASK_NAMES[row["task"]], size=7.7)
            for i, (start, view) in enumerate(row["views"]):
                stop = row["views"][i + 1][0] if i + 1 < len(row["views"]) else row["end"]
                if stop > start:
                    ax.add_patch(Rectangle((x(start), y - 3.5), x(stop) - x(start), 7,
                                           facecolor=COLORS[view], linewidth=0))
            answer = OUTCOME_LABELS[row["outcome"]]
            if row["marker"] is not None:
                time = row["marker"]
                ax.plot(x(time), y, marker="D", ms=4.8, color=ink,
                        markeredgecolor="white", markeredgewidth=.65, zorder=3)
                answer += f", {time} s"
            label(288, y, answer, size=8, color=ink)

    entries = [
        (0, 161, "Diff", "Code diff"), (101, 161, "Commands and tests", "Commands and tests"),
        (241, 161, "3D workflow tree", "3D workflow tree"),
        (0, 176, "Module map", "Module map"), (101, 176, "Run summary", "Run summary"),
    ]
    for left, top, key, text in entries:
        ax.add_patch(Rectangle((left + 1, top - 3.4), 10, 6.8, facecolor=COLORS[key], linewidth=0))
        label(left + 15, top, text, size=8)
    ax.plot(247, 176, marker="D", ms=4.8, color=ink, markeredgecolor="white", markeredgewidth=.65)
    label(256, 176, "Timed answer", size=8)
    output.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(output, metadata={"CreationDate": None, "ModDate": None})
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Original private responses JSONL")
    parser.add_argument("output", nargs="?", default=OUTPUT, type=Path, help="Destination PDF")
    args = parser.parse_args()
    draw(from_export(args.source), args.output)


if __name__ == "__main__":
    main()
