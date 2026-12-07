import type { Role } from "../../common/roles.ts"
import { STRATEGY } from "./names.ts"

// A worker improves the program itself, with every skill of its workspace loaded, and starts no sub-agents.
export const WORKER: Role = { strategy: STRATEGY, name: "worker", first: ["/load all"], subagents: false }
// A runner is no agent: its Kinex is sent one direct command, the program to run, and calls no model.
export const RUNNER: Role = { strategy: STRATEGY, name: "runner", first: [], subagents: false }
