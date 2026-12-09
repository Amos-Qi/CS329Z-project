# Final report: evaluation data and scripts

The final report, *Visible and Controllable Modules: An Observation Panel for Coding Agents* (Huang and Wu, December 2026), is still being edited. It will be added to this folder when it is final.

`analysis/` holds the data and scripts behind its evaluation:
- `benchmark.py` with `luna_pairs.json`: paired SWE-bench outcomes and costs, and `figures/benchmark.pdf`.
- `plot_diagnosis.py`: `figures/diagnosis.pdf`.
- `plot_protocol.py`: `figures/protocol.pdf`.
- `audit_diagnosis.py`: the attribution audit of the scripted recordings.
- `cart-checkpoints.zip`: both graded workspaces from the live cart redo.
- `survey_timeline.py`: draws the study-timeline figure from the private study export. The export is not in the repository and must never be committed.

The scripts write their figures to `figures/` in this folder. The commands are in the repository README, under [Reproduce the final report](../../README.md#reproduce-the-final-report).

Everything in the report's reproducibility supplement (`reproducibility.zip`) is also on `main`:
- the earlier benchmark driver: revision `763246f`, merged and run as `npm run bench:compare`;
- the per-issue Luna results: `analysis/luna_pairs.json`;
- both graded cart checkpoints: `analysis/cart-checkpoints.zip`;
- the figure scripts: `analysis/*.py`.
