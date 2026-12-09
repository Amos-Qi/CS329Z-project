"""Rebuild the benchmark figure and statistics from the two paired evaluation records.

Run from any directory with Python 3.10+ and matplotlib installed. --refresh-luna
recreates the compact data export when the original Harbor run directories exist.
"""

import argparse
from collections import Counter, defaultdict
import hashlib
import json
from math import comb
from pathlib import Path
import re
from statistics import mean, median


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]  # docs/final-report/analysis -> repository root
HARBOR = ROOT / "runs" / "harbor"
LUNA_EXPORT = HERE / "luna_pairs.json"
SONNET_RECORD = ROOT / "swebench-baseline-vcm-comparison.md"
AGENTS = ("baseline", "vcm")


def refresh_luna():
    """Select the original comparison's final valid record per task and agent."""
    comparison_path = HARBOR / "luna-200" / "compare-result.json"
    comparison = json.loads(comparison_path.read_text())
    if comparison["status"] != "complete":
        raise ValueError("Expected the completed Luna comparison.")
    records = {}
    for task, pair in sorted(comparison["tasks"].items()):
        records[task] = {}
        for agent in AGENTS:
            selected = pair[agent]
            (result_path,) = (HARBOR / selected["job"]).glob(f"{task}__*/result.json")
            trial = json.loads(result_path.read_text())
            reward = trial["verifier_result"]["rewards"]["reward"]
            if (trial["exception_info"] or trial["reward_valid"] is False
                    or trial["task_name"] != task or reward not in (0, 1)
                    or not selected["valid"] or bool(reward) != selected["resolved"]):
                raise ValueError(f"Invalid selected trial at {result_path}")
            summary = trial["agent_result"]["metadata"][agent]
            usage = summary["usage"]
            verifier = json.loads((result_path.parent / "verifier" / "report.json").read_text())[task]
            if verifier["resolved"] != bool(reward):
                raise ValueError(f"Verifier disagrees with Harbor at {result_path}")
            tests = verifier["tests_status"]
            records[task][agent] = {
                "pass": bool(reward),
                "route": summary["execution"],
                "status": summary["status"],
                "modules": summary["modules"],
                "completed": summary["completedModules"],
                "cost": usage["total"]["cost"],
                "tokens": usage["total"]["tokens"]["total"],
                "planning_cost": usage["planning"]["cost"],
                "planning_calls": usage["planning"]["calls"],
                "seconds": summary["wallSeconds"],
                "failed_repair_tests": len(tests["FAIL_TO_PASS"]["failure"]),
                "failed_regression_tests": len(tests["PASS_TO_PASS"]["failure"]),
            }
    export = {
        "source": str(comparison_path.relative_to(ROOT)),
        "source_sha256": hashlib.sha256(comparison_path.read_bytes()).hexdigest(),
        "model": "openrouter/openai/gpt-6-luna",
        "snapshot_utc": comparison["updated"],
        "pairs": records,
    }
    LUNA_EXPORT.write_text(json.dumps(export, indent=2) + "\n")


def read_sonnet():
    """Read the frozen task rows, which record costs in USD to four decimals."""
    document = SONNET_RECORD.read_text()
    table = document.split("## 8. Complete paired-task results\n", 1)[1].split("\n## 9.", 1)[0]
    rows = {}
    for line in table.splitlines():
        if not line.startswith("| `"):
            continue
        task, base, vcm, route, modules, base_cost, vcm_cost = [
            cell.strip() for cell in line.strip("|").split("|")
        ]
        completed, planned = map(int, modules.split("/"))
        task = task.strip("`")
        if task in rows:
            raise ValueError(f"Duplicate Sonnet task {task}")
        pair = {}
        for agent, outcome, cost in zip(AGENTS, (base, vcm), (base_cost, vcm_cost)):
            match = re.fullmatch(r"\[(Pass|Fail)\]\([^)]+\)", outcome)
            if not match:
                raise ValueError(f"Unrecognized outcome for {agent} on {task}: {outcome}")
            pair[agent] = {"pass": match[1] == "Pass", "cost": float(cost.removeprefix("$"))}
        pair["vcm"].update(route=route, modules=planned, completed=completed)
        rows[task] = pair
    return rows


def outcomes(rows):
    counts = Counter((p["baseline"]["pass"], p["vcm"]["pass"]) for p in rows.values())
    base_only, vcm_only = counts[True, False], counts[False, True]
    n = base_only + vcm_only
    p_value = min(1, 2 * sum(comb(n, i) for i in range(min(base_only, vcm_only) + 1)) / 2**n)
    return {"both": counts[True, True], "Pi_only": base_only, "VCM_only": vcm_only,
            "neither": counts[False, False], "exact_p": p_value}


def paired_bootstrap_interval(rows):
    """Exact 2.5% and 97.5% quantiles of the empirical task-pair bootstrap.

    A bootstrap sample of n tasks draws n independent values from the observed
    differences {-1, 0, 1}. Convolve their distribution to obtain the two
    percentiles without simulation error. Results are in percentage points.
    """
    n = len(rows)
    counts = Counter(int(p["vcm"]["pass"]) - int(p["baseline"]["pass"]) for p in rows.values())
    masses = {value: count / n for value, count in counts.items()}
    distribution = {0: 1.0}
    for _ in range(n):
        updated = defaultdict(float)
        for total, probability in distribution.items():
            for value, chance in masses.items():
                updated[total + value] += probability * chance
        distribution = updated
    quantiles = []
    cumulative = 0.0
    for total, mass in sorted(distribution.items()):
        previous = cumulative
        cumulative += mass
        for threshold in (0.025, 0.975):
            if previous < threshold <= cumulative:
                quantiles.append(100 * total / n)
    return quantiles


def describe(name, rows):
    print(f"\n{name}: {len(rows)} pairs {outcomes(rows)}")
    print("  percentile 95% paired task-bootstrap interval (VCM minus Pi, pp)",
          [round(v, 3) for v in paired_bootstrap_interval(rows)])
    for agent in AGENTS:
        data = [p[agent] for p in rows.values()]
        print(agent, "passes", sum(r["pass"] for r in data),
              "recorded USD", round(sum(r["cost"] for r in data), 4))
        if "seconds" in data[0]:
            print("  mean seconds", round(mean(r["seconds"] for r in data), 2),
                  "tokens", sum(r["tokens"] for r in data), "planning calls",
                  sum(r["planning_calls"] for r in data), "planning USD",
                  round(sum(r["planning_cost"] for r in data), 4))
            failures = Counter((bool(r["failed_repair_tests"]), bool(r["failed_regression_tests"]))
                               for r in data if not r["pass"])
            print("  failures (repair only, regression only, both, unclassified)",
                  [failures[k] for k in [(True, False), (False, True), (True, True), (False, False)]])
    for route, pairs in (("direct", [p for p in rows.values() if p["vcm"]["route"] == "direct"]),
                         ("split", [p for p in rows.values() if p["vcm"]["route"] == "modules"]),
                         ("all", list(rows.values()))):
        totals = [sum(p[a]["cost"] for p in pairs) for a in AGENTS]
        line = (f"  {route}: route total USD Pi {totals[0]:.4f}, VCM {totals[1]:.4f}, "
                f"cost ratio {totals[1] / totals[0]:.2f}")
        if "planning_cost" in pairs[0]["vcm"]:
            planning = sum(p["vcm"]["planning_cost"] for p in pairs)
            line += f", planning {100 * planning / totals[1]:.1f}% of VCM cost"
        print(line)
    for route in ("direct", "modules"):
        pairs = [p for p in rows.values() if p["vcm"]["route"] == route]
        ratios = [p["vcm"]["cost"] / p["baseline"]["cost"] for p in pairs]
        only = outcomes(dict(enumerate(pairs)))
        print(f"  {route}: {len(pairs)} tasks, passes Pi/VCM",
              [sum(p[a]["pass"] for p in pairs) for a in AGENTS],
              "Pi/VCM only", [only["Pi_only"], only["VCM_only"]],
              "completed/planned modules", [sum(p["vcm"][k] for p in pairs) for k in ("completed", "modules")],
              "median cost ratio", round(median(ratios), 2),
              "VCM more expensive", sum(v > 1 for v in ratios))


def plot(luna, sonnet):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.ticker import FixedLocator, NullLocator

    with plt.rc_context({"font.size": 8, "pdf.fonttype": 42, "font.family": "DejaVu Sans",
                         "axes.spines.right": False, "axes.spines.top": False,
                         "axes.linewidth": 0.65, "xtick.major.width": 0.6, "ytick.major.width": 0.6}):
        fig, axes = plt.subplots(1, 2, figsize=(5.45, 2.2), sharex=True, sharey=True)
        for ax, (name, rows) in zip(axes, [("GPT-6-Luna", luna), ("Claude Sonnet 5.5", sonnet)]):
            ax.axvline(1, color="#4f5559", linewidth=0.8, linestyle=":")
            for route, label, color, style in [("direct", "Direct", "#176b71", "-"),
                                               ("modules", "Split", "#9c4d28", "--")]:
                ratios = sorted(p["vcm"]["cost"] / p["baseline"]["cost"]
                                for p in rows.values() if p["vcm"]["route"] == route)
                cumulative = [100 * i / len(ratios) for i in range(1, len(ratios) + 1)]
                ax.step([0.75, *ratios, 34], [0, *cumulative, 100], where="post",
                        color=color, linestyle=style, linewidth=1.55, label=f"{label} (n={len(ratios)})")
            ax.set_title(name, fontsize=9, weight="bold", loc="left", pad=5)
            ax.set_xscale("log", base=2)
            ax.set_xlim(0.75, 34)
            ax.set_ylim(-2, 104)
            ticks = [1, 2, 4, 8, 16, 32]
            ax.xaxis.set_major_locator(FixedLocator(ticks))
            ax.xaxis.set_minor_locator(NullLocator())
            ax.set_xticklabels([str(i) for i in ticks])
            ax.set_yticks([0, 25, 50, 75, 100])
            ax.grid(axis="y", linewidth=0.5, color="#d9dde0", zorder=0)
            ax.tick_params(length=2.7, pad=2.5)
            ax.legend(loc="lower right", frameon=False, fontsize=7.1,
                      handlelength=1.65, handletextpad=0.45, labelspacing=0.35)
        axes[0].set_ylabel("Cumulative share of tasks (%)")
        fig.subplots_adjust(left=0.101, bottom=0.23, right=0.99, top=0.89, wspace=0.12)
        fig.text(0.545, 0.045, "Recorded task cost ratio (VCM / Pi, log scale)", ha="center")
        target = HERE.parent / "figures" / "benchmark.pdf"
        target.parent.mkdir(exist_ok=True)
        fig.savefig(target, metadata={"CreationDate": None, "ModDate": None})
        plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--refresh-luna", action="store_true")
    parser.add_argument("--write-sonnet-list", type=Path, metavar="PATH",
                        help="Write the 101 archived Sonnet task names, one per line, to PATH.")
    args = parser.parse_args()
    if args.refresh_luna:
        refresh_luna()
    luna = json.loads(LUNA_EXPORT.read_text())["pairs"]
    sonnet = read_sonnet()
    if len(luna) != 200 or len(sonnet) != 101 or not sonnet.keys() <= luna.keys():
        raise ValueError("The snapshots must contain the original 200 and 101 overlapping task IDs.")
    if args.write_sonnet_list:
        args.write_sonnet_list.write_text("\n".join(sorted(sonnet)) + "\n")
    describe("GPT-6-Luna", luna)
    describe("Claude Sonnet 5.5 (rounded row prices)", sonnet)
    print("\nSonnet resource totals recorded from the unrounded trials (Pi, VCM):")
    summary = SONNET_RECORD.read_text().split("## 5. Cost, tokens, and implementation time", 1)[1]
    for row in summary.split("## 6.", 1)[0].splitlines():
        if row.startswith("| ") and not row.startswith(("| Metric", "| ---")):
            print("  " + ", ".join(cell.strip() for cell in row.strip("|").split("|")))
    print("Luna on the 101 common IDs:", outcomes({k: luna[k] for k in sonnet}))
    plot(luna, sonnet)
