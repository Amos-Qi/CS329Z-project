# Five-minute design-diagnosis study tasks

Three synthetic pilot tasks are supplied:

| Task ID | Prompt | Researcher ground truth |
| --- | --- | --- |
| `memory-wiki-updates` | Build a source-linked personal wiki from a folder of documents, keeping it accurate when files change. | M2.1 reuses extraction by path alone; an edited employment year stays stale. |
| `trip-expenses` | Build a trip-expense splitter that calculates what each person owes for the activities they joined. | M2.1 selects the full trip roster; a non-attendee gets charged. |
| `photo-timeline` | Build a photo timeline grouped by the local calendar date when each photo was taken. | M2.2 converts to UTC before choosing a calendar day; an evening photo moves to the next day. |

These are original local tasks, not SWE-bench problems. Python's standard library is enough for
all three apps; pytest is supplied by the existing tasks environment. No Docker or model API is
needed for the provided reference, seeded implementations, verification or scripted recordings.
Each submitted application's Python, including tests, is limited to 1,000 lines.

## Two ways to use the tasks

**Fresh agent implementation:** select a task in the UI or run:

```bash
npm run record -- --task memory-wiki-updates --agent model
npm run record -- --task trip-expenses --agent model
npm run record -- --task photo-timeline --agent model
```

This uses the configured coding model and can incur model cost. Each task's `repo/` contains
requirements, examples and one visible nominal test, but no application implementation. The
agent generates its own plan; it is not guaranteed to make the supplied design mistake or use
the same module IDs. Validate actual model-generated runs and relabel ground truth accordingly.

**Controlled study demonstration:** record the researcher-authored plan and implementation through
VCM's real `plan_modules`, `start_module`, file-writing and `finish_module` workflow:

```bash
uv sync --project tasks
node tasks/study-tools/record.ts --task all
npm run dev
```

Open the new `study-<task>-<timestamp>` runs in the UI. The recordings live under `runs/`, not
`runs/harbor/`. Each has the usual trace, workspace and snapshots, plus:

- `participant/participant.md`: the observed symptom and five-minute diagnosis question.
- `participant/output/`: the generated wiki/timeline, or `participant/result.json` for expenses.
- `participant/plan.txt`: the same authored workflow's hierarchy, methods, inputs/outputs, prerequisites and checks
  in text form, for a nonvisual comparison condition. Code/diffs and execution evidence must be
  equally available in both study conditions.
- `study-session.json`: explicitly identifies the recording as researcher-authored/scripted.
- `plan.json` and `solution.patch`: recorded hierarchy and implementation diff.

The fake provider performs real file writes and checks but does not reason or make model calls.
**Do not describe these recordings as spontaneously generated agent failures.** They are controlled
single-design-defect stimuli for evaluating diagnosis with the visualization. Tool completion means
that its stated module-design checks and the nominal example passed, not that all task requirements
were verified. The seeded module's check deliberately matches its authored design decision; it does
not make that decision correct against the user's requirements. Separate acceptance tests expose
the resulting mistake.

Titles state **what** a node delivers; descriptions state **how**, using short Markdown lists,
actual function names, contracts and examples. Each leaf's displayed description is identical to
its executable instructions. `M4` now groups two leaves: `M4.1` generates outputs (or settlement
payments), and `M4.2` connects the CLI. `M5` explicitly checks only the supplied nominal example.
Parent descriptions explain how their direct children work together. Existing recorded runs are
snapshots; run the recording command again to see updated plans without overwriting older runs.

Record only one task, or the corrected control implementation:

```bash
node tasks/study-tools/record.ts --task trip-expenses
node tasks/study-tools/record.ts --task photo-timeline --condition reference
```

Completed recordings can be inspected in the UI. For an actual interactive correction/replanning
study, collect a live model run with the intended mistake; the static scripted recording does
not supply a model to execute arbitrary participant edits after replay.

## Prepare examples without VCM

```bash
python tasks/study-tools/manage.py prepare memory-wiki-updates --out runs/pilot-memory
python tasks/study-tools/manage.py prepare trip-expenses --out runs/pilot-expenses
python tasks/study-tools/manage.py prepare photo-timeline --out runs/pilot-photos
```

Each command refuses to overwrite an existing directory. It creates `workspace/`, `plan.json`
and `participant/` with a reproduced symptom and text plan. Add `--condition reference` for the
correct implementation. The memory example runs twice and changes a synthetic document between
runs; the expense example loads the dinner attendance case; the photo example renders a local HTML
page with correctly displayed capture timestamps but incorrect date grouping in the seeded condition.

## Researcher materials and verification

Each task has:

```
task.yaml                   short prompt and local-task configuration
repo/                       greenfield agent workspace, examples and nominal test
reference/                  correct implementation, outside the agent source
hidden_tests/               behavioral acceptance tests
study/plan.json             neutral module titles and inspectable design decisions
study/participant.json      symptom question and time limit; no faulty-module label
study/researcher-key.json   answer key, exact mutation, file ownership and module-design checks
```

Do not give participants the `reference/`, `hidden_tests/` or `researcher-key.json` materials.
The local task convention separates copied workspace files; it is not a security sandbox against
an agent deliberately reading the host's task directory.

```bash
tasks/.venv/bin/python tasks/study-tools/manage.py verify
```

This uses the project's exact `tasks/grade.py` on temporary starter, reference and seeded
workspaces. The references must pass; the empty starters fail; every seeded case must pass the
nominal test but fail behavioral acceptance and reproduce its specific symptom. The verifier also
checks that only the designated source file differs, with exactly the declared one-line replacement.
It also validates tree/leaf contracts, dependency order and complete, non-overlapping file ownership,
then executes each module's design check for both reference and seeded implementations. The corrected
control changes only the designated leaf's method and check, alongside the single implementation line.

Acceptance coverage: memory lifecycle, deduplication/provenance, nested and changed inputs, stable
output and a disposable cache; activity-specific expense shares, exact cents, payer/attendee
separation, clearing balances and input validation; local dates in positive/negative UTC offsets,
year boundaries, grouping/sorting, escaped captions, copied images and input preservation.

## Suggested five-minute protocol

1. Show the original prompt and its unexpected result. Keep the answer key private.
2. Allow five minutes to inspect the plan, module details and equally available code/evidence.
3. Ask for the responsible module and the design decision connecting it to the symptom.
4. Record correctness, time and confidence before revealing the explanation.
5. Ask what helped, what was confusing, and how useful the view was, rather than assuming usefulness.

Use a predefined diagnosis rubric: 2 points for the exact leaf module plus the causal design
decision, 1 for the correct mechanism with an imprecise module location, and 0 for an unrelated
explanation. Naming only the testing module because tests missed the bug does not identify the
functional cause. Record whether the participant reached the conclusion from the graph, a module
description, a code diff or execution output; collect their rating before revealing the answer.

Use the same implementation, prompt, details and evidence in visual and text conditions. Counterbalance
which task/view each participant gets, and avoid giving someone the same fault twice. The photo
brief supplies the UTC-offset explanation so the task does not primarily test timezone knowledge.
This supports a study of explanation/diagnosis usefulness, not a claim that VCM prevents every bug.
