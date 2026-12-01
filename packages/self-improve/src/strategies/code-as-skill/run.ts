import { createRun as createAny, openRun, openRunAt, type Run as AnyRun, type RunConfig, START_GAP_S } from "../../common/run.ts"
import { createLibrary } from "./library.ts"
import { STRATEGY } from "./names.ts"

export interface Config extends RunConfig {
  tasks: string[]
  robot: string
  rounds: number
  parallel: number
  newTasksPerRound: number | number[]
  trialsPerTask: number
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

type OldSchedule = { tasksPerRound?: number; trialsPerWave?: number }

export function renameLegacySchedule<T extends object>({ tasksPerRound, trialsPerWave, ...fields }: T & OldSchedule) {
  return { ...(tasksPerRound !== undefined && { newTasksPerRound: tasksPerRound }),
    ...(trialsPerWave !== undefined && { trialsPerTask: trialsPerWave }), ...fields }
}

const currentRun = ({ root, config }: Run): Run => ({ root, config: renameLegacySchedule<Config>(config) })
export const loadRun = (kinex: string, name?: string) => openRun<Config>(kinex, STRATEGY, name).then(currentRun)
export const loadRunAt = (root: string) => openRunAt<Config>(root).then(currentRun)

export function unlockedTasks({ tasks, newTasksPerRound }: Config, round: number): string[] {
  if (typeof newTasksPerRound === "number") return tasks.slice(0, round * newTasksPerRound)
  if (round > newTasksPerRound.length) return tasks
  return tasks.slice(0, newTasksPerRound.slice(0, round).reduce((total, count) => total + count, 0))
}

export async function createRun(kinex: string, config: Config): Promise<Run> {
  const run = await createAny(kinex, STRATEGY, { startGapS: START_GAP_S, ...config })
  await createLibrary(run.root)
  return run
}
