# Visible and Controllable Modules for Human Oversight of Coding Agents

CS329Z project by Alexia Huang & Qi Wu. A single [pi](https://github.com/earendil-works/pi) coding agent
organizes its work into **modules** (task-specific subgoals) that a developer can inspect, pause, edit
and revise. We compare a modular interface against a conventional chronological log.

- **Final report** (December 2026): [docs/final-report/final_report.pdf](docs/final-report/final_report.pdf); LaTeX source, figures and analysis scripts in [docs/final-report/](docs/final-report/). [Reproduce it](#reproduce-the-final-report).
- **Proposal:** [docs/proposal.pdf](docs/proposal.pdf)
- **Refined design** (architecture, data model, protocol, evaluation, open questions): [docs/design.md](docs/design.md)
- **Midway milestone plan:** [docs/milestone.md](docs/milestone.md)
- **Panel design** (clickable mockup; open it in a browser): [design/mockups/panel.html](design/mockups/panel.html)

The panel is **wired to pi end to end**: a live run (OpenRouter model or the scripted demo agent) streams
its trace into the modular view and the log view, and every intervention in the mockup works against the
real session (pause at the next boundary, continue, change a module first, correct the running module, note
to the agent, redo from a module with rewind, stop), plus replay of recorded runs.

## Layout

```
packages/
  protocol/    Trace schema (TraceEvent), module data model, shared reducer reduceTrace()   [TS]
  extension/   pi extension: plan_modules / start_module / finish_module tools + capture hooks [TS]
  server/      Node host: runs pi sessions (SDK) on tasks, HTTP + WebSocket API              [TS]
  web/         React UI: modular view (treatment) and log view (baseline)                     [TS]
tasks/         Python task suite: repo, prompt, hidden tests, seeded-failure variants; grade.py
analysis/      Trace and study analysis (Python)
study/         Study protocol, probes, rubrics, consent
docs/          Proposal, design, milestone plan
design/        Panel mockups (design/mockups/panel.html is the chosen design)
runs/          Agent runs: workspace, trace.jsonl, pi session (git-ignored)
```

How the pieces connect: the server creates a pi `AgentSession` with the modules extension loaded inline.
The extension reports everything as `TraceEvent`s through a `ModulesHost`; the server appends them to
`runs/<id>/trace.jsonl` and streams them to the UI over `/ws`. Both UI views derive their state from the
same `reduceTrace()` and the same derivations in `packages/protocol/src/derive.ts` (statuses, flags,
boundaries), which keeps the comparison fair (design §6.3). The UI turns that state into a view model
(`packages/web/src/model/panel.ts`) that mirrors the mockup's data, so the components port it 1:1.

## Setup

Requirements: Node ≥ 22.19, [uv](https://docs.astral.sh/uv/), git.

```bash
npm install
```

```bash
uv sync --project tasks
```

```bash
cp .env.example .env
```

Then put your `OPENROUTER_API_KEY` in `.env` and pick `VCM_MODEL`.
`uv sync` creates `tasks/.venv`; the server puts it on the agent's `PATH` so it can run `pytest`.

## Commands

| Command                                              | What it does                                                        |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| `npm run dev`                                        | Server on :8787 and UI on http://localhost:5173                     |
| `npm test`                                           | Offline tests (pi's scripted faux model; no API key, no cost)       |
| `npm run record -- [--variant <id>] [--model <id>]`  | Record one live run headless; prints compliance, flags, cost, grade |
| `npm run demo:record [-- --variant misleading-doc]`  | Same with the scripted demo agent (no API key)                      |
| `npm run typecheck`                                  | Type-check every package                                            |
| `npm run check`                                      | Lint/format check (Biome) + typecheck                               |
| `npm run format`                                     | Apply Biome formatting                                              |
| `npm run grade -- tasks/<task> runs/<run>/workspace` | Hidden + visible tests on a finished workspace                      |

To try the extension in the stock pi CLI without the server, run `pi -e packages/extension/src/cli.ts`
inside a task repo. The trace is written to `.vcm/trace.jsonl`.

## Running a demo

`npm run dev`, open http://localhost:5173, pick the task, a variant (`misleading-doc` plants the seeded
error), the agent and "Pause after plan", then Start. The **scripted agent** needs no API key and is paced
for a live demo. It is a small policy over the conversation, so it reacts to the controls: with
`misleading-doc` it truncates cents in M3 and claims done without a passing test (1 flag); a redo of M3, a
"Change M3 first" or a correction that asks for rounding half up fixes it, and the grade turns to PASS. The
harness bar at the bottom (researcher chrome, not part of either condition) switches Modules / Log / Raw,
the theme, and scrubs any run for replay. `?view=log&study=1` fixes the condition for a participant;
study mode is described in [study/README.md](study/README.md#study-mode).

For a live run with a real model, pick `snake-game` (a browser Snake game with a small Node.js server,
built from a near-empty repo) and the configured OpenRouter model; it needs `OPENROUTER_API_KEY` in `.env`.
With a key set, it is the default task on the Home page.

## Try module planning with your own prompt

The model first assesses the request: simple requests needing 0–2 ordinary tool calls run directly;
complex requests become modules. Each module should deliver one clear, verifiable subgoal. Several
reads, edits and tests can belong to that same subgoal. This judgment uses the configured model,
so use the **model** agent when testing your prompt; the scripted demo uses a fixed plan.

1. Make a separate development task, starting with the near-empty Snake workspace:

   ```bash
   cp -R tasks/snake-game tasks/prompt-check
   ```

2. Edit `tasks/prompt-check/task.yaml`: set `id: prompt-check`, choose a `title`, replace the
   entire `prompt: |` block with your own request, and remove the Snake-specific `notes`.
   Keep `source.path: repo`, or point it at a local project you want the agent to work on.
   Set `test_command` to the appropriate verification command for that project. The server copies
   this source into a fresh run workspace. For a JavaScript project, keep a `package.json` in the
   source so npm commands do not fall through to the harness's scripts.

3. Set `OPENROUTER_API_KEY` and `VCM_MODEL` in `.env`, then run:

   ```bash
   npm run dev
   ```

4. Open http://localhost:5173 (refresh if you just added the task), select your task and the
   configured **model** agent, enable **Pause after plan**, and start a new run. Inspect the
   plan overview: each module's title, purpose, instructions, outputs, dependencies and validation
   should describe one outcome. Stop the run after inspection, or continue to test execution.
   The pause occurs after the first plan, before any module starts; up to two orientation calls
   may already have run. A simple request should finish directly without creating a plan or pausing.

For example, try “Build a browser to-do app that can add, complete and delete tasks, remembers
tasks after reload, and has automated tests.” Look for separate, specific outcomes such as
“Add a task”, “Complete a task”, “Delete a task”, and “Persist tasks across reloads”, with focused
validation for each. Avoid modules such as “Implement the whole app”. The model may choose
different boundaries depending on the source project.

Each run records plans in `runs/<run-id>/trace.jsonl` as `plan_version` events, so you can compare
repeated runs or prompt revisions. To test the simple route, try “What is 17 × 23? Answer only.”
Offline `npm test` checks runtime behavior with scripted responses; it does not evaluate a real
model's choice of subgoals. Live model runs use your configured API account.

## Building a plan tree in code

`packages/extension/src/plan-tree.ts` exports `AgentPlanTreeNode` and `buildAgentPlanTree`.
The root is the user's request. A FIFO queue assesses every node: split nodes enqueue their
children; unsplittable nodes become leaves. Reaching a leaf continues the queue rather than
returning early. The returned tree contains only assessed nodes, and `tree.getLeaves()` returns
the smallest modules. Nodes include `goal`, `description`, `input`, `output`, `id`, `parentId`,
`depth`, `children`, and `status`, and can be serialized with `JSON.stringify(tree)`.

Supply an asynchronous model callback that sends the provided `prompt` to your model and
returns its parsed JSON decision. The prompt shares `PLAN_TREE_RULES` with `MODULE_PROTOCOL`:

- Leaf: `{ "splittable": false }`.
- Branch: `{ "splittable": true, "children": [...] }`, with at least two smaller subgoals.
  Each child has `goal` and `description` strings and `input` and `output` arrays of strings.

Call `buildAgentPlanTree(userRequest, decompose, { maxDepth: 8, maxNodes: 200, signal })`.
The callback receives the current node, ancestor context, decision prompt, and abort signal.
Malformed decisions, repeated ancestor/sibling goals, and limit violations fail explicitly;
limits never turn unfinished goals into leaves.

Live planning now calls this builder automatically inside `plan_modules({ goal, rationale })`.
Each queued goal is assessed through the session's configured model until all leaves are
unsplittable. Optional `modules`/`tree` arguments seed a draft; their leaves are still assessed,
so a flat draft cannot bypass recursive refinement. `live-plan.ts` maps completed leaves into
the existing execution store, preserves dependencies and orders prerequisites before consumers.
Parents are grouping goals; only leaves are executable. There is no seven-leaf cap on the
completed tree (the builder's size and depth limits still apply).

The plan is recorded and the review boundary reached only after the full tree is ready.
Continue resumes implementation through the executable leaves. After planning, work tools require
an active module by default, including shell commands. A model response ending while leaves are
unfinished reports an error instead of successful completion. Generated files live in that run's
`runs/<run-id>/workspace/` directory.
The first UI container shows the request root and its direct children (`M1`, `M2`, …).
Click any node to show its details and **Change** control in the detail card. Expand its
**Submodules** section to browse deeper goals as nested folders. Folder arrows expand or collapse
children; clicking a goal selects it while keeping its branch visible. Ancestor buttons return to
the root or a parent. The overview always stays at root and depth one.
The top relation bar shows only root-level subgoals
(`M1`, `M2`, …), with descendant progress and cross-parent dependencies summarized there.
Older flat traces remain visible beneath the original request. Leaf rows keep selection controls.
Tree edges describe decomposition; `dependsOn` separately describes prerequisites. Execution
remains sequential. Node assessments make additional model requests; their usage is not yet
included in pi's execution-session statistics.

Use the **3D workflow tree** toggle under the relation bar, at its start, to explore every depth
with [`3d-force-graph`](https://github.com/vasturiano/3d-force-graph). The tree reads top-down, each
goal with its id beside it (under it when the pane is too narrow) and its status as the panel's glyph
shape and colour (the key under the canvas names them); the caption under the canvas describes the
hovered or selected goal. Drag to rotate (two fingers on a touch screen), scroll or pinch to zoom, and
select a node to select its goal (focus stays where it was). On
a wide screen the graph opens in a right-hand split pane; drag the vertical divider to resize it, or
focus the divider and use Left/Right arrows (Shift for larger steps, Home/End for the limits).
Double-click the divider to reset its width. The chosen width is retained when reopening the graph, and
the cards beside it follow the column's width. On narrow or short screens the graph opens in the page
under the toggle. Press the toggle again, or Esc in the pane, to close it. **Show dependencies** adds
dashed, curved prerequisite links; **Fit tree** resets the framing, and **Freeze layout** keeps the
goals already shown where they are as the plan changes. The renderer loads when opened and is disposed
when closed. The plan and folder
controls remain available for keyboard navigation and when WebGL is unavailable. Study mode does not
offer the 3D view.

In a live run, select the root, a parent, or a leaf and use **Change** in its detail card to edit its
goal, description, inputs, and outputs. Saving reviews related contracts, rebuilds changed subtrees,
and rewires prerequisites and consumers. Unrelated branches and workspace files are retained;
affected completed work is invalidated so it can be rerun. Execution pauses before the revised
workflow starts for review. A failed or stopped repair leaves the previous plan intact, and edits
from an outdated plan must be reopened before saving. Repairs use the configured model.

Run the offline builder tests with `npm test -- packages/extension/test/plan-tree.test.ts`.

## What is done, and what is next

Done, on main:

- docs/milestone.md items 1–6: the module protocol with reminders, capture of every action (including
  calls pi rejects), shadow-git checkpoints with per-attempt diffs and the omission audit, the boundary
  gate (one-shot pause), edit / correct / note / redo (rewind) / stop, the five flags, the modular view
  (Now bar, Metro line, module card, evidence), the log view, replay, and seeded failures
  (`prompt_override`, `file_overlay`, `read_rewrite`).
- The hierarchical goal tree: `plan_modules` builds it breadth-first and runs its leaves as modules,
  with no seven-module cap (the builder's limits are depth 8 and 200 nodes, see above). Goal repair
  (**Change** in a live run) and plan validation. The Log shows the same tree, read-only.
- Five skins (Vaporwave, Ghibli, Particles, Corporate, Watercolor) and a skin chooser on the start screen.
- The expanded run summary in both views, with the module map in the Modules view.
- The optional 3D workflow tree (above; not in study mode).
- The study harness ([study/README.md](study/README.md#study-mode)) and three seeded diagnosis tasks
  with a scripted recorder (`tasks/study-tools/record.ts`).
- The self-guided online debugging study: questionnaire server and store in
  [study/online/](study/online/README.md), study pages in `packages/web/survey/`.
- The Harbor SWE-bench evaluation (below), including the paired baseline/VCM comparison launcher
  (`npm run bench:compare`).
- The final report ([docs/final-report/](docs/final-report/)), which evaluates the panel with the online
  study (13 consents, December 8–9, 2026), the scripted recordings, a live redo, and paired SWE-bench
  Verified runs with two models.

Next, from the report's limitations: a module that changed no files is still labelled "verified by tests"
when no recognized test ran, and quoted interpreter paths hide test commands from the detector; six web
regression assertions still expect older card, run-summary and Home layouts; 3D tree nodes are labelled
only by ID until hovered; and the study and benchmark need larger, sampled replications. The earlier order of
functionality work is in [docs/week-plan.md](docs/week-plan.md#order-from-125-functionality-first).

## Conventions

- TypeScript runs directly under Node's type stripping (no build step for server/extension): use `.ts`
  import extensions and erasable syntax only (no enums, namespaces or constructor parameter properties).
- Tests that need an agent use `createFauxSession()` from `@vcm/extension/testing` with scripted responses.
- Never commit `.env` or `runs/`.

## SWE-bench with Harbor

Run one SWE-bench task through the module planner and implementation agent, then evaluate it with
Harbor's verifier. See [the setup and run guide](evals/harbor/README.md) for prerequisites, commands,
and output artifacts. The launcher accepts one exact registry task name or one local Harbor task.

```bash
uv sync --project evals/harbor --frozen
npm run bench:swebench -- --task YOUR_TASK_NAME --model PROVIDER/MODEL_ID --dry-run
```

## Reproduce the final report

The paper is [docs/final-report/final_report.pdf](docs/final-report/final_report.pdf). Everything below
runs from the repository root of a clone of `main`. Revisions named in the paper are ancestors of `main`:

| Revision | What the paper uses it for |
| --- | --- |
| `9b1c578` | Application, online study, tasks, screenshots, and the regression-test table |
| `763246f` | GPT-6-Luna comparison driver (merged into `main` as `npm run bench:compare`) |
| `394e118` | Sonnet comparison record, [swebench-baseline-vcm-comparison.md](swebench-baseline-vcm-comparison.md) |

To check out the exact state behind the screenshots and test table, run `git switch --detach 9b1c578`.
The paper's Reproducibility Statement links that revision and mentions an accompanying
`reproducibility.zip`; everything in that supplement is in this repository on `main`: the comparison
driver (`npm run bench:compare`), the per-issue Luna results, both graded cart checkpoints, and the figure
scripts, all under [docs/final-report/analysis/](docs/final-report/analysis/).

### Run the panel without model credentials

Requirements: Git, Node.js 22.19 or later (`.nvmrc` pins 22; on odd-numbered releases such as 25, `npm ci`
warns that vitest does not list them, but everything runs), npm, and [uv](https://docs.astral.sh/uv/). No API
key is needed.

```bash
npm ci
uv sync --project tasks --frozen
node tasks/study-tools/record.ts
npm run dev
```

The recorder writes the three seeded diagnosis runs (trip expenses, memory wiki, photo timeline) to
`runs/study-*/` with the scripted agent. Open http://localhost:5173 and select a recording on Home to
replay it in the Modules view or the Log. To try the live controls, start a new run of
`toy-shop-discounts` with variant `misleading-doc`, the **Scripted agent**, and **Pause after plan**.
The run holds after planning; after it finishes, select M3 and use **Redo from M3…** with an
instruction to round half up. A headless version of the seeded cart run is `npm run demo:record --
--variant misleading-doc`, which prints the grade (M3 truncates cents and claims done; seven of ten
hidden tests pass).

### Application tests

```bash
npx vitest run
python3 -m unittest discover -s study/online -p 'test*.py'
```

At `9b1c578` the Vitest suite has 1,194 cases: 1,186 pass, 7 fail, and 1 is skipped on macOS (the paper's
Appendix Table "Results of running `npx vitest run`" and the paragraph after it explain the failures). On
`main` the same command reports 1,187 passed, 6 failed and 1 skipped: the merged comparison driver
(`763246f`) scripts the extra recovery replies a run takes before it ends with an unfinished plan, so the
server test "counts planning usage in stats.json and record.json" passes. The application code is the same
as at `9b1c578`, so the six remaining failures are the web assertions the paper describes. Both counts
assume the setup above, including the recordings in `runs/`; without them two more protocol tests are
skipped. The online-study store has 9 unit tests and the Harbor launcher 19
(`uv run --project evals/harbor --frozen python -m unittest discover -s evals/harbor/tests`), all passing.

### Study materials

```bash
npm run survey:build
npm run survey -- --preview --port 8919
```

The preview serves the questionnaire on http://127.0.0.1:8919/ with a temporary database; see
[study/online/README.md](study/online/README.md). Participant responses are private and are not in the
repository. The paper reports only anonymized outcomes. `docs/final-report/analysis/survey_timeline.py`
draws the timeline figure from the private export and is included for transparency only.

### Recompute the evaluation numbers and figures offline

The analysis needs Python 3.10 or later with Matplotlib. The pins below (Matplotlib 3.10.0, fontTools
4.61.1) regenerate the committed figure PDFs byte for byte; other fontTools versions change only the
embedded font bytes. After the setup above:

```bash
uv venv --python 3.12 .venv-report
uv pip install --python .venv-report/bin/python matplotlib==3.10.0 fonttools==4.61.1
.venv-report/bin/python docs/final-report/analysis/benchmark.py
.venv-report/bin/python docs/final-report/analysis/plot_diagnosis.py
.venv-report/bin/python docs/final-report/analysis/plot_protocol.py
python3 docs/final-report/analysis/audit_diagnosis.py
```

- `benchmark.py` reads `docs/final-report/analysis/luna_pairs.json` (per-issue GPT-6-Luna outcomes and
  recorded costs) and the Sonnet record, prints the paired outcomes (overall and per route), McNemar
  p-values, bootstrap intervals, and route totals behind the benchmark table (Luna 130 vs 125 of 200, cost ratio 2.55; Sonnet
  68 vs 70 of 101, cost ratio 6.08), and redraws `figures/benchmark.pdf`. Its Sonnet route ratios use the
  record's rounded per-task prices, so the direct route prints 3.62; the paper's 3.61 uses the unrounded
  totals in section 4 of the record.
- `plot_diagnosis.py` reruns `tasks/study-tools/manage.py verify` on the seeded and reference programs
  (held-out checks 8/9, 6/10, 7/12 seeded; all pass for the references) and redraws `figures/diagnosis.pdf`.
- `plot_protocol.py` redraws the run-protocol diagram, `figures/protocol.pdf`.
- `audit_diagnosis.py` reads the recordings from `node tasks/study-tools/record.ts` and reports, per task,
  which attempt changed the seeded file and how many tool calls the run and that attempt contain.

To grade the two cart workspaces from the live redo (before and after **Redo from M3**):

```bash
mkdir -p runs/cart-checkpoints
unzip -o -q docs/final-report/analysis/cart-checkpoints.zip -d runs/cart-checkpoints
tasks/.venv/bin/python tasks/grade.py tasks/toy-shop-discounts runs/cart-checkpoints/before --json
tasks/.venv/bin/python tasks/grade.py tasks/toy-shop-discounts runs/cart-checkpoints/after --json
```

Both pass all eight visible tests; the first passes seven of ten hidden tests and the second all ten.

To rebuild the paper, run `tectonic final_report.tex` in `docs/final-report/` (or upload that folder to
Overleaf with `final_report.tex` as the main document).

### Repeat the model-backed comparisons

These runs need Docker with linux/amd64 images, network access, `OPENROUTER_API_KEY` in `.env`, and paid
model access; outputs and costs vary between runs. The paper's runs used Harbor 0.27.0, medium thinking,
and an 1,800-second agent limit. See [evals/harbor/README.md](evals/harbor/README.md) first.

GPT-6-Luna, 200 paired issues (`planning-10.txt` holds 200 issues despite its name):

```bash
uv sync --project evals/harbor --frozen
npm run bench:compare -- --task-list evals/harbor/task-lists/planning-10.txt \
  --model openrouter/openai/gpt-6-luna --thinking medium --timeout-seconds 1800 \
  --chunk-size 10 --budget-usd 34 --name luna-200
```

Claude Sonnet 5.5 on the 101 issues scored for both agents:

```bash
mkdir -p runs
.venv-report/bin/python docs/final-report/analysis/benchmark.py --write-sonnet-list runs/sonnet-paired.txt
for agent in baseline vcm; do
  npm run bench:swebench -- --task-list runs/sonnet-paired.txt --agent "$agent" \
    --model openrouter/anthropic/claude-sonnet-5.5 --thinking medium --timeout-seconds 1800
done
```

Add `--dry-run` to a `bench:swebench` command to print the Harbor command without running it
(`bench:compare` has no dry-run mode).
