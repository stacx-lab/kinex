import { fileURLToPath } from "node:url"
import { kinex, modelFlags } from "./kinex.ts"
import { schedulerFile, writeJson } from "./layout.ts"

export interface Scheduler { entry: string; flags: string[] }
export const JOB_SLACK_S = 3600
export const jobEntry = fileURLToPath(new URL("../main.ts", import.meta.url))
export function writeScheduler(root: string) {
  return writeJson(schedulerFile(root), { entry: kinex.entry, flags: modelFlags() })
}
