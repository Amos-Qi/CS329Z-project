# CS329Z final report

*Visible and Controllable Modules: An Observation Panel for Coding Agents* (Huang and Wu, December 2026).

- `final_report.pdf`: the compiled paper. The main text and safety discussion are on pages 1–8; the project statements, references and appendices follow.
- `final_report.tex`, `final_report_refs.bib`, the ICLR 2025 style files and `figures/`: the complete LaTeX source. Build it here with `tectonic final_report.tex`, or upload this folder to Overleaf and select `final_report.tex` as the main document.
- `analysis/`: data and scripts behind the evaluation figures and numbers.
  - `benchmark.py` with `luna_pairs.json`: paired SWE-bench outcomes and costs, and `figures/benchmark.pdf`.
  - `plot_diagnosis.py`: `figures/diagnosis.pdf`.
  - `plot_protocol.py`: `figures/protocol.pdf`.
  - `audit_diagnosis.py`: the attribution audit of the scripted recordings.
  - `cart-checkpoints.zip`: both graded workspaces from the live cart redo.
  - `survey_timeline.py`: draws `figures/survey_timeline.pdf` from the private study export. The export is not in the repository and must never be committed.

The repository README has the commands, under [Reproduce the final report](../../README.md#reproduce-the-final-report). The screenshots were captured from revision `9b1c578` using synthetic runs only.

The paper's Reproducibility Statement links revision `9b1c578` and mentions an accompanying `reproducibility.zip`. Everything in that supplement is in this repository on `main`:
- the earlier benchmark driver: revision `763246f`, merged and run as `npm run bench:compare`;
- the per-issue Luna results: `analysis/luna_pairs.json`;
- both graded cart checkpoints: `analysis/cart-checkpoints.zip`;
- the figure scripts: `analysis/*.py`.

The commit counts in the AI-Use Disclosure (89 non-merge commits, 76 crediting Claude Code) describe history up to `103fa66`, the merge of the comparison driver, before this report was added. Check them with `git rev-list --no-merges --count 103fa66` and `git log --no-merges --format=%B 103fa66 | grep -c 'Co-Authored-By: Claude'`.
