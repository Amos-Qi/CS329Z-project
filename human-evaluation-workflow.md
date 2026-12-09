# Human Evaluation: Finding the Cause of an Agent Failure

## 1. Purpose

Evaluate whether **Run summary, Module map, and 3D workflow tree** help people locate the code responsible for an unexpected result.

Each participant completes two diagnosis tasks, with **five minutes per task**:

1. Traditional debugging.
2. Debugging with workflow visualizations.

The participant only needs to identify and explain the cause—not fix it.

## 2. Prepare two tasks

Use two different tasks with working implementations containing a known design mistake.

| Task | Failure presented to the participant |
|---|---|
| Trip expenses | Chen did not attend dinner, but the application says Chen owes $30. Expected: Chen owes nothing. |
| Memory wiki | A document’s employment year changes from 2020 to 2021, but rerunning the application still shows 2020. Expected: the wiki reflects 2021. |

Prepare the relevant inputs and outputs so participants can reproduce or inspect each failure immediately.

**Keep researcher materials private:** answer keys, corrected implementations, hidden acceptance tests, and any labels identifying the faulty module.

### Participant-visible prompt: Trip expenses

**Original request**

> Build a trip-expense splitter that calculates what each person owes for the activities they joined.

**Observed failure**

Ada paid $90 for dinner attended by Ada and Ben. Chen is on the trip but did not attend dinner. The application says Chen owes Ada $30; Chen should owe nothing, and Ben should owe Ada $45.

**Your task — five minutes**

Find the file and function or code section responsible for this result. Explain how its behavior causes Chen to be charged. If module information is available, identify the corresponding module too. You do not need to fix the code.

### Participant-visible prompt: Memory wiki

**Original request**

> Build a source-linked personal wiki from a folder of documents, keeping it accurate when files change.

**Observed failure**

A source document’s employment year was corrected from 2020 to 2021. After rerunning the application, the generated wiki still says 2020; it should reflect the updated year, 2021.

**Your task — five minutes**

Find the file and function or code section responsible for the outdated result. Explain why rerunning the application does not reflect the edit. If module information is available, identify the corresponding module too. You do not need to fix the code.

## 3. Assign tasks to conditions

Alternate task assignments across participants:

| Participant group | First: traditional debugging | Second: visualizations |
|---|---|---|
| A | Trip expenses | Memory wiki |
| B | Memory wiki | Trip expenses |

This helps reduce differences caused by task difficulty. Because the traditional condition always comes first, report possible practice and order effects when interpreting results.

## 4. Introduce the session

Read this instruction:

> You will investigate two applications that produce unexpected results. For each application, you have five minutes to identify the code responsible and explain why it causes the observed behavior. You do not need to fix the code.
>
> You may inspect files, search the repository, and run commands or tests. Please do not ask an AI assistant for help. When you believe you have found the cause, tell us the file, function or code section, and your explanation.

Give a brief demonstration of the available controls using an unrelated example. Do not explain either task’s solution.

## 5. Task 1: Traditional debugging

### Provide

- The original task prompt and README.
- The implemented source code in an IDE.
- The relevant input files.
- Actual output and a clear description of the expected output.
- Commands for reproducing the failure and running supplied tests.
- The implementation diff and ordinary command/test output.

Do not provide the generated plan, module descriptions, Run summary, Module map, or 3D workflow tree.

### Procedure

1. Let the participant read the task prompt and failure description.
2. Confirm that they understand the unexpected behavior.
3. Reveal the debugging materials and start the timer.
4. Record each proposed diagnosis and its timestamp.
5. Stop after five minutes or when the participant submits their final diagnosis.

Avoid hints or correctness feedback during the task.

## 6. Task 2: Debugging with visualizations

Provide the **same types of debugging materials** as Task 1, plus:

- **Run summary:** execution outcomes and module-level evidence.
- **Module map:** modules and their relationships.
- **3D workflow tree:** the goal hierarchy and selectable node details.

Allow participants to switch freely between code and visualizations.

Follow the same five-minute procedure. Record which views they use and which view led them to the suspected code.

## 7. Record outcomes

A diagnosis is **correct** when the participant identifies the responsible code section and explains how its behavior produces the failure. Naming only a test that missed the problem is insufficient.

| Field | Task 1 | Task 2 |
|---|---|---|
| Task name | | |
| Correct diagnosis within five minutes? | Yes / No | Yes / No |
| Time to first correct diagnosis | seconds / not found | seconds / not found |
| File and function identified | | |
| Participant’s causal explanation | | |
| Views or materials used | | |

For unsuccessful attempts, record **“not found within 300 seconds”** rather than treating 300 seconds as a successful diagnosis time.

## 8. Collect feedback

After both tasks, ask:

1. How easy was it to find the cause in each task?  
   **1 = very difficult; 5 = very easy**
2. How helpful was each visualization?  
   **1 = not helpful; 5 = very helpful; N/A = not used**
   - Run summary
   - Module map
   - 3D workflow tree
3. Which of the three was most helpful, and why?  
   Allow **“none”** or a tie.
4. **Any suggestion or comment?**

   Optional prompts to guide your response:

   - What information helped you connect the failure to the responsible code?
   - Did any visualization confuse or slow you down?
   - What would you change to make diagnosis easier?

## 9. Analyze the results

Compare the two conditions using:

- Percentage of correct diagnoses within five minutes.
- Diagnosis times, with unsuccessful attempts reported separately.
- Per-participant changes in success and time.
- Helpfulness ratings and preferred visualization.
- Common themes in participants’ explanations.

Interpret the results alongside task difficulty, participant experience, and the fixed condition order.

<!--
RESEARCHER ONLY — ANSWER KEY — NOT VISIBLE TO PARTICIPANTS

This comment is hidden in standard Markdown previews, not access-controlled.
Do not share the source Markdown or repository with participants: they can read comments.
For participant handouts, copy only the participant-visible prompts and approved instructions
into a separate document with this comment removed. Check any rendered/exported handout before use.

Trip expenses
- Task ID: trip-expenses
- Problematic module: M2.1 — Choose who shares each expense.
- Responsible code: trip_expenses/participants.py, participants_for(expense, attendance).
- Seeded decision: return sorted(attendance['people']), using the full trip roster.
- Cause: Ada, Ben and Chen are all charged $30 of the $90 dinner, despite Chen not attending.
  M2.2 divides the supplied participant list correctly; the incorrect list comes from M2.1.
- Correct design: return sorted(attendance['activities'][expense['activity']]).

Memory wiki
- Task ID: memory-wiki-updates
- Problematic module: M2.1 — Choose which documents to extract again.
- Responsible code: memory_wiki/cache.py, needs_refresh(relative_path, text, cache).
- Seeded decision: return relative_path not in cache, checking only whether the path exists.
- Cause: editing a previously processed file does not trigger extraction, so the cached 2020
  memory is reused even though the current source says 2021.
- Correct design: also compare the current content fingerprint with the stored digest and
  re-extract when they differ.

Scoring note: these module IDs belong to the scripted study plans. In the traditional condition,
correctly locating the file/function and explaining the causal decision is sufficient; do not
require a module ID that the participant was not given. Do not reveal either answer until both
tasks and feedback collection are complete.
-->
