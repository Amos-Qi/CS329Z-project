# Plan status, 2026-12-02 (every bullet of next-steps.md, checked against the code)

Every bullet of `docs/next-steps.md` (2026-11-06), the open items of `docs/milestone.md`, `study/README.md` and `analysis/README.md`, checked on 2026-12-02 against `main` (d34b1fa, before the skin merges) and the unmerged `origin/feat/subgoal` (244ad94). Five reviewers checked them, then one verifier re-read the evidence for every done or partial item.

**Totals:** 8 done, 35 partial, 69 not started, 1 unclear.

## Priorities

The schedule and the priorities are in [week-plan.md](week-plan.md). An earlier two-day cut list is replaced by that plan: nothing is cut.

## Item 1 · Thinking blocks

| Item | Status | Where | What is left |
|---|---|---|---|
| Item 1: assistant_thinking { attemptId, text, messageId } emitted from message_end | ⬜ not started | — | Add the event to protocol events.ts, reduce.ts and describe.ts, and emit it from message_end with a separate thinking extractor. Do not widen contentText, because subgoal's planningJson JSON-parses contentText (subgoal index.ts:205-206). pi's AssistantMessage has no id (pi-ai types.d.ts:371-385), so use responseId or a synthesized id. Add a faux-model test, and rebase onto subgoal's index.ts. |
| Item 1: keep readable thinking only; drop redacted blocks and thinkingSignature (port Alexia's rules and tests) | ⬜ not started | — | Keep a block only if redacted!==true and its text is non-empty after trimming. Never copy either signature. Port Alexia's test cases into packages/extension/test. |
| Item 1: tie each tool call to the thinking block before it | ⬜ not started | — | Link the two by toolCallIds on the thinking event or a thinkingId on Action. Define the fallback to the previous message. Fix attemptId attribution when start_module is in the same message (assistant_text has the same issue). |
| Item 1: Log view shows thinking as a collapsed row in time order | ⬜ not started | — | Add a 'think' row with a collapsed TextDetail, plus a filter chip if needed. |
| Item 1: Modules view shows thinking under the step it precedes, collapsed | ⬜ not started | — | Add a collapsed 'why' to StepRow/StepDetail and a panel test. Keep it equivalent to the Log row (design.md §6.3). |
| Item 1 open: show 'no reasoning available' when the provider returns none | ⬜ not started | — | Decide. If yes, distinguish three cases: off, nothing returned, and redacted only. |
| Item 1 open: truncate long thinking in the view, keep the full text in the trace | ⬜ not started | — | Follow the assistant_text pattern: full text in the trace, capped in the views. |
| Item 1 open: a walkthrough probe on whether visible reasoning changes trust | ⬜ not started | — | Add the question to study/probes.md. |

## Item 2 · Affected-range redo

| Item | Status | Where | What is left |
|---|---|---|---|
| Item 2: re-run only the affected modules, keep the rest | 🟡 partial | feat/subgoal | Decide whether Redo also gets a selective mode. Decide what happens to files written by invalidated modules. Add a server-level test where completed, unaffected modules are kept. Merge subgoal. |
| Item 2: on conflict, the model writes a repair plan | 🟡 partial | feat/subgoal | Define and detect conflicts after a re-run, for example a kept module's files or tests broken. Have the repair address the conflict. Add approval before applying it. |
| Item 2 caution: do not port a dependency mechanism blind to bash writes and imports | ⬜ not started | — | Make 'affected' file-aware (2.prereq.file-deps) before selective re-run becomes a default. |
| Item 2 prerequisite / appendix: real file dependencies from checkpoint diffs, including bash, with evidence per path | 🟡 partial | main + feat/subgoal | Build write sets from checkpoint diffs, and read sets from read tools, bash parsing and optionally imports. Store module-to-module edges with evidence paths. Fix onInvalidate for repairs that keep files. |
| Item 2 prerequisite: non-linear rewind that keeps the kept modules' messages or a summary | ⬜ not started | — | Rebuild the branch keeping the kept turns or a summary, or adopt subgoal's no-rewind approach deliberately. |
| Item 2 open: what decides 'affected' | 🟡 partial | feat/subgoal | Make the team decision and record it in design.md Q4. The union option depends on 2.prereq.file-deps. |
| Item 2 open: re-check kept modules automatically | ⬜ not started | — | Re-run kept modules' tests and criteria after a selective re-run, and flag any that no longer hold. |
| Item 2 open: what counts as a conflict, and who approves the repair | 🟡 partial | feat/subgoal | Define a conflict. Show a pending repair at a boundary with accept and reject. |
| Item 2 open: an option next to conservative redo, or the new default (both conditions) | 🟡 partial | feat/subgoal | Decide. Add an equivalent Log control, or keep goal repair out of the study. Document the choice. |

## Item 3 · Skill / plugin (guest mode)

| Item | Status | Where | What is left |
|---|---|---|---|
| Item 3: own always-present entry tool enter_module_mode (pi first) | ⬜ not started | — | Write the tool, a session mode flag and a goal argument. Reconcile it with subgoal's triage and 2-call cap. Take the goal from the enter call, not from the first prompt. |
| Item 3: dormant state (defaultActive:false, no protocol in the system prompt) | ⬜ not started | — | Register the module tools inactive, inject only the trigger text, and measure the dormant token cost. |
| Item 3: on entry, setActiveTools turns on the module tools and the protocol returns as the tool result | ⬜ not started | — | Implement this in enter_module_mode.execute, keep the mode across turns, and add a faux test. |
| Item 3: extension starts the panel server (127.0.0.1 plus token) and opens the browser | ⬜ not started | — | Build an in-extension server fed by the extension's events, with a token, serving the built web app, and open ?run=<id>. |
| Item 3: plan_modules holds at the after-plan boundary (plan overview) | 🟡 partial | main + feat/subgoal | Build a gate inside the extension for guest mode. Decide whether the BFS calls' cost and latency are acceptable before the hold. |
| Item 3: correction via sendUserMessage(...,{deliverAs:'steer'}), Stop via ctx.abort() | 🟡 partial | main + feat/subgoal | Wire the guest controls inside the extension and track delivery. Fix known.note-queue first. |
| Item 3: /vcm-redo command dispatched via sendUserMessage(expandPromptTemplates) for a true rewind | ⬜ not started | — | Register the command, then restore with path limits, navigateTree, invalidate and re-prompt, and dispatch it from the panel. |
| Item 3: install with pi install (pi package) | ⬜ not started | — | Add the pi manifest and bundled web assets. Test pi install and document it. |
| Item 3: force or forbid the mode with /modules, --modules or a shortcut | ⬜ not started | — | Add the flag, the command (on/off/continue/stop/status) and session state. |
| Item 3 panel: open straight into the Modules view of the new run | 🟡 partial | main + feat/subgoal | Open it on entry, with the token and a guest flag. |
| Item 3 panel: hide Home's 'Start a run' box in guest mode | ⬜ not started | — | Add a mode flag and hide the form. |
| Item 3 panel: past runs reachable from a Runs entry in the bottom bar | 🟡 partial | main + feat/subgoal | In guest mode, point it at a runs list without the form, and list guest runs (listRuns reads runsDir only, manager.ts:84-105). |
| Item 3 panel: host mode keeps Home and the start box | ✅ done | main + feat/subgoal | Guard it once the guest flag exists. |
| Item 3 trigger: entering is easy and needs no approval | ⬜ not started | — | Comes with enter_module_mode. |
| Item 3 trigger: only the user can leave the mode | ⬜ not started | — | Add a mode flag that only /modules off or the panel clears, persisted across turns and reloads. |
| Item 3 trigger: a harness-side tripwire (suggest the mode on the second file edited outside it) | 🟡 partial | main + feat/subgoal | Decide suggest or force, and calls or distinct edited files. In guest chat a 2-call cap would push short requests into module mode. Point the tripwire at enter_module_mode. |
| Item 3 must: Checkpointer.restore limited to agent-changed paths, asking when the user changed them too | ⬜ not started | — | Use path-limited checkout plus deletion of files the agent created. Detect user changes and ask first. Add tests with a dirty user file. |
| Item 3 must: split prompt.ts into a short trigger text and the active protocol; drop 'required for every task' | 🟡 partial | feat/subgoal | Write the trigger text, move the protocol into the tool result, fix subgoal design.md §3, and re-record compliance. |
| Item 3 must: 'before module mode' segment backfilled from the session, with a baseline at the first edit | ⬜ not started | — | Backfill from ctx.sessionManager.getBranch() and take a baseline at the first edit through a dormant tool_call hook. |
| Item 3 must: terminal and panel controls with the extension as sole arbiter | ⬜ not started | — | Move the gate into the extension, add /modules continue\|stop\|status, record terminal input as interventions, and test the races. |
| Item 3 open: build Claude Code / Codex, or describe the mapping in the report | 🟡 partial | main + feat/subgoal | Decide (the review recommends describe), then move the table and its caveats into the final report. |

## Item 4 · Evaluation

| Item | Status | Where | What is left |
|---|---|---|---|
| Item 4: task-accuracy baseline, same model and tasks with vs without the protocol | 🟡 partial | main + feat/subgoal | Add a no-extension arm (record.ts --no-modules, and a second Harbor agent). Pick one protocol version. Run both arms on one fixed task list. |
| Item 4 metric: hidden-test pass rate | 🟡 partial | main + feat/subgoal | Batch over the tasks with N repeats per arm and aggregate the pass rate with CIs. |
| Item 4 metric: regressions | 🟡 partial | main + feat/subgoal | Copy the original tests over the workspace, require exit code 0, and report regressions separately. |
| Item 4 metrics: cost and tokens | 🟡 partial | main + feat/subgoal | Count planning and repair usage, and save one record per run. |
| Item 4 metric: wall-clock time | 🟡 partial | main + feat/subgoal | Add agent time to the benchmark output and aggregate per arm. |
| Item 4: baseline run and reported | ⬜ not started | — | Choose the tasks and N, run both arms, and write it up. |
| Item 4 part 2: UX comparison against Claude Code / Codex | ⬜ not started | — | Agree which framing holds and record it. |
| Option A: CC/Codex-styled transcript replicas over the same traces | ⬜ not started | — | Build them under §6.3 if chosen. |
| Option B: real Claude Code and Codex live on the same tasks | ⬜ not started | — | If chosen, use prompt_override and file_overlay seeds only. |
| Option C: A plus a few live B sessions | ⬜ not started | — | Depends on A and B. |
| Item 4 open: choose A/B/C; keep the Log view as a controlled condition? | 🟡 partial | main + feat/subgoal | Write the decision into next-steps.md and design.md §9. |
| Metrics: time to detect/localize a seeded bug, detection rate | ⬜ not started | — | Lock probe points, log answers with timestamps, and annotate where each seed surfaced. |
| Metrics: comprehension questions | ⬜ not started | — | See study.probes. |
| Metrics: intervention success (RQ3) | ⬜ not started | — | Depends on appendix.fork. Realistically cut. |
| Metrics: trust calibration | ⬜ not started | — | Define it (confidence vs correctness per probe) or drop it. |
| Item 4 open: participants and design given the timeline | 🟡 partial | main + feat/subgoal | Cut to 1–2 informal walkthroughs reported as feasibility. |
| Item 4 open: IRB status (email course staff) | ⬜ not started | — | Email staff before any walkthrough data is reported. |
| Item 4 open: offline trigger evaluation (~40 prompts, precision/recall) | ⬜ not started | — | Only if guest mode is evaluated. Cut. |

## Milestone open items

| Item | Status | Where | What is left |
|---|---|---|---|
| Milestone 7: 2 pilot tasks from public Python repos with hidden tests | 🟡 partial | feat/subgoal | Curate 2 tasks/<id>, or adopt chosen SWE-bench instances and make their traces openable. |
| Milestone 7: a subtler seeded failure that the strong model falls for | ⬜ not started | — | Design and verify one, for example a read_rewrite of an API detail. |
| Milestone 8: protocol compliance for 2–3 models | ⬜ not started | — | Run record.ts for 2–3 models × tasks × 2 and save a table, on the protocol version that will be merged. |
| Milestone 8: 1–2 informal walkthroughs with timing and notes | ⬜ not started | — | Write a short script and run 1–2 classmates. |
| Milestone stretch: revise/rewind demonstrated live on one task | ✅ done | main + feat/subgoal | None. |
| Milestone stretch: recorded file-dependency edges | 🟡 partial | main + feat/subgoal | Same as appendix.file-arcs. |
| Milestone stretch: run_tests tool (design Q5) | ⬜ not started | — | Cut. Bash parsing works. |
| Milestone report | ✅ done | feat/subgoal | Merge it to main if it is the submitted version. Its next-steps list (line 129) should match next-steps.md. |

## Study materials

| Item | Status | Where | What is left |
|---|---|---|---|
| study/protocol.md: session script | ⬜ not started | — | Write it to match the chosen conditions. |
| study/probes.md: probe questions per trace and probe point | ⬜ not started | — | Write probes and answer keys for the chosen traces. |
| study/rubric.md: scoring rubric, double-coded subset | ⬜ not started | — | Write after the pilot, or cut. |
| study/consent.md once IRB is settled | ⬜ not started | — | Ask about IRB, then write it. |
| Questionnaires: SUS and NASA-TLX (also next-steps metric 'workload') | ⬜ not started | — | Add them only if a real session runs. Keep participant data out of the repo. |

## Analysis

| Item | Status | Where | What is left |
|---|---|---|---|
| analysis/load.py: traces into tables | ⬜ not started | — | uv init, then write the loader, handling the subgoal tree plan events if merged. |
| Protocol compliance per run (% assigned, plan revisions, actions per module) | 🟡 partial | main + feat/subgoal | Compute it from saved traces so tables can be rebuilt without re-running models. |
| Study analysis: mixed-effects models, bootstrap CIs, plan fixed in advance | ⬜ not started | — | Reconcile, or cut for the course deadline. |

## Item 5 · Summary page

| Item | Status | Where | What is left |
|---|---|---|---|
| Item 5 Now: plan overview branch landed | ✅ done | main + feat/subgoal | Update next-steps.md, which still calls it a branch. |
| Item 5: summary opens when the run ends and works in replay | 🟡 partial | main + feat/subgoal | Decide page or card. Open it at run end even if a module is pinned. |
| Item 5 top level: final plan | 🟡 partial | main + feat/subgoal | Put the plan version, re-plans and user edits into the summary. Choose flat list or tree. |
| Item 5 top level: each module's outcome | 🟡 partial | main + feat/subgoal | Add a per-module list: status, finish summary, attempts and redos, dropped modules. |
| Item 5 top level: flags | ✅ done | main + feat/subgoal | Keep in whatever layout is chosen. |
| Item 5 top level: tests, verified vs claimed | 🟡 partial | main + feat/subgoal | Add a whole-run tests section and fix the verified attribution first. |
| Item 5 top level: interventions | ⬜ not started | — | List them with delivered/undelivered status and links. |
| Item 5 top level: files touched and the dependencies between them | 🟡 partial | main + feat/subgoal | Add the dependency map from 2.prereq.file-deps. |
| Item 5: drill from the summary into module, steps and diffs, then a step | 🟡 partial | main + feat/subgoal | Add module entries in the summary and a way back. |
| Item 5 open: equivalent end summary in the Log view | ⬜ not started | — | Decide whether the summary is part of the manipulation, then add a Log block or update design.md. |
| Item 5 open: separate page or expanded card | ⬜ not started | — | Decide and record it. |
| Item 5 open: module graph, file map, or both | ⬜ not started | — | Decide, then build. |

## Item 6 · Code-block detail

| Item | Status | Where | What is left |
|---|---|---|---|
| Item 6: live diff snippets in the running module's steps | 🟡 partial | main + feat/subgoal | Show snippets inline when an action ends. Give writes a real diff. Choose a per-step cap. |
| Item 6: map hunks to the enclosing def/class (ast or tree-sitter; includes the open question on symbol extraction) | ⬜ not started | — | Choose ast or tree-sitter and where it runs (the server has the checkpoints). Cheap first step: write '*.py diff=python' into the shadow repo's info/attributes. |
| Item 6: group changes in the card as 'symbol -> hunks' | ⬜ not started | — | Add symbol groups to FileView and ActView, and render them. |
| Item 6 open: step list, a new tab, or both | ⬜ not started | — | Decide, and freeze before recording study traces. |
| Item 6 open (summary table): how much fits in the card | ⬜ not started | — | Set the limits for symbol groups and inline snippets per step and per card. |
| Item 6 open: bash-made edits (diff the checkpoint instead) | 🟡 partial | main + feat/subgoal | Add per-step diffs after bash commands that write files (writesFiles), attached to that action. |
| Item 6 open: the Log view needs the same detail | 🟡 partial | main + feat/subgoal | Keep new detail in the shared StepDetail and ActView. |

## Known issues

| Item | Status | Where | What is left |
|---|---|---|---|
| Known: boundary-stop batch fix ('not committed') | ✅ done | main + feat/subgoal | Fix the stale wording in next-steps.md. |
| Known side effect: empty 'error' assistant message after a stopped batch | ⬜ not started | — | Accepted. Handle it only for TUI and guest hosts. |
| Known side effect: a skipped sibling gets 'No result provided' | ⬜ not started | — | Decide whether to pre-fill results. |
| Known side effect: messages queued during the hold land out of place (SDK host) | ⬜ not started | — | Fix together with known.note-queue. |
| Known OPEN: a held note followed by Stop or Redo is marked delivered; the queue is never cleared | ⬜ not started | — | Call session.clearQueue() on stop, revise and editGoal. Keep cleared notes undelivered or carry them explicitly. Add server tests. |

## Appendix

| Item | Status | Where | What is left |
|---|---|---|---|
| Appendix: require validation, and evidence per criterion on finish | 🟡 partial | feat/subgoal | Make validation required with no placeholders. Reject finish_module when a criterion lacks evidence, naming it in error.message. |
| Appendix validator: reject unknown and self dependencies | 🟡 partial | feat/subgoal | Give self dependencies their own message, add tests, and merge. |
| Appendix validator: reject cycles | ✅ done | feat/subgoal | Merge. Name the modules in the message and add a live-plan test. |
| Appendix validator: her splitting rules | 🟡 partial | feat/subgoal | Decide whether to adopt it, given the extra uncounted cost and the protocol change. Optionally add semantic checks. |
| Appendix validator: reason in error.message | ✅ done | feat/subgoal | Merge. Add a test that the agent sees the message. |
| Appendix checkpoint: snapshot before a redo | ⬜ not started | — | Take a pre-redo snapshot and record it as the discarded attempt's end state. |
| Appendix checkpoint: close attempts still open at run end | ⬜ not started | — | In endRun and stop, end active attempts with a final checkpoint and diff. |
| Appendix checkpoint: do not depend on the task's .gitignore | ⬜ not started | — | Snapshot with ignore rules off (-c core.excludesFile= plus --force, or an explicit list), and clean files the agent created in ignored paths. |
| Appendix: real file dependency arcs in the views | ⬜ not started | — | Draw recorded arcs with evidence paths in both views, after 2.prereq.file-deps. |
| Server hardening: bind 127.0.0.1 (also item 3 must-change) | ⬜ not started | — | One-line fix, plus an optional VCM_HOST. |
| Server hardening: check Host/Origin (also item 3 must-change) | ⬜ not started | — | Allowlist Host and Origin, require application/json, validate run ids, and add the guest token. |
| Server hardening: limit request bodies | ⬜ not started | — | Cap the body (413) and set a small maxPayload. |
| Server hardening: shut down cleanly | ⬜ not started | — | On a signal: stop runs, close attempts, end traces, dispose sessions, close WS and HTTP. |
| Appendix (later): fork a run from a recorded state (RQ3 matched-state) | ⬜ not started | — | Copy the session file and a checkpoint into a new run and resume it. Cut for the deadline. |
| Appendix (later): a redo preview | ❔ unclear | main + feat/subgoal | Confirm the meaning. The likely meaning is a dry run of a selective redo or repair, showing which modules re-run, which are kept and what happens to files, before it is applied. |

## Plan constraints

| Item | Status | Where | What is left |
|---|---|---|---|
| Plan constraint: finish protocol-changing items, and freeze items 1/5/6, before recording study traces | ⬜ not started | — | Pick the protocol (merge subgoal or not), then record and freeze the traces used for walkthroughs and the baseline. |

## Tasks

| Item | Status | Where | What is left |
|---|---|---|---|
| tasks/README: check that the untouched repo fails the hidden tests and a reference solution passes | ⬜ not started | — | Commit a reference solution and a check script for every task used in the baseline. |

## Evidence

Each item's file:line evidence, by id:

- **1.trace-event**: main:packages/extension/src/index.ts:352-357 and origin/feat/subgoal:packages/extension/src/index.ts:460-465 emit only assistant_text. contentText keeps only type==='text' (main:packages/extension/src/capture.ts:16-21). Re-grepped both refs for 'assistant_thinking|thinkingSignature|redacted|type === "thinking"' under packages/: empty. Thinking reaches only raw.jsonl through RAW_EVENTS (main run.ts:47, subgoal run.ts:55).
- **1.filter-redacted**: No filter on either ref (grep came back empty). pi block shape: ThinkingContent {thinking, thinkingSignature?, redacted?} (pi-ai types.d.ts:257-265). ToolCall.thoughtSignature (types.d.ts:276) must also stay out of args.
- **1.tie-tool-call**: Action has no thinking reference (main packages/protocol/src/model.ts:93-112). The tool_call hook records no message link (main index.ts:295-312). Feasible: the assistant message lists its toolCall ids, so the link can be exact.
- **1.log-view-row**: Only assistant_text becomes a 'say' row (main packages/web/src/model/panel.ts:1604-1618). Subgoal has no thinking row either.
- **1.modules-view-step**: steps() merges only actions, narration and notes (main panel.ts:922-1000). ModuleCard has no thinking step kind.
- **1.open.no-reasoning**: Not decided. 'no reasoning' appears only in docs/next-steps.md:61. AssistantMessage carries thinkingLevel and providerThinkingLevel (pi-ai types.d.ts:378-380), which could tell 'thinking off' apart from 'nothing returned'. VCM_THINKING defaults to medium (main config.ts:25).
- **1.open.truncate**: Not decided. oneLine() and capLines(400) (main format.ts:109) exist. assistant_text is stored untruncated (index.ts:355-356).
- **1.open.trust-probe**: study/ holds only README.md on both refs (git ls-tree).
- **2.selective-rerun**: Redo itself is still conservative on both refs: revise() at main run.ts:350-408 and subgoal run.ts:432-490 (attemptsAfter, restore, navigateTree). Subgoal adds a different path. edit_goal (protocol messages.ts GoalEdit) runs Run.editGoal (subgoal run.ts:376-426), then reviseGoal (index.ts:471-526), then repairGoalPlan (goal-repair.ts:30-313). The result is affected = changed modules plus their transitive dependsOn consumers (goal-repair.ts:288-297), and only those are invalidated (store.ts:344-357). Keeping completed modules is advisory only: the re-prompt says 'Do not repeat completed, unaffected modules' (run.ts:419-423), but start_module does not refuse to re-start one. Files are retained and there is no rewind. Tests: modules.test.ts:38 (extension level, keeps completed work) and run.test.ts:133 (server level, at after_plan with no attempts).
- **2.repair-plan**: A model call outside the conversation repairs the goal tree as JSON (goal-repair.ts:66-75, via planningJson index.ts:189-211). It is transactional: on failure the old plan is kept (run.test.ts:196). It is triggered by a user goal edit, not by a detected conflict. goal-repair.ts reads no fileChanges or checkpoints. It commits immediately (index.ts:517-523).
- **2.caution**: Subgoal ports exactly that: scope and affected come only from dependsOn (goal-repair.ts:49-63, 116-146, 288-297). Files are kept ('The workspace files were retained', run.ts:422), so kept modules can depend silently on rewritten code.
- **2.prereq.file-deps**: Raw data exists, unchanged since before the branch. finish_module diffs start against end checkpoints (main index.ts:262-279, Checkpointer.diff checkpointer.ts:59-69), which includes bash writes, but only the audit and the Diff tab use it. FileDependencyTracker (main protocol reduce.ts:290-318) uses args.path and edit/write fileChanges only. It keeps one label per pair, not a list of evidence paths. onInvalidate assumes files were restored (reduce.ts:313-317), which is false after a subgoal goal edit.
- **2.prereq.rewind**: Both refs call navigateTree(startEntryId, {summarize:false}) (main run.ts:388, subgoal run.ts:470). Subgoal editGoal does not rewind at all (run.ts:389-423).
- **2.open.affected**: Decided only implicitly in subgoal code: dependsOn only, plus LLM-chosen related nodes (goal-repair.ts:64-75, 288-297). design.md Q4 is not updated on either ref.
- **2.open.recheck**: Only prompt text asks for it ('Reuse valid work…', subgoal run.ts:422). No code re-runs a kept module's validation or tests.
- **2.open.conflict-approval**: There is no notion of a conflict. The repair is committed first (index.ts:517-523), then the run holds once at the next before_start (run.ts:414-417). It cannot be accepted or rejected as a unit.
- **2.open.option-or-default**: Subgoal made it a separate control: GoalDetails 'Change' sends edit_goal (web controls.ts changeGoal), next to the unchanged Redo. It exists only in the Modules view: LogView.tsx is not in the branch diff, which breaks §6.3 equivalence.
- **3.enter_module_mode**: Re-grepped both refs for 'enter_module_mode|defaultActive|setActiveTools|registerCommand|registerFlag|registerShortcut|sendUserMessage|expandPromptTemplates|deliverAs' under packages and evals: empty. Subgoal goes the other way: an always-on protocol with model self-triage (prompt.ts:7) and a block on the third pre-plan call (index.ts:404). Subgoal also takes the plan goal from the first user prompt (index.ts:255, 271). It is reset only by a goal repair (index.ts:524), never by a new prompt, which breaks chat use.
- **3.dormant**: No defaultActive on either ref. The protocol is injected on every before_agent_start (main index.ts:170, subgoal :256). Subgoal's protocol grew from 357 to 583 words (wc -w prompt.ts).
- **3.activate**: No setActiveTools on either ref. The protocol reaches the model only through the system prompt.
- **3.panel-server**: The extension has no http, ws or browser-open code. The server is a separate process that serves only /api and /ws (main main.ts:41-72); the UI needs the Vite proxy. There is no token. cli.ts only appends a trace (main cli.ts:14-28).
- **3.after-plan-hold**: Host mode works: main index.ts:182-185 calls gate('after_plan'), and BoundaryGate holds on the first plan (boundary-gate.ts:39-41; VCM_PAUSE_AFTER_PLAN config.ts:31). Subgoal runs the BFS tree model calls before the hold (index.ts:271-283). The stock-CLI entry never holds (cli.ts:23-25).
- **3.controls**: Only the host-mode SDK equivalents exist: main run.ts:287 session.steer, :330 and :341 session.abort, and the same on subgoal. The extension's own halt() calls ctx.abort() (main index.ts:146-150). sendUserMessage and deliverAs are not on either ref.
- **3.vcm-redo**: No registerCommand or expandPromptTemplates on either ref. Redo is host-only (main run.ts:387-388, subgoal :469-470).
- **3.pi-install**: packages/extension/package.json has no 'pi' manifest (same on both refs). The only entry is pi -e cli.ts. Harbor ships the whole server instead (evals/harbor/vcm_harbor/install.sh).
- **3.modules-command**: No registerCommand, registerFlag or registerShortcut. Subgoal's requirePlan (host.ts, index.ts:257-259) forces a plan, but only for the benchmark.
- **3.panel-entry.modules-view**: The ?run=<id> route already defaults to modules (main App.tsx:62-72, 119-127); App.tsx is unchanged on subgoal. Nothing opens that URL.
- **3.panel-entry.no-start-box**: Home always renders the start card (main Home.tsx:143-148). ServerInfo has no mode field (main.ts:45-49). There is no guest flag in web.
- **3.panel-entry.runs-entry**: A 'Runs' button already exists (main Harness.tsx:72-77) and predates the plan (present at 876e11b). It returns to Home with the start box. The bar is labelled 'Harness controls (not part of the product)' (Harness.tsx:67).
- **3.panel-entry.host-keeps-home**: This is current behaviour (main Home.tsx:143-148, App.tsx:128-129).
- **3.trigger.easy-entry**: There is no entry tool. Subgoal makes module mode the default instead (prompt.ts:1-20, index.ts:404).
- **3.trigger.user-only-exit**: Neither ref has a mode state or exit path. Subgoal binds the agent to the plan (gate index.ts:407-409, endRun error run.ts:253-256), but that is not a user-controlled mode.
- **3.trigger.tripwire**: There are two different partial versions. main: UNPLANNED_REMINDER is appended to every file change before a plan (main index.ts:42-43, 336-347), which suggests planning at the first write. subgoal removes that reminder (index.ts:446-451) and instead hard-blocks the third tool call of any kind before a plan with PLAN_REQUIRED (index.ts:58-59, 225, 254, 404, 410). It forces rather than suggests, and counts calls rather than distinct files.
- **3.must.checkpointer-restore**: It runs reset --hard and clean -fd on the whole tree (main checkpointer.ts:72-75, subgoal :77-80). Subgoal's in-place workspace option (run.ts:45-46, 90, 133) runs on a real repo, which makes this riskier (no redo path in the benchmark today).
- **3.must.prompt-split**: Main still says 'required for every task, however small' (main prompt.ts:6). Subgoal drops it and adds simple-task routing (prompt.ts:7), but it is still one always-injected protocol (index.ts:256), now 583 words. Subgoal's design.md:122 says the contract is added only 'for complex requests', and design.md:131/161 still say 2–7 modules. Both contradict its code.
- **3.must.before-mode-segment**: No backfill on either ref. The baseline is taken only at Run.create (main run.ts:121). The pre-plan station exists (Metro.tsx preWorking, ModuleCard.tsx 'Before the plan was made') but shows only traced actions.
- **3.must.two-surfaces**: The arbiter is the server's BoundaryGate. decide() is first-wins for one surface only (boundary-gate.ts:64-67). No /modules command, and no input hook (the extension hooks only before_agent_start, tool_call, tool_result and message_end).
- **3.open.other-harnesses**: Only the mapping table exists, in the plan (docs/next-steps.md:134-143). No decision is recorded and nothing is built. Subgoal midway-report.tex:129 lists packaging for Claude Code, Codex and pi as a next step.
- **4.1.arms**: Only the with-protocol arm exists. The extension is always loaded (main session.ts:43) and record.ts has no switch to turn it off (record.ts:20-29). Harbor defines one agent (agent.py VCMAgent) that forces a plan (benchmark.ts:31-32 requirePlan and gateEdits). Subgoal also turns the gate on by default (config.ts VCM_GATE_EDITS !== '0', run.ts:129), which is another protocol change.
- **4.1.pass-rate**: Single runs only: grade.py:125-140 is called from record.ts:61-75. Only toy-shop-discounts has hidden tests. The Harbor launcher runs exactly one task and one trial (run.py:44-85, 89-94).
- **4.1.regressions**: grade.py:131 runs the workspace's own, possibly edited, visible tests. :137 ignores the exit code (the midway report admits this, midway-report.tex:95). Harbor folds PASS_TO_PASS into the reward (run.py:99).
- **4.1.cost-tokens**: record.ts:103-104 reads stats.json. On subgoal, planningJson drops response.usage (index.ts:196-210), and benchmark.ts:83 says planning calls are not included. That undercounts the protocol arm. record.ts only prints and never saves.
- **4.1.time**: record.ts:105 computes minutes from the trace and is unchanged on subgoal. The benchmark summary.json (benchmark.ts:65-84) and run.py summarize() have no time.
- **4.1.results**: No results on either ref. The 42 local runs/ dirs (git-ignored) are all with-protocol. Subgoal midway-report.tex:101 lists the baseline as planned.
- **4.2**: Nothing on either ref. The subgoal midway report reframes it as a modular view vs a chronological transcript, and stock pi CLI for RQ3 (midway-report.tex:101). That conflicts with next-steps.md:183-185.
- **4.2.optionA**: Only LogView, RawView and the Modules components exist. The report says 'transcript replicas remain to be built' (midway-report.tex:101).
- **4.2.optionB**: Nothing launches them. read_rewrite seeds need pi's tool_result hook.
- **4.2.optionC**: Neither A nor B exists.
- **4.open.choose-condition**: The Log view exists as a condition (main LogView.tsx:2), and study=1 hides the view switch (Harness.tsx:78). The midway report effectively picks Log or transcript plus stock pi. next-steps.md:209 is still open.
- **4.metrics.detect-localize**: Seeds are annotated (toy task.yaml:32-70), but there is no participant logging. The scrubber still renders in study mode (main Harness.tsx:95), so traces are not locked to probe points.
- **4.metrics.comprehension**: Only the probe types in design.md §9.1 exist. There is no probes.md.
- **4.metrics.intervention-success**: No matched-state resume, budgets or requirement-to-test map. The midway report says these remain to be built (midway-report.tex:101).
- **4.metrics.trust**: grep 'trust|calibrat' over design.md and midway-report.tex is empty on both refs. It appears only in next-steps.md:203-205.
- **4.open.participants**: Decided on paper only: a pilot of 3–4 and 12–16 within-subject (main design.md §9.3; subgoal midway-report.tex:104). Nobody is recruited. Dec 4 is the last day of classes.
- **4.open.irb**: No consent.md, and design.md Q8 is open. midway-report.tex:129: 'Human-subjects requirements remain open'.
- **4.open.trigger-eval**: No guest mode. Subgoal's host triage (prompt.ts:7, 2-call cap) could be scored, but there is no task set or scorer.
- **milestone.7.public-tasks**: main tasks/ has only toy-shop-discounts and snake-game (both dev). Subgoal substitutes SWE-bench Verified through Harbor (evals/harbor), one instance per job, with no seeded variants, and its traces are not listed by RunManager (manager.ts:86-89).
- **milestone.7.subtle-seed**: Only the omitted-requirement and misleading-doc variants exist (toy task.yaml:32, :53). read_rewrite is implemented (tasks.ts) but unused.
- **milestone.8.models**: There are numbers for one model only (milestone.md:21; local runs are claude-sonnet-5.5 or scripted). record.ts --model allows more.
- **milestone.8.walkthroughs**: No notes or script on either ref. midway-report.tex:126 and :129 say no participant study has run yet.
- **study.protocol**: Absent on both refs (ls-tree shows study/README.md only).
- **study.probes**: Absent on both refs.
- **study.rubric**: Absent on both refs. The midway report plans Cohen's kappa (midway-report.tex:101).
- **study.consent**: Absent on both refs. Blocked on 4.open.irb.
- **study.questionnaires**: No instrument files on either ref. Cited in midway-report.tex:104.
- **analysis.load**: analysis/ holds only README.md on both refs, with no uv project.
- **analysis.compliance**: Computed in TypeScript at record time (main record.ts:77-107), printed, and never saved. Unchanged on subgoal. Nothing under analysis/. The benchmark summary.json has no assignment % (benchmark.ts:65-84).
- **analysis.mixed-effects**: No code. The specs diverge: design.md §9.3 treats task as a random intercept, while midway-report.tex:106 treats it as a fixed effect.
- **5.now.plan-overview**: efaddd2 and bde9da7 are ancestors of main and subgoal. PlanOverview renders at main App.tsx:328. Subgoal rewrites it as a goal tree with contract edits (PlanOverview.tsx, GoalDetails.tsx).
- **5.page**: It is a card, not a page. summary exists only when the run is not live (main panel.ts:1231), and Work renders RunSummary when no card is selected (ModuleCard.tsx:143-147). In replay it appears only once the scrubber reaches run_ended. RunSummary predates the plan (at 876e11b) and is unchanged on subgoal.
- **5.final-plan**: RunSummary has no plan (main ModuleCard.tsx:901-964). The final plan is visible only through the folded PlanOverview above (panel.ts:1239-1272). Subgoal turns it into a goal tree.
- **5.module-outcomes**: There is no per-module field in SummaryView (main panel.ts:514-527). Outcomes appear only as Metro glyphs and overview statuses (the comment at ModuleCard.tsx:896-900 says this is deliberate).
- **5.flags**: SummaryView.flags (main panel.ts:1844). SummaryFoot renders each flag as a button to its station, plus audit pills (ModuleCard.tsx:972-1037).
- **5.tests-verified-vs-claimed**: Not in the summary: SummaryView has no tests field. Per module, CriteriaList separates 'Met · tests show it' from 'Agent says met' (main ModuleCard.tsx:361-391). The teammate's report says this marking is unreliable: a passing test can mark unrelated criteria verified, and a no-change attempt can count as verified (subgoal midway-report.tex:121).
- **5.interventions**: SummaryView and RunSummary have none. Interventions are recorded (state.interventions) but shown only in popovers, Steps and Log rows.
- **5.files-and-dependencies**: Files are done: summary() sums per path with modules and audit command changes (main panel.ts:1818-1850), rendered at ModuleCard.tsx:937-959. Dependencies are missing: the web never reads state.dependencies (grep empty on both refs), and edges are declared-only (panel.ts:1197-1198).
- **5.drill-down**: A file row opens the last module that changed it (ModuleCard.tsx:944-947). A flag opens its station. Module card Steps and StepDetail exist (641-833). The summary has no module list. Esc is the only way back.
- **5.log-parity**: The Log ends with only 'Run finished' and an Audit row (main panel.ts:1699-1760). design.md:289 and §6.3 declare the summary Modules-only, which conflicts with the plan.
- **5.open.page-vs-card**: Not decided. Only the card exists.
- **5.open.high-level-design**: Not decided. Only declared Metro arcs exist, and subgoal's tree is declared too.
- **6.plan.live**: This predates the plan. Edit patches are captured (main capture.ts:42-51) and sent live in action_ended (index.ts:327-334), then parsed into ActView.diff (panel.ts:840-859, capped by capLines at :886). Hunks show only when the user expands a step (ModuleCard.tsx:641-655; toggleStep is manual, ui.ts:743-745). Writes have no patch (capture.ts:49) and render as an all-added file from args.content, truncated at 20k characters (capture.ts:4, 32-39).
- **6.plan.grouping**: Re-grepped both refs for 'import ast|ast\.parse|tree-sitter|FunctionDef' over *.py, *.ts and *.mjs: empty. Hunk parsing exists only for counts and display (derive.ts:429-460). There is no diff=python driver in the shadow repo (checkpointer.ts:43 writes only info/exclude).
- **6.plan.card**: The Diff tab and Facts group by file only (main ModuleCard.tsx:599-611, 421-431).
- **6.open.where**: Not decided. TABS is unchanged on both refs.
- **6.open.card-fit**: No reviewer covered it. No decision. The only limit is capLines(max=400) (main format.ts:109), applied to step and file diffs (panel.ts:886-887, 919).
- **6.open.bash-edits**: At module level only: once an attempt ends, fileStats uses the checkpoint diff, which includes bash (derive.ts:462-479). While it runs, only edit and write patches count (480-484). Bash steps never carry a diff (panel.ts:843). Bash changes outside modules reach the audit with a patch (run.ts:439-442).
- **6.open.log-parity**: The Log row detail reuses StepDetail (main LogView.tsx:19, 331-334), so per-action diffs already match. Nothing new exists yet to mirror.
- **known.boundary-stop-fix**: Committed as e0db0b8 (2026-11-06 18:15:23, the same second as 876e11b), which is an ancestor of both refs. halt() and HALTED_REASON are at main index.ts:50, 144-150 and 296. Tests: modules.test.ts:199 (subgoal :501) and server run.test.ts (subgoal :378). Tests were not run.
- **known.boundary-stop-fix.side-effect-empty-error**: Not handled. The server masks it with stopRequested (main run.ts:235-240).
- **known.boundary-stop-fix.side-effect-no-result**: No code addresses it.
- **known.boundary-stop-fix.side-effect-sdk-queue**: Re-grepped 'clearQueue|clearSteering|getSteeringMessages' on both refs: empty.
- **known.note-queue**: stop() and revise() abort without clearQueue (main run.ts:333-344, 350-408). markDelivered (263-271) fires on text match. Subgoal's editGoal repeats the pattern (run.ts:389-423).
- **appendix.validation**: Optional on both refs (main index.ts:66, 86-94; subgoal :89-91, 141-149). Subgoal only auto-fills planned criteria: live-plan.ts:84 falls back to node.output or 'Verify <goal>' (an explicit [] stays empty), and goal-repair.ts:248 does the same. Subgoal modules.test.ts:248 finishes without evidence and :252 without any validation, and both pass. Evidence is requested only in the prompt (prompt.ts:46-47).
- **appendix.validator.unknown-self-deps**: main store.plan drops them silently (main store.ts:123). Subgoal buildLivePlan throws 'Unknown or ambiguous prerequisite' (live-plan.ts:103-106). A self dependency surfaces only as the generic cycle error (113-118). store.plan still filters silently (subgoal store.ts:190). There is no test for either case.
- **appendix.validator.cycles**: live-plan.ts:111-118 'Plan tree contains cyclic dependencies.' and goal-repair.ts:303-307 (tested at goal-repair.test.ts:167). Nothing on main.
- **appendix.validator.splitting**: Ported as regeneration, not validation. The BFS decomposer makes one model call per node (plan-tree.ts:93-145) under PLAN_TREE_RULES (prompt.ts:2-20). Only structural rules are checked: at least 2 children (plan-tree.ts:187-189), repeats (133-137), depth and size (98-131), specs (161-177), linkGoalTree (store.ts:40-75). The 2–7 cap is gone (maxItems 200).
- **appendix.validator.error-message**: All failures throw inside plan_modules.execute with the reason in the text (subgoal index.ts:270-283; live-plan.ts:105, 117; plan-tree.ts:130-136, 176, 182-189). Nit: many come from the internal planning-model output (validateDecision, JSON.parse at index.ts:205), which the agent cannot fix except by retrying.
- **appendix.checkpoint.snapshot-before-redo**: restore() with no snapshot first (main run.ts:387, subgoal :469). editGoal invalidates the active attempt with no end checkpoint (subgoal index.ts:515-523).
- **appendix.checkpoint.close-open-attempts**: endRun never ends a running attempt (main run.ts:232-243, subgoal 252-267). The reducer's run_ended leaves it running (reduce.ts:248-253). The only exception is subgoal editGoal's finally after a failed repair (run.ts:401-405).
- **appendix.checkpoint.gitignore**: snapshot runs 'git add --all' with GIT_WORK_TREE (main checkpointer.ts:47-49), which honours the workspace's .gitignore and the user's global excludes, because the env is inherited (22-30). restore uses 'clean -fd' without -x (74).
- **appendix.file-arcs**: Arcs come from declared dependsOn only (main panel.ts:1197-1198). state.dependencies is never read by the web on either ref.
- **appendix.server-hardening.bind**: server.listen(config.port, cb) passes no host (main and subgoal main.ts:112; re-grepped, no 127.0.0.1 in server src).
- **appendix.server-hardening.host-origin**: No header checks in HTTP (main.ts:41-70), and the WS has no verifyClient (72). readBody JSON-parses any content type (35-39), so a cross-site text/plain POST can start a paid run. The run id is decoded and joined into runsDir (main.ts:64-65, manager.ts:80-81), and WS subscribe passes runId the same way (main.ts:89), so path traversal is possible.
- **appendix.server-hardening.body-limits**: readBody has no cap (main.ts:35-39). WebSocketServer has no maxPayload (72).
- **appendix.server-hardening.shutdown**: main.ts has no signal handlers. Signals are handled only in subgoal's headless benchmark-cli.ts:23-24.
- **appendix.fork**: Re-grepped 'fork|matched.state|fromRun|SessionManager.open' over packages and evals on both refs: empty.
- **appendix.redo-preview**: A conservative consequence preview, redoPreview(), exists (main panel.ts:623; Editors.tsx:136; panel.test.ts:440). It already existed at the plan commit (git show 876e11b:packages/web/src/model/panel.ts), so it is not what the appendix asks to port. Nothing previews subgoal's goal repair: GoalDetails.tsx:235 only says related goals 'will be reviewed', and the affected set is committed on save.
- **meta.protocol-freeze**: No reviewer covered it (next-steps.md:27-30, 306-307). No study traces are frozen. Subgoal changes the agent protocol: a BFS plan tree with extra model calls (index.ts:271-283), the gate on by default (config.ts, run.ts:129), a 2-call pre-plan cap (index.ts:404) and no 7-module cap. The 42 local runs therefore use main's protocol.
- **milestone.stretch.live-rewind**: No reviewer covered it. revise() is on main run.ts:350-408. Subgoal midway-report.tex:126 reports a live Snake run that used Redo (a claim from the report; no recorded run was checked).
- **milestone.stretch.recorded-deps**: No reviewer covered it. The reducer derives 'recorded' edges (main reduce.ts:257-268, 290-318), but nothing in web renders them.
- **milestone.stretch.run_tests**: No reviewer covered it. Recommended at main docs/design.md:475-476. 'run_tests' does not appear in packages on either ref.
- **milestone.report**: No reviewer covered it. docs/midway-report.tex exists only on origin/feat/subgoal. Parts are stale against that branch's own code: line 111 still says 'two to seven modules'.
- **tasks.reference-solution**: No reviewer covered it as its own item. tasks/ has no reference solution for toy-shop-discounts (ls-tree: task.yaml, repo/, hidden_tests/ only). The midway report repeats the requirement (midway-report.tex:95).

## Corrections the verifier made

- 3.trigger.tripwire: where subgoal -> both. main already has a harness-side 'suggest planning' tripwire: UNPLANNED_REMINDER is appended to every file change before a plan (main index.ts:42-43, 336-347). Subgoal removed it (index.ts:446-451) and replaced it with a hard block on the third pre-plan call. So these are two different partial versions, not a subgoal-only feature.
- appendix.redo-preview: partial (main) -> unclear. redoPreview() was already in panel.ts at the plan commit 876e11b, so it cannot be the 'later' item the appendix lists as worth porting. Nothing previews the selective or goal-repair path.
- 3.enter_module_mode evidence: subgoal's userRequest is not 'never reset'. reviseGoal sets it to revised.tree.goal (subgoal index.ts:524). It is never reset by a new user prompt, so the chat-mode problem stands.
- 2.selective-rerun evidence: skipping completed, unaffected modules is advisory only (prompt text at run.ts:419-423); start_module does not refuse them. There is also an extension-level test (subgoal modules.test.ts:38), not only goal-repair.test.ts. The status stays partial.
- 5.tests-verified-vs-claimed: still partial, but the per-module 'tests show it' marking is itself unreliable per the teammate's report (subgoal midway-report.tex:121: a passing test can mark unrelated criteria verified, and a no-change attempt can count as verified).
- appendix.validator.error-message: still done on subgoal, with a nit. Many of the new errors come from the internal planning-model calls (plan-tree validateDecision, JSON.parse at index.ts:205), so the agent can only retry, not fix its input.
- appendix.validation evidence: subgoal modules.test.ts:248 passes validation without evidence. The finish with no validation at all is at :252. The conclusion is unchanged.
- 3.must.prompt-split evidence: subgoal docs contradict its code in more places than design.md:122. design.md:131 and :161 still say plan_modules takes 2-7 modules, while the code allows maxItems 200 with no cap.
- 4.1.arms evidence: added that subgoal also turns the module gate on by default (config.ts VCM_GATE_EDITS !== '0'; run.ts:129 gateEdits ?? true). That is another protocol change that affects comparison with the recorded runs.
- WHERE normalized: features from before the merge base that are unchanged on subgoal are marked 'both' instead of 'main'. Affected ids: 6.plan.live, 6.open.bash-edits, 6.open.log-parity, 2.prereq.file-deps, 3.controls, 3.open.other-harnesses, 4.1.time, analysis.compliance, and 5.page/5.module-outcomes/5.flags/5.tests-verified-vs-claimed/5.files-and-dependencies/5.drill-down. 'subgoal' now means only on the unmerged branch.
- Deduplicated: 3.must.server-bind-origin merged into appendix.server-hardening.bind and .host-origin; 4.metrics.nasa-tlx merged into study.questionnaires; 6.open.symbol-extraction merged into 6.plan.grouping.
- appendix.server-hardening.host-origin evidence: the WS subscribe message also passes an unvalidated runId into manager.trace (main main.ts:89), so the path issue exists over WS as well as HTTP.
- Everything else checked against the cited code held. Done and partial items I re-read at the cited lines: 6.plan.live, 6.open.bash-edits, 6.open.log-parity, all item 2 partials, appendix.validator.*, 3.after-plan-hold, 3.controls, 3.panel-entry.*, 4.1.*, milestone.7.public-tasks, analysis.compliance, 5.*, known.boundary-stop-fix (e0db0b8 is an ancestor of both refs). Not-started items I spot-checked with my own greps on both refs: thinking, guest APIs, clearQueue, listen host/verifyClient/maxPayload/signals, study/ and analysis/ files, ast/tree-sitter, fork/matched-state, trust/calibrat, run_tests.
