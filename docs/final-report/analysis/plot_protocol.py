"""Draw the VCM execution and intervention paths shown in the final report."""
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch

ROOT = Path(__file__).resolve().parents[1]
INK, MUTED, BLUE, BROWN = "#192932", "#425762", "#24576b", "#815036"
plt.rcParams.update({"font.family": "DejaVu Sans", "pdf.fonttype": 42})
fig, ax = plt.subplots(figsize=(7.15, 2.64))
fig.subplots_adjust(0, 0, 1, 1)
ax.set(xlim=(0, 7.15), ylim=(0, 2.64))
ax.axis("off")


def box(x, y, w, h, title, detail, fill, edge=BLUE):
    ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0.025,rounding_size=.06",
                                linewidth=0.95, edgecolor=edge, facecolor=fill))
    ax.text(x + w/2, y + h*.67, title, ha="center", va="center", fontsize=10,
            color=INK, fontweight="semibold")
    ax.text(x + w/2, y + h*.29, detail, ha="center", va="center", fontsize=8.6, color=MUTED)


def arrow(a, b, color=BLUE):
    ax.add_patch(FancyArrowPatch(a, b, arrowstyle="-|>", mutation_scale=11,
                                  color=color, linewidth=1.15, shrinkA=0, shrinkB=1))


box(.04, 1.39, 1.66, .72, "Inspect request", "Pi reads task + code", "#f0f5f7")
box(2.13, 1.39, 1.73, .72, "Assess the goal", "split or execute directly", "#f0f5f7")
box(4.43, 1.91, 2.65, .58, "Direct execution", "ordinary coding tools", "#f5f6f5")
box(4.43, .99, 2.65, .72, "Module execution", "start → tools + checks → finish", "#e2eff2")
box(.60, .06, 2.49, .67, "Developer", "inspect · revise · redo", "#fbf0e8", BROWN)
box(3.60, .06, 2.56, .67, "Event log + checkpoints", "attempts, evidence, file state", "#f5f6f5", MUTED)
arrow((1.74,1.75),(2.09,1.75))
ax.plot([3.90,4.11,4.11],[1.75,1.75,2.19],color=BLUE,lw=1.15)
arrow((4.11,2.19),(4.40,2.19))
ax.plot([4.11,4.11],[1.75,1.35],color=BLUE,lw=1.15)
arrow((4.11,1.35),(4.40,1.35))
arrow((5.83,.95),(5.83,.76))
arrow((3.56,.39),(3.13,.39),MUTED)
ax.plot([2.49,2.49,4.28],[.77,1.00,1.00],color=BROWN,lw=1.15)
arrow((4.28,1.00),(4.40,1.14),BROWN)
(ROOT / "figures").mkdir(exist_ok=True)
fig.savefig(ROOT / "figures" / "protocol.pdf", metadata={"Creator":"VCM report", "CreationDate":None,
                                                        "ModDate":None})
