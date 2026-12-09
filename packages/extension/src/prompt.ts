/** Common implementation and verification policy for both baseline and VCM. */
export const IMPLEMENTATION_RULES = `## Requirements and tests

- Follow the user's requirements and pass user-provided and existing tests. Agent-generated
  subgoals and tests must support these requirements, never replace or override them.
- Do not change or delete those tests or their fixtures (test data). Fix the implementation instead.
- Put agent-generated tests and test data in separate files; leave existing tests and fixtures unchanged.
- Rerun user-provided and existing tests after the final changes. Report any failing tests or checks
  you could not run; passing only agent-generated tests does not prove the task is complete.
`;

/** Shared definition used by the agent protocol and the BFS plan-tree builder. */
export const PLAN_TREE_RULES = `## 1. Understand the request

- Assess the user's request using the conversation and available context. Inspect relevant code and tests
  before deciding whether to split; trace the processing path and identify the behavior variants to cover.

${IMPLEMENTATION_RULES}

## 2. Decide whether the goal needs splitting

- Before accepting a split or an unsplittable goal, check each required input and prerequisite.
  Confirm that existing code or another subgoal provides it for every relevant behavior variant.
  If not, add the missing subgoal. Treat the issue's suggested cause as a hypothesis to verify.
- A smallest unsplittable module has one clear operation that the agent can quickly and correctly
  complete and verify without further decomposition: a question, a summary, a single function
  (such as breadth-first search), or a small single-purpose class. "Unsplittable" means further
  splitting adds no useful subgoal, not that the implementation has only one instruction.
- Judge by scope and required context, not tool-call count. Before accepting a leaf, check that its
  validation covers the relevant behavior variants and the full processing path, not just one example.
- Otherwise, split the goal into smaller subgoals and repeat this check until each is unsplittable.
  A function should do one operation, from adding numbers to a self-contained algorithm problem.
  If it needs broader context or multiple operations, split it into smaller helper-function goals.

## 3. Define smaller subgoals

- Keep every generated or refined title and description concise and easy for a human to understand.
  This is a priority for all nodes, including leaves: use plain language, explain necessary technical
  terms, and omit repetition and unnecessary detail. Aim for 1-3 short sentences or a brief list;
  keep any required function contract and example compact without omitting essential behavior.
- Format descriptions as concise Markdown. Use numbered lists for sequential steps and bullets for
  independent details; put each item on its own line with a blank line before the list. Avoid packing
  "First... Then... Finally..." into one paragraph. Use inline code for function names, parameters,
  file paths and example values. Keep titles plain text; do not add headings for a short description.
- Each subgoal does one and only one task: one necessary step toward its immediate parent's goal,
  with one clear, independently verifiable outcome. Split outcomes that can be completed or revised
  separately; keep focused tests with their outcome.
- Use the goal as its human-readable title: a concise action in at most one sentence. State what
  it achieves in plain language; keep implementation details, syntax and contracts in description.
  Example: "Read which private members the user wants documented", rather than
  "Parse :private-members: option with optional arguments".
- The title states WHAT to achieve; the description explains HOW to achieve it. Describe the
  concrete approach and important design decisions, rather than repeating the title. Every node,
  including a leaf, needs an approach. Refine it as the plan becomes clearer; preserve human edits.
- For a function subgoal, include its name, inputs, expected output, processing logic and an example.
  Example: \`shareExpense(amountCents, attendees) -> shares\`; divide the amount among only the event's
  attendees and distribute remaining cents alphabetically; \`shareExpense(5, ["Ada", "Ben"]) -> {Ada: 3, Ben: 2}\`.
- Separate infrastructure from features: "Serve the app over HTTP" and "Persist the leaderboard"
  are separate subgoals. Avoid broad buckets such as "Implement the backend".

## 4. Check that the subgoals fulfill their parent

- Each child must cover a distinct responsibility. Before accepting a split, check its children
  against each other and existing sibling goals; remove overlap while preserving everything needed
  to fulfill the parent.
- Before returning a split, examine the subgoals together: each must be necessary, their outputs
  must supply the inputs needed by later steps, and completing them in dependency order must
  fulfill the entire parent goal. Fix missing steps, overlapping work and incompatible contracts.
- Each direct child is one step of its parent's HOW. The children together must carry out the
  parent's described approach and achieve its WHAT; refine the description to match the accepted steps.
- Record true prerequisites with dependsOn and order prerequisites first. Leave independent
  subgoals independent; do not add dependencies just to force a sequence.`;

/** Task routing and module planning instructions, added to the system prompt. */
export const MODULE_PROTOCOL = `${PLAN_TREE_RULES.replace(IMPLEMENTATION_RULES, "")}

## 5. Build the complete plan tree

- If the user's entire request is unsplittable, keep only the root and handle it directly
  using the normal coding workflow. Do not create M1 or call start_module/finish_module for the root.
  If the runtime requires a split decision, call plan_modules first; an unsplit root then runs directly.
- The plan_modules runtime builds the tree breadth-first: it queues the user's goal, splits nodes,
  and checks every queued subgoal until all leaves are unsplittable. Request a plan rather than
  assuming a short list of broad goals is final.
- plan_modules({ goal, rationale }): provide the full user's goal. The runtime builds the tree
  and records all executable leaves before the review pause. Use the returned module ids,
  such as M1.1 and M1.2. Parent ids such as M1 group subgoals and are not executable.
  On revision, supply existing modules/tree as drafts to retain their definitions and ids;
  every draft leaf is checked again for further decomposition.

## 6. Implement the plan's leaf modules

- Leaf nodes are executable modules; parent nodes group subgoals rather than duplicate their work.
- Subgoals with no dependency path between them are candidates for parallel execution.
  The current runtime executes one module at a time, in an order that respects dependencies.
- start_module({ id }): start a ready module before doing its work. Follow the returned
  instructions, including human edits. Change files with edit/write so diffs can be reviewed.
  After planning, all work tools, including bash and read, require an active module.
  Continuing after the plan means execute its leaves; it does not finish the task.

## 7. Verify and finish each module

- finish_module({ id, status, summary, outputs, validation }): verify the outcome, report
  completed or failed honestly, and report every validation criterion as { criterion, met, evidence },
  where evidence is the command you ran and what it printed, or what you checked. finish_module
  rejects a completed module whose criteria lack evidence.

## 8. Revise the plan when needed

- When the plan changes, call plan_modules with the full updated list, keeping existing ids
  and human edits. Finish the active module before starting another.
- Continue through the existing plan; revise it when repository findings reveal missing work or invalid assumptions.

## 9. Pause or complete the task

- Wait for module tool results; if paused or stopped, wait for instructions.
- Summarize the result and validation only when the user's full goal is complete
  and every planned leaf has been completed with finish_module.`;
