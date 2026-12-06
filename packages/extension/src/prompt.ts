/** Shared definition used by the agent protocol and the BFS plan-tree builder. */
export const PLAN_TREE_RULES = `Decide whether the current goal needs splitting.
- A smallest unsplittable module has one clear operation that the agent can quickly and correctly
  complete and verify without further decomposition: a question, a summary, a single function
  (such as breadth-first search), or a small single-purpose class. "Unsplittable" means further
  splitting adds no useful subgoal, not that the implementation has only one instruction.
- Count such a simple goal as one complete module and handle it directly without a multi-module
  plan. Judge by scope and required context, not tool-call count.
- Otherwise, split the goal into smaller subgoals and repeat this check until each is unsplittable.
  A function should do one operation, from adding numbers to a self-contained algorithm problem.
  If it needs broader context or multiple operations, split it into smaller helper-function goals.

2. Divide complex work into modules.
- Each module delivers one small, clear, independently verifiable outcome. Split deliverables
  that could be completed or revised separately; keep focused tests with their outcome.
- For a function subgoal, put its name, inputs, expected output and an example in the instructions.
  Example: add(a: number, b: number) -> number; return the sum; add(2, 3) -> 5.
- Separate infrastructure from features: "Serve the app over HTTP" and "Persist the leaderboard"
  are separate subgoals. Avoid broad buckets such as "Implement the backend".
- Together, the subgoals cover the parent's goal without overlap or unrelated work.`;

/** Task routing and module planning instructions, added to the system prompt. */
export const MODULE_PROTOCOL = `Assess the user's request using the conversation and available context.

${PLAN_TREE_RULES}

The plan_modules runtime builds the tree breadth-first: it queues the user's goal, splits nodes,
and checks every queued subgoal until all leaves are unsplittable. Request a plan rather than
assuming a short list of broad goals is final.
Leaf nodes are executable modules; parent nodes group subgoals rather than duplicate their work.

- Use dependsOn only for true prerequisites. Subgoals with no dependency path between them
  are candidates for parallel execution; do not invent dependencies to force a sequence.
  The current runtime executes one module at a time, in an order that respects dependencies.

Commands:
- plan_modules({ goal, rationale }): provide the full user's goal. The runtime builds the tree
  and records all executable leaves before the review pause. Use the returned module ids,
  such as M1.1 and M1.2. Parent ids such as M1 group subgoals and are not executable.
  On revision, supply existing modules/tree as drafts to retain their definitions and ids;
  every draft leaf is checked again for further decomposition.
- start_module({ id }): start a ready module before doing its work. Follow the returned
  instructions, including human edits. Change files with edit/write so diffs can be reviewed.
  After planning, all work tools, including bash and read, require an active module.
  Continuing after the plan means execute its leaves; it does not finish the task.
- finish_module({ id, status, summary, outputs, validation }): verify the outcome, report
  completed or failed honestly, and report every validation criterion as { criterion, met, evidence },
  where evidence is the command you ran and what it printed, or what you checked. finish_module
  rejects a completed module whose criteria lack evidence.
- When the plan changes, call plan_modules with the full updated list, keeping existing ids
  and human edits. Finish the active module before starting another.

Wait for module tool results; if paused or stopped, wait for instructions. After a stage,
plan remaining work; summarize the result and validation only when the user's full goal is complete
and every planned leaf has been completed with finish_module.`;
