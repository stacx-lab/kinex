import { createRun as createAny, type Run as AnyRun, type RunConfig, START_GAP_S } from "../../common/run.ts"
import { createLibrary } from "./library.ts"
import { STRATEGY } from "./names.ts"

export interface Config extends RunConfig {
  tasks: string[]
  robot: string
  rounds: number
  parallel: number
  tasksPerRound: number
  trialsPerWave: number
  trainSeeds: number[]
  testSeeds: number[]
  distillerSessions: "continue" | "fresh"
  trialTimeoutS: number
  distillTimeoutS: number
  helpers: number
}
export type Run = AnyRun<Config>
export const RERUNS = 2
export const RETRIES = 2
export const REPAIRS = 2
export const REPAIR_S = 1800

export async function createRun(kinex: string, config: Config): Promise<Run> {
  const run = await createAny(kinex, STRATEGY, { startGapS: START_GAP_S, ...config })
  await createLibrary(run.root)
  return run
}
