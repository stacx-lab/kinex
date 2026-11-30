import path from "node:path"
import { openJob } from "../../common/job.ts"
import { entries, readJson, writeJson } from "../../common/layout.ts"
import { Refused, alone, live as liveIn } from "../../common/schedule.ts"
import { openDistillation } from "./distill.ts"
import { distillationsDir, trialsDir, wavesDir } from "./layout.ts"
import { describeTrial, scan, solvedTasks, stepLimits, type Status, type TrialInput, type TrialView } from "./records.ts"
import { RERUNS, RETRIES, type Config, type Run } from "./run.ts"

export const jobFolders = (root: string) => [trialsDir(root), distillationsDir(root)]
export const live = (root: string) => liveIn(jobFolders(root))
interface Wave { wave: number; tasks: string[]; library: string }
export type Step =
  | { kind: "trials"; inputs: TrialInput[] }
  | { kind: "distill"; wave: number }
  | { kind: "wait"; wave: number; jobs: string[] }
  | { kind: "end"; reason: string; failed?: boolean }

const ran = (trial: TrialView) => Boolean(trial.status && trial.status !== "error" && trial.reason !== "error")

function nextTrial(task: string, wave: Wave, config: Config, status: Status, active: Set<string>, version?: string): TrialInput | undefined {
  const practice = status.trials.filter(t => t.task === task && t.phase === "train")
  const row = practice.filter(t => t.wave === wave.wave)
  const judged = row.filter(ran)
  const passed = judged.some(t => t.success)
  const input = { wave: wave.wave, task, robot: config.robot, timeoutS: config.trialTimeoutS }
  if (version) {
    if (!passed) return
    const tests = status.trials.filter(t => t.task === task && t.wave === wave.wave && t.phase === "test")
    if (tests.some(t => active.has(t.id))) return
    const seed = config.testSeeds.find(seed => {
      const attempts = tests.filter(t => t.seed === seed)
      return !attempts.some(ran) && attempts.length <= RERUNS
    })
    if (seed !== undefined) return { ...input, phase: "test", seed, library: version }
    return
  }
  if (passed || judged.length >= config.trialsPerWave || row.some(t => active.has(t.id)) || row.length - judged.length > RERUNS) return
  const seed = config.trainSeeds[practice.filter(ran).length % config.trainSeeds.length]
  const previous = judged.at(-1)
  return { ...input, phase: "train", seed, library: wave.library, limit: stepLimits(status).get(task),
    ...(previous ? { follows: previous.id, row: judged.length + 1 } : {}) }
}

async function decide(run: Run): Promise<Step> {
  const { root, config } = run
  if (await readJson(path.join(root, "stopped.json"))) return { kind: "end", reason: "run stopped" }
  const active = await live(root)
  const status = await scan(root)
  const solved = solvedTasks(status.trials, config.testSeeds)
  const folder = wavesDir(root)
  const latest = (await entries(folder)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1)
  const wave = latest && await readJson<Wave>(path.join(folder, latest))
  if (wave) {
    const own = status.trials.filter(trial => trial.wave === wave.wave)
    const distills = status.distillations.filter(job => job.wave === wave.wave)
    const version = distills.find(job => job.version)?.version
    const distiller = distills.find(job => active.has(job.id))
    if (distiller) return { kind: "wait", wave: wave.wave, jobs: [`Distilling ${distiller.id} from ${distiller.base}`] }
    const slots = config.parallel - active.size
    const inputs: TrialInput[] = []
    for (const task of wave.tasks) {
      if (inputs.length >= slots) break
      const input = nextTrial(task, wave, config, status, active, version)
      if (input) inputs.push(input)
    }
    if (inputs.length) return { kind: "trials", inputs }
    if (active.size) return { kind: "wait", wave: wave.wave, jobs: own.filter(t => active.has(t.id)).map(t => `Worker ${describeTrial(t, true)}`) }
    if (!version) {
      if (!own.some(ran)) return { kind: "end", failed: true, reason: "no practice trial ran" }
      if (distills.length > RETRIES) return { kind: "end", failed: true, reason: `round ${wave.wave} could not publish a library` }
      return { kind: "distill", wave: wave.wave }
    }
    if (solved.size === config.tasks.length) return { kind: "end", reason: "every task passed backtesting" }
    if (wave.wave >= config.rounds) return { kind: "end", reason: "maximum rounds completed" }
  }
  const number = wave ? wave.wave + 1 : 1
  const tasks = config.tasks.slice(0, number * config.tasksPerRound).filter(task => !solved.has(task))
  const opening = { wave: number, tasks, library: status.versions.at(-1)! }
  await writeJson(path.join(folder, `w${String(number).padStart(3, "0")}.json`), opening)
  return decide(run)
}

export const next = (run: Run) => alone(run.root, () => decide(run))

export const admit = (run: Run, task?: string) => alone(run.root, async () => {
  const step = await decide(run)
  if (!task && step.kind === "distill") return openDistillation(run, await scan(run.root), step.wave)
  const input = step.kind === "trials" && step.inputs.find(input => input.task === task)
  if (input) return openJob(trialsDir(run.root), "t", input)
  throw new Refused("Job already claimed or finished")
})
