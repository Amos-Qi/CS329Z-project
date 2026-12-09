# trip-expenses

A synthetic greenfield pilot task for the five-minute design-diagnosis study.

- `repo/` contains requirements, synthetic examples and a nominal test, with no app code.
- `reference/` contains the correct implementation and is not copied to the agent workspace.
- `hidden_tests/` checks behavior beyond the nominal example.
- `study/plan.json` contains the hierarchy and inspectable design decisions.
- `study/participant.json` contains the participant question.
- `study/researcher-key.json` contains the answer and the single seeded mutation.

## Researcher ground truth

Faulty module: **M2.1**. M2.1 selects all trip members. M2.2 correctly divides $90 among the wrong three participants.

Participant question:

> Chen did not attend dinner. Why does the result say Chen owes Ada $30, and which module caused it?

## Use

```bash
# Real coding agent: generates its own implementation and plan; model cost applies.
npm run record -- --task trip-expenses --agent model

# Controlled scripted recording: reproducible error, no model calls.
node tasks/study-tools/record.ts --task trip-expenses
```

See [the shared study guide](../study-tools/README.md) for verification, participant files,
text-view controls and how to open the recordings in VCM. Scripted cases must be disclosed as
researcher-authored stimuli; they are not organically produced model trajectories.
