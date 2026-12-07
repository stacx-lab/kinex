// What the strategy and its parts are called by.

/** Its command and its folder under a workspace's .kinex/self-improve/. */
export const STRATEGY = "code-as-policy"

/** The tool of the session that plans a run: it approves the plan file and drives the run. */
export const PLAN = "policy_plan"

// The kinds of its jobs, as main.ts runs them.
export const PRACTICE = "practice"
export const EVALUATE = "evaluate"

/** The program a run makes, in a workspace's .kinex/programs/: exec runs it by file, with no arguments. */
export const PROGRAM = "policy.py"
