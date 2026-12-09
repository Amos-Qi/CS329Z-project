"""Re-run the three diagnosis fixtures and plot held-out acceptance checks."""

import argparse
import re
import subprocess
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D


TASK_NAMES = {
    "memory-wiki-updates": "Memory wiki",
    "trip-expenses": "Trip expenses",
    "photo-timeline": "Photo timeline",
}
REFERENCE = "#176b71"
SEEDED = "#9c4d28"


def evaluate(root, python):
    verifier = root / "tasks/study-tools/manage.py"
    result = subprocess.run(
        [str(python), str(verifier), "verify"],
        cwd=root, check=True, stdout=subprocess.PIPE, text=True,
    )
    print(result.stdout, end="")
    pattern = re.compile(
        r"(\S+) (seeded|reference): reward=\d+; visible 1/1; acceptance (\d+)/(\d+)"
    )
    checks = {}
    for line in result.stdout.splitlines():
        match = pattern.fullmatch(line)
        if match:
            task, arm, passed, total = match.groups()
            checks[task, arm] = (int(passed), int(total))
    expected = {(task, arm) for task in TASK_NAMES for arm in ("reference", "seeded")}
    if set(checks) != expected:
        raise ValueError("Expected three matched comparisons with passing nominal tests.")
    return checks


def plot(checks, output):
    plt.rcParams.update({"font.size": 9.5, "pdf.fonttype": 42, "font.family": "DejaVu Sans"})
    fig, ax = plt.subplots(figsize=(6.0, 2.2))
    fig.subplots_adjust(left=0.175, right=0.96, bottom=0.25, top=0.75)
    for y, task in zip((2, 1, 0), TASK_NAMES):
        seeded, total = checks[task, "seeded"]
        reference, other_total = checks[task, "reference"]
        if total != other_total or not 0 <= seeded <= total or not 0 <= reference <= total:
            raise ValueError(f"Inconsistent acceptance-test counts for {task}")
        x0, x1 = 100 * seeded / total, 100 * reference / total
        ax.plot([x0, x1], [y, y], color="#a1aaad", linewidth=1.5, zorder=2)
        for x, count, arm, marker, color in (
            (x0, seeded, "seeded", "o", SEEDED),
            (x1, reference, "reference", "D", REFERENCE),
        ):
            ax.scatter(x, y, marker=marker, s=38, color=color, zorder=3)
            side = -1 if arm == "seeded" else 1
            ax.annotate(
                f"{count}/{total}", (x, y), (7 * side, 0), textcoords="offset points",
                ha="right" if side < 0 else "left", va="center", color=color,
                fontsize=9, fontweight="semibold",
            )
    ax.set(yticks=[2, 1, 0], yticklabels=TASK_NAMES.values(), xlim=(0, 110), ylim=(-0.4, 2.4))
    ax.set_xticks([0, 25, 50, 75, 100], labels=["0", "25", "50", "75", "100"])
    ax.set_xlabel("Held-out acceptance tests passed (%)", labelpad=4)
    ax.tick_params(axis="both", length=0, pad=4)
    ax.grid(axis="x", linestyle=":", color="#c6cdd0", linewidth=0.8)
    ax.spines[["left", "right", "top", "bottom"]].set_visible(False)
    legend = [
        Line2D([], [], marker="o", color=SEEDED, linestyle="none", label="Seeded defect"),
        Line2D([], [], marker="D", color=REFERENCE, linestyle="none", label="Reference"),
    ]
    ax.legend(handles=legend, loc="lower left", bbox_to_anchor=(0, 1.06),
              ncol=2, frameon=False, borderaxespad=0, handlelength=1, columnspacing=1.5)
    output.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(output, metadata={"CreationDate": None, "ModDate": None})
    plt.close(fig)


if __name__ == "__main__":
    project = Path(__file__).resolve().parents[3]  # docs/final-report/analysis -> repository root
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=project, help="VCM repository checkout.")
    parser.add_argument("--task-python", type=Path, help="Python with the locked task dependencies.")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "figures/diagnosis.pdf")
    args = parser.parse_args()
    root = args.repo.resolve()
    task_python = args.task_python or root / "tasks/.venv/bin/python"
    plot(evaluate(root, task_python.absolute()), args.output)
