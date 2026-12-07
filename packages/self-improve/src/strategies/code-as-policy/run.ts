import { createRun as createAny, type Run as AnyRun, type RunConfig, START_GAP_S } from "../../common/run.ts"
import { createCandidate } from "./candidates.ts"
import { STRATEGY } from "./names.ts"

/** A code-as-policy run's settings: what every run keeps, the plan's task, seeds and rounds, and the limits of its jobs. */
export interface Config extends RunConfig {
  /** The one task of the approved plan, and the robot it is done with. */
  task: string
  robot?: string
  /** The seeds every candidate's program is run on. */
  seeds: number[]
  /** Seeds no worker practises on and no candidate is chosen by: the run's best program is run on them at the end. */
  holdout?: number[]
  rounds: number
  /** Workers a round: each improves the round's base candidate in an episode of its own. */
  workers: number
  /** Jobs at a time, practices and evaluations together. */
  parallel: number
  practiceTimeoutS: number
  evaluateTimeoutS: number
}
export type Run = AnyRun<Config>

// A job that did not run is started again before the run goes on without it, as code-as-skill's trials are.
export const RERUNS = 2

/**
 * A new run in the workspace `directory`, whose Kinex folder is `kinex`. Its first candidate, C0, is what that
 * workspace already keeps: its program, if it has one, with its code, skills and notes, or nothing.
 */
export async function createRun(kinex: string, config: Config): Promise<Run> {
  const run = await createAny(kinex, STRATEGY, { startGapS: START_GAP_S, ...config })
  await createCandidate(run.root, kinex, {})
  return run
}
