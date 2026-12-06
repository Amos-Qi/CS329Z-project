# Tasks

Each task lives in `tasks/<id>/`:

```
task.yaml        spec (below)
repo/            the repository the agent works on (or `source: { git, commit }` in task.yaml)
hidden_tests/    behavioral tests the agent never sees; used by grade.py
```

`task.yaml` fields: `id`, `title`, `split` (`dev` | `pilot` | `eval`), `source`, `prompt` (human-written
requirements), `test_command` (`python -m pytest -q`, or e.g. `npm test` for a JavaScript task; the agent is
told to run the tests with it), `hidden_tests` (optional), `setup` (optional shell commands run in the
workspace), `notes` (task source and selection criteria), `snapshot_exclude` (optional, below), and `variants`
(seeded failures).

Workspace snapshots (`runs/<id>/snapshots.git`, `packages/server/src/checkpointer.ts`) hold every file in the
workspace, including files the repository's `.gitignore` hides, so the panel diffs and a redo restores
everything the agent wrote. Only `SNAPSHOT_EXCLUDES` is left out: dependency installs and virtualenvs
(`.venv/`, `venv/`, `node_modules/`, `.tox/`, `.nox/`, `.eggs/`, `*.egg-info/`), caches (`__pycache__/`, `*.pyc`,
`.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/`, `.hypothesis/`, `.cache/`), coverage output and OS noise
(`.coverage`, `.coverage.*`, `htmlcov/`, `.DS_Store`) and local secrets (`.env`, `.env.*`, but not
`.env.example` or `.env.sample`). Excluded paths are never diffed and a redo leaves them as they are.
`snapshot_exclude` adds patterns for one task, in gitignore syntax: a list, or a single pattern. Use it for bulk
folders the agent or the setup commands create (datasets, build caches). A snapshot that adds more than 2,000 new
files prints a warning naming the folder. Do not exclude build output the tests depend on: a redo would then keep
stale files from the discarded work.

```yaml
snapshot_exclude:
  - data/raw/
  - "*.parquet"
```

Seeded-failure variant kinds (docs/design.md §8):

| kind              | what it does                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `prompt_override` | replaces the prompt (omitted or misstated requirement)                                                       |
| `file_overlay`    | writes plausible but wrong files into the workspace (docs, comments)                                         |
| `read_rewrite`    | rewrites the result of reading a file (incorrect API assumption): `rewrites: [{tool?, path, find, replace}]` |

Each variant records its `origin` and `expected_affected` changes for analysis.

`toy-shop-discounts` is a self-contained **dev** task for building the system. It is never used in a study.
Pilot and eval tasks come from small, pinned public Python repos (milestone day 3).

`snake-game` is a **dev** task for live demos with an OpenRouter model: a browser Snake game with a small
Node.js server, built from a repository that holds only a stub `package.json` (so npm stops at the workspace instead of
the harness's own `package.json`), with no external dependencies. It has no variants and no
hidden tests (its requirements fix no API), and the scripted agent does not know it. The panel records
`node --test` and package test scripts (`npm test`) as test runs, the same as pytest.

## Python environment and grading

`uv sync --project tasks` creates `tasks/.venv` with pytest. The server prepends it to the agent's `PATH`.

```bash
npm run grade -- tasks/toy-shop-discounts runs/<run-id>/workspace
```

`grade.py` copies the workspace to a temp directory, runs the visible tests (regressions) and the hidden
tests, and prints a summary (`--json` for the full result). For a task whose `test_command` is not pytest
(e.g. `npm test`), it runs that command and reads Node's test-runner summary; a task without hidden tests
passes only if its own tests pass and at least one ran. Before using a task, check that the untouched
repo fails the hidden tests and that a reference solution passes them.
