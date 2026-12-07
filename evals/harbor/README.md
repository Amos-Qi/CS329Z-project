# SWE-bench evaluation with Harbor

This setup evaluates the **VCM module agent**, using the same planning prompt, BFS tree builder,
module tools, execution session, checkpoints, and completion checks as the app. Harbor supplies
each SWE-bench task's prepared repository and instruction, then runs that task's verifier after
our agent finishes. There is no UI server or manual Continue action in a benchmark run.

It also supports a **Pi baseline** with the VCM extension removed, for a controlled correctness comparison.

## Install

From the repository root:

```bash
npm ci
uv sync --project evals/harbor --frozen
```

The Python project pins Harbor **0.27.0** and locks its dependencies. `uv` selects Python 3.12.
Docker must be running and accessible with `docker info`. With WSL, enable your distro under
Docker Desktop's **Resources → WSL Integration**. The container setup downloads a private Node
22.19.0 distribution and checks its SHA-256 against Node's distribution manifest; it installs
our npm dependencies from `package-lock.json`. Setup needs network access to Node and npm,
and execution needs access to the configured model provider.

Set the provider credentials in the existing root `.env`, or export them in your shell. The
`npm` entry point loads `.env` without copying it into the task container. Supported providers:

| Provider prefix in `--model` | Credential variable  |
| ---------------------------- | -------------------- |
| `openrouter/`                | `OPENROUTER_API_KEY` |
| `anthropic/`                 | `ANTHROPIC_API_KEY`  |
| `openai/`                    | `OPENAI_API_KEY`     |
| `google/`                    | `GEMINI_API_KEY`     |

## Run exactly one task

Use the exact task directory name from Harbor's SWE-bench Verified dataset. Choose one instance
and replace `YOUR_TASK_NAME` and `PROVIDER/MODEL_ID` below. A model can also come from the existing
`VCM_PROVIDER` and `VCM_MODEL` environment settings.

```bash
# Inspect the command without Docker, credentials, or model calls.
npm run bench:swebench -- --task YOUR_TASK_NAME --model PROVIDER/MODEL_ID --dry-run

# Plan, implement, and run Harbor's verifier for that one instance.
npm run bench:swebench -- --task YOUR_TASK_NAME --model PROVIDER/MODEL_ID
```

The default dataset is `swebench-verified`; pass `--dataset swebench-verified@VERSION` to pin a
registry version. Harbor resolves and records its task configuration. In single-task mode, the launcher fixes
concurrency, task count, and attempts to **one**, disables retries, and rejects wildcard task
selectors. It fails if the resulting job does not contain exactly one trial.

## Run the full dataset

```bash
# Preview without starting Docker or making model calls.
npm run bench:swebench -- --all --dry-run

# Run all SWE-bench Verified tasks through the VCM agent.
npm run bench:swebench -- --all
```

`--all` runs every task in `--dataset` (default: `swebench-verified`) in one Harbor job.
Harbor downloads the required tasks automatically. Tasks run sequentially with one attempt per
task and no retries. Model settings and the per-task timeout work as in single-task mode.
`--all`, `--task` and `--path` are mutually exclusive. This is a full model-backed evaluation;
the dry run is the way to inspect the command without executing it.

The job's `vcm-result.json` includes per-trial results and an aggregate: `total`, `evaluated`,
`resolved`, `unresolved`, `errors`, `missing`, `complete`, and `resolved_percent`.
The percentage is `100 * resolved / total`; errors and missing results stay in the denominator.
Only treat it as a completed dataset score when `complete` is true. Evaluated failures (reward 0)
are valid results; infrastructure errors, missing rewards, or incomplete execution cause a nonzero exit.

If you already converted a task using the official SWE-bench adapter, select its individual
Harbor task directory (the directory containing `task.toml` and `instruction.md`):

```bash
npm run bench:swebench -- \
  --path /absolute/path/to/swebench-verified/ONE_TASK \
  --model PROVIDER/MODEL_ID --timeout-seconds 1800
```

Do not point `--path` at a whole dataset. `--timeout-seconds` bounds agent planning and execution;
Harbor gets an additional 120 seconds to collect artifacts. The task's verifier timeout remains
under Harbor's control. Installation has a separate 900-second Harbor budget.

## Run a task list

```bash
# Preview the selected tasks without Docker, registry access, or model calls.
npm run bench:swebench -- --task-list evals/harbor/task-lists/planning-10.txt --dry-run

# Run the same subset through each agent in separate jobs.
npm run bench:swebench -- --task-list evals/harbor/task-lists/planning-10.txt --agent vcm --thinking medium
npm run bench:swebench -- --task-list evals/harbor/task-lists/planning-10.txt --agent baseline --thinking medium
```

The file contains one exact Harbor task name per line. Blank lines and `#` comments are allowed;
duplicates, wildcards and malformed names are rejected. Before executing, the launcher checks that
every name exists in `--dataset`, so a typo cannot silently shrink the evaluation. `--task-list`
is mutually exclusive with `--task`, `--path`, and `--all`. Tasks run sequentially in Harbor's dataset
order (the file specifies membership, not scheduling), one attempt each. No manual download is needed.
Results include the same aggregate score as `--all`, the `requested_tasks` list, and a copy of the
selection at `runs/harbor/<job>/selected-tasks.txt`. A scheduled-count mismatch invalidates the score.

### Curated planning subset

`task-lists/planning-10.txt` now contains **200 unique tasks: the original ten first, followed by
190 additions**. The filename is retained for compatibility; commands using it now run all 200.
The names were checked against Harbor's 500-task Verified registry and their instructions,
difficulty metadata, and environment definitions. Sources are the
[Harbor dataset snapshot](https://github.com/laude-institute/harbor-datasets/tree/86723674f04e4209ac479d0fb75d9d9f44b4377e/datasets/swebench-verified)
(`instruction.md`, `task.toml`, `environment/Dockerfile` under each task).
The additions were selected using issue scope and metadata, without reference solutions, hidden
tests or measured agent success. The original pilot tasks include previously observed outcomes.
[`task-lists/planning-200-metadata.json`](task-lists/planning-200-metadata.json) records every task's
issue title, difficulty, image and pilot membership, along with the pinned source and selection rules.

The set covers 11 repositories: Django (73), SymPy (36), Sphinx (19), scikit-learn (15),
Matplotlib (14), xarray (13), Astropy (12), pytest (9), Pylint (6), seaborn (2), and Requests (1).
It favors interactions between components, representations, inheritance and configuration. Django
candidates prioritize longer issues, then ORM, migration, middleware and admin integration.
There are 42 tasks rated 1–4 hours and 158 rated 15 min–1 hour; tasks rated under 15 minutes or over
4 hours were excluded. Obvious Windows-only, debug-interpreter, GUI/TeX-specific and paid-proxy
reproduction cases were also excluded. These filters identify candidates, not proven complex tasks.

The original ten pilot tasks and their possible planning boundaries are:

| Task name                          | Requested behavior                                                     | Useful planning boundaries                                                                         | Recorded difficulty |
| ---------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------- |
| `scikit-learn__scikit-learn-25102` | Preserve pandas column dtypes in value-preserving transformers         | Input validation, feature selection/output containers, dtype regression coverage                   | 1–4 hours           |
| `scikit-learn__scikit-learn-25747` | Support pandas FeatureUnion output when a transformer aggregates rows  | Output index handling, union integration, default-output regression coverage                       | 15 min–1 hour       |
| `scikit-learn__scikit-learn-26323` | Apply ColumnTransformer output settings to the remainder estimator     | Configuration propagation, combined output/dtypes, estimator and passthrough cases                 | 15 min–1 hour       |
| `pytest-dev__pytest-5787`          | Preserve chained exceptions when serializing reports                   | Exception-chain representation, serialization round trips, displayed traceback regression coverage | 1–4 hours           |
| `pytest-dev__pytest-10356`         | Collect inherited class markers using Python's method resolution order | Inheritance traversal, marker collection, multiple-inheritance regression coverage                 | 1–4 hours           |
| `sphinx-doc__sphinx-8548`          | Document inherited data attributes correctly                           | Base-class lookup, cached attribute documentation, inherited-member rendering tests                | 1–4 hours           |
| `sphinx-doc__sphinx-11510`         | Apply source transformations to included documentation                 | Include processing, extension events, generated HTML integration tests                             | 1–4 hours           |
| `sphinx-doc__sphinx-9461`          | Document properties wrapped in classmethod                             | Descriptor inspection, autodoc/autosummary behavior, inheritance regression coverage               | 1–4 hours           |
| `pydata__xarray-7233`              | Keep coordinates as coordinates after coarsen.construct                | Reshaping, coordinate metadata, Dataset/DataArray regression coverage                              | 15 min–1 hour       |
| `pydata__xarray-4687`              | Allow attribute preservation in xr.where                               | Public option handling, attribute propagation, array/dataset regression coverage                   | 15 min–1 hour       |

These are candidate boundaries, not a forced plan. The model should still decide which goals need
splitting. Every selected task is rated at least 15 min–1 hour; the previously debugged Sphinx 8035
task is excluded. These ratings describe estimated human effort, not agent runtime guarantees.

All 200 environment definitions request 1 CPU, 4G memory and 10G storage and use prebuilt Linux
x86_64 SWE-bench images with `/testbed`, matching this workspace's x86_64 WSL setup. This is a
configuration check; image availability, optional dependencies and execution have not all been
validated locally. Docker still
needs sufficient allocated memory and disk space for downloaded images; 10G is a per-task declaration,
not a bound on the total image cache. The images have not all been pulled or executed locally.

Treat this handpicked set as a development comparison, not a representative leaderboard score
or statistical proof of non-inferiority. Freeze the list, model and dataset version for paired runs.

## Compare VCM with the Pi baseline

`--agent vcm` (the default) enables the plan tree and module workflow. `--agent baseline`
runs Pi's normal coding loop with no VCM planning prompt, decomposition calls, module tools, gates,
or requirement to produce a plan. Pi may still choose to reason about a plan in its own text.
Harbor labels these agents `vcm-modules` and `pi-baseline`, respectively.

```bash
# Compare one identical task, using the model configured in .env.
npm run bench:swebench -- --task sphinx-doc__sphinx-8035 --agent baseline --thinking medium
npm run bench:swebench -- --task sphinx-doc__sphinx-8035 --agent vcm --thinking medium

# Evaluate both on the entire dataset, in separate jobs.
npm run bench:swebench -- --all --agent baseline --thinking medium
npm run bench:swebench -- --all --agent vcm --thinking medium

# Inspect baseline selection without a model call.
npm run bench:swebench -- --all --agent baseline --dry-run
```

Both modes use the same Pi version, standard coding tools, original instruction, model/provider,
container setup, per-task time limit, and Harbor verifier. Auto-discovered extensions are disabled
for both; VCM explicitly installs its module extension. `--thinking` defaults to `VCM_THINKING`
from .env, or `medium`. Keep model, thinking, dataset version, and `--timeout-seconds` equal between
runs. All VCM decomposition calls count toward its time limit and reported usage. There is currently
no token or spending cap; compare actual cost/usage as well as verifier success.

Both modes now receive the same implementation/testing policy (`IMPLEMENTATION_RULES` in prompt.ts).
VCM's split decisions receive the execution session's accumulated conversation and file/tool results,
using Pi's session projection (including any compaction), rather than only the issue text. Repository
inspection is allowed before planning without the direct-call cap in mandatory-planning runs;
shell inspection uses the existing write-detection heuristic, not a sandbox guarantee.

When VCM determines the entire request is unsplittable, the plan contains only `root`: no M1,
no executable modules and no module start/finish calls. The same coding session continues with
its investigation history preserved, but VCM planning instructions, tool declarations and routing
exchanges removed from the execution context. Module gates and write reminders do not apply to this
direct path. `summary.json` records `execution: direct`; a split plan records `execution: modules`.
The initial split decision still costs time/tokens, so this is baseline-equivalent execution after
routing, not a claim of identical outputs or zero overhead. Split plans retain the existing module
controls and completion checks; their comparison with baseline still measures those features too.

The baseline writes `instruction.md`, `raw.jsonl`, native session logs, `final.md`, `solution.patch`,
`stats.json`, and `summary.json` in the existing `agent/vcm/` artifact directory. The directory name
is kept for compatibility; `summary.json` identifies `agent: baseline`, records its model/thinking,
and reports zero module/planning calls. Baseline completion means Pi finished its coding loop;
only Harbor's verifier determines correctness. It does not generate a module tree or the VCM UI
replay trace. Single-task and aggregate results use the same `vcm-result.json` location in either mode.

## Compare both agents under a spending cap

`bench:compare` runs one task list through the baseline and VCM in chunks, one Harbor job per agent per
chunk, and stops before the recorded cost passes `--budget-usd`:

```bash
npm run bench:compare -- \
  --task-list evals/harbor/task-lists/planning-10.txt \
  --model openrouter/openai/gpt-6-luna --thinking medium \
  --budget-usd 34 --name luna-200
```

- **Paired by construction.** Both agents run chunk 1 (10 tasks by default, `--chunk-size`), then chunk 2,
  and so on, side by side (`--sequential` runs one agent after the other). A comparison that stops early,
  for the cap or by hand, has both agents' results for the same tasks.
- **The cap.** Before a chunk starts, the driver reserves 1.5 times the average cost per trial so far for
  every trial in it, and stops with `budget_reached` when that does not fit. While a chunk runs it adds up
  finished trials every 20 seconds and stops the jobs when the cap is reached. The cost is the one each
  trial's `summary.json` records (`usage.total.cost`: Pi's price table times the tokens, planning calls
  included), not the provider's bill; a trial that is still running is not counted until it ends. Leave
  a margin below your real credit.
- **Stop and continue.** `touch runs/harbor/<name>/STOP` stops after the current chunk; Ctrl-C stops now
  and Harbor takes its containers down. The same command with the same `--name` continues: tasks with a
  valid evaluation are not run again, and an interrupted job's unfinished tasks are.
- **Infrastructure failures** (a trial with an exception or no valid reward) get one retry job per agent
  after the last chunk (`--no-retry` skips it). A reward of 0 is a result, not a failure.
- **Output.** `runs/harbor/<name>/compare-result.json`, rewritten after every chunk: per agent the
  evaluated, resolved, error and aborted counts with cost and tokens; the paired table (both, only
  baseline, only VCM, neither) with an exact McNemar p-value; the same counts split by VCM's `execution`
  (`direct` or `modules`); and one row per task. Each chunk's Harbor job is a folder next to it
  (`runs/harbor/<name>-baseline-001`, `runs/harbor/<name>-vcm-001`, …), where the app's run list finds
  the VCM trials for replay; the launcher output of each is in `runs/harbor/<name>/logs/`.
- The driver stops with `low_disk` when less than 15 GB is free. Between chunks it removes this
  benchmark's leftover task images, and no others (`--keep-images` leaves them).

### On a host that is not x86_64

The SWE-bench images exist for `linux/amd64` only. On another host (an Apple Silicon Mac), the launcher
sets `DOCKER_DEFAULT_PLATFORM=linux/amd64` unless you set it yourself, and Docker emulates the task
containers. That works but is slower, so more tasks can reach the time limit than on an x86_64 host;
compare the two agents on the same machine.

## Execution and results (VCM mode)

1. Harbor creates the selected task's environment, normally with its repository in `/testbed`.
2. The adapter uploads an allowlisted snapshot of the current VCM source and installs it under
   `/opt/vcm-agent`. This includes your current uncommitted source edits. Local tasks, runs,
   `.env`, reference patches, and verifier files are excluded from this upload.
3. Harbor's exact instruction is the user prompt, including its whitespace. A benchmark system
   instruction requires a split assessment, even for a small fix. Repository inspection may run
   before planning; implementation must wait. An unsplit root continues directly like baseline.
   For a split plan, work tools require `start_module`, and all executable leaves must finish
   before VCM reports successful completion.
4. The agent edits Harbor's original repository **in place**, using the task's `testbed` conda
   environment when present. The task repository is not copied into an app run directory.
5. VCM saves the implementation artifacts. Harbor then evaluates the modified repository with
   its SWE-bench verifier. Our agent does not compute or supply the reward.

Default output:

```text
runs/harbor/<job-name>/
  vcm-result.json                 combined implementation status and Harbor reward
  config.json, result.json        Harbor's own job configuration and result
  <trial-name>/
    result.json                  authoritative trial result and verifier rewards
    agent/
      source.json                source bundle SHA-256 and Node version
      vcm-setup.log, vcm-console.log
      vcm-summary.json           implementation status for trial metadata
      vcm/
        instruction.md           exact instruction passed to the agent
        plan.json                final module plan and hierarchical tree
        final.md                 final assistant response
        solution.patch           implementation diff, including added files
        summary.json             status, model, module and attempt counts
        trace.jsonl, raw.jsonl    app-compatible module trace and raw session events
        stats.json, session/     execution-session usage and native conversation
        snapshots.git/           per-module workspace checkpoints
    verifier/                    Harbor's verifier logs and reward files
```

**Implementation status and benchmark success are separate.** `status: completed` means the
agent completed its module workflow; Harbor's `verifier_result.rewards` decides whether the fix
passes SWE-bench. A partial or failed module workflow is still submitted to the verifier when
VCM can export its artifacts. Setup failures and crashes are reported as infrastructure errors.
A reward of zero is a valid evaluated failure; the launcher exits nonzero for infrastructure
errors or missing evaluation results.

`stats.json` currently covers execution-session tokens/cost only. Additional BFS planning calls
are not counted there; do not use it as total benchmark cost. The Harbor agent metadata includes
VCM's summary, without claiming complete cost accounting or ATIF trajectory support.

## Offline validation

```bash
uv run --project evals/harbor --frozen python -m unittest discover -s evals/harbor/tests -v
npm test -- packages/server/test/benchmark.test.ts
npm run typecheck
```

These checks use scripted model responses and a fake Harbor environment. They cover prompt
fidelity, mandatory planning, in-place edits, exported patches, single-task selection, credential
transport, and reward reporting. They do not replace a real Docker-backed SWE-bench trial.

References: [official SWE-bench adapter](https://github.com/harbor-framework/harbor/tree/main/adapters/swebench),
[Harbor BaseAgent interface](https://github.com/harbor-framework/harbor/blob/main/src/harbor/agents/base.py).
