# One-task SWE-bench evaluation with Harbor

This setup evaluates the **VCM module agent**, using the same planning prompt, BFS tree builder,
module tools, execution session, checkpoints, and completion checks as the app. Harbor supplies
one SWE-bench task's prepared repository and instruction, then runs that task's verifier after
our agent finishes. There is no UI server or manual Continue action in a benchmark run.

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
registry version. Harbor resolves and records its task configuration. The launcher fixes
concurrency, task count, and attempts to **one**, disables retries, and rejects wildcard task
selectors. It fails if the resulting job does not contain exactly one trial.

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

## Execution and results

1. Harbor creates the selected task's environment, normally with its repository in `/testbed`.
2. The adapter uploads an allowlisted snapshot of the current VCM source and installs it under
   `/opt/vcm-agent`. This includes your current uncommitted source edits. Local tasks, runs,
   `.env`, reference patches, and verifier files are excluded from this upload.
3. Harbor's exact instruction is the user prompt, including its whitespace. A benchmark system
   instruction requires a module plan, even for a small fix. Reads may inspect the repository
   before planning; other work tools must wait for a plan. After planning, work tools require
   `start_module`, and all leaves must finish before VCM reports successful completion.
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
