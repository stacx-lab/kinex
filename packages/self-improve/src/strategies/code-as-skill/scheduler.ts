import { createHash } from "node:crypto"
import path from "node:path"
import { openJob, type Job } from "../../common/job.ts"
import { entries, readJson, writeJson } from "../../common/layout.ts"
import { Refused, alone, live as liveIn, stopJobs } from "../../common/schedule.ts"
import { openDistillation, scheduled as ordered } from "./distill.ts"
import { distillationsDir, trialsDir, waveScript, wavesDir } from "./layout.ts"
import { newestVersion } from "./library.ts"
import { renderStatus, scan, settled, solvedTasks, stepLimits, type Status, type TrialInput, type TrialView } from "./records.ts"
import { RERUNS, type Config, type Run } from "./run.ts"
import { DISTILL_AGENT, NEXT, STRATEGY } from "./names.ts"

// The scheduler of a code-as-skill run (common/schedule.ts): the session that
// planned the run asks it through skill_next and starts the wave's trials and the
// distillation as background sub-agents; each sub-agent asks to be admitted before
// it does anything, so which tasks run, how often and how many at a time holds
// whatever the session started. When the sub-agents have ended the session is
// told, and asks again.

/** The folders of a run's jobs. */
export const jobFolders = (root: string) => [trialsDir(root), distillationsDir(root)]

/** The jobs of the run that are being done. */
export const live = (root: string) => liveIn(jobFolders(root))

// The order tasks open in when a distiller has not said: by a hash of the id, so
// that a batch is a mix of the catalog and the same on every pass.
const hashed = (task: string) => createHash("sha1").update(task).digest("hex")

/**
 * The tasks of the next wave: every open task still unsolved, and the next batch
 * of tasks not opened yet, in the distiller's order first. A task is open once a
 * trial of it was started. Batches open one a wave, in the sizes given, and the
 * rest together after them; without batches every task opens in the first wave.
 */
export function waveTasks(tasks: readonly string[], opened: ReadonlySet<string>, solved: ReadonlySet<string>, batches: readonly number[] = [], next: readonly string[] = []): string[] {
  const unopened = tasks.filter(task => !opened.has(task)).sort((a, b) => hashed(a).localeCompare(hashed(b)))
  const order = [...next.filter(task => unopened.includes(task)), ...unopened.filter(task => !next.includes(task))]
  let open = 0
  const size = batches.find(size => (open += size) > opened.size) === undefined ? order.length : open - opened.size
  return [...tasks.filter(task => opened.has(task) && !solved.has(task)), ...order.slice(0, size)]
}

// A trial ran when it has a verdict: one that ended in error, or has no result, says nothing of its task.
const ran = (trial: TrialView) => trial.status !== undefined && trial.status !== "error"

/**
 * The seed a task's next trial starts from. With the plan's `seeds`, the trials of a task take them in turn, one a
 * trial that ran, and start over after the last; a trial that did not run leaves its seed to the one started again.
 * Otherwise every trial takes the plan's `seed`, or none.
 */
export function trialSeed(config: Pick<Config, "seed" | "seeds">, trials: readonly TrialView[], task: string): number | undefined {
  if (!config.seeds?.length) return config.seed
  return config.seeds[trials.filter(trial => trial.task === task && ran(trial)).length % config.seeds.length]
}

/** A wave as it was opened: its tasks and library stay what they were, whatever is published after it. */
export interface Wave { wave: number; library: string; tasks: string[] }
const waveFile = (root: string, wave: number) => path.join(wavesDir(root), `w${String(wave).padStart(3, "0")}.json`)
async function waves(root: string): Promise<Wave[]> {
  const found = await Promise.all((await entries(wavesDir(root))).filter(name => name.endsWith(".json")).map(name => readJson<Wave>(path.join(wavesDir(root), name))))
  return found.filter(wave => wave !== undefined).sort((a, b) => a.wave - b.wave)
}

/**
 * Where a wave stands. A task of it is to be tried when it has no trial in the
 * wave yet, or when its last one did not run: a trial that ended with status
 * error, or was abandoned, is a setup problem and not a task failure, so its task
 * is tried again, up to RERUNS times, and a task that still has not run sits
 * the wave out while the others go on (rsi's infraRetries). With more than one
 * trial a wave, a task whose last trial ran and failed is tried again, in a row,
 * until `perWave` of its trials have run.
 */
export function waveState(wave: Wave, status: Status, live: ReadonlySet<string>, perWave = 1) {
  const own = status.trials.filter(trial => trial.wave === wave.wave)
  const pending = wave.tasks.filter(task => {
    const tried = own.filter(trial => trial.task === task)
    const last = tried.at(-1)
    if (!last) return true
    if (live.has(last.id)) return false
    const judged = tried.filter(ran).length
    return ran(last) ? !last.success && judged < perWave : tried.length - judged <= RERUNS
  })
  return { pending, running: own.filter(trial => live.has(trial.id)).map(trial => trial.id), ran: own.some(ran), failed: own.filter(trial => trial.status === "error") }
}

export type Step =
  /** Tasks of the wave to try now, with this library version unless the session gives another, and the wave's trials still running. */
  | { kind: "trials"; wave: number; library: string; tasks: string[]; running: string[] }
  | { kind: "distill" }
  /** Nothing to start until one of these ends. */
  | { kind: "wait"; running: string[] }
  | { kind: "end"; reason: string; failed?: boolean }

/**
 * The next step, decided from the run's folder alone, so a run that was stopped
 * continues where it is. A wave in progress goes on. Judged trials that no
 * settled distillation was given are distilled; otherwise the next wave opens.
 * A distillation whose session did not end normally settles nothing, so the
 * same trials are distilled again, and one that could not publish leaves the
 * run on the version it has.
 */
async function decide(run: Run): Promise<{ step: Step; status: Status }> {
  const tasks = run.config.tasks ?? []
  for (;;) {
    const status = await scan(run.root)
    const step = (decided: Step) => ({ step: decided, status })
    const jobs = await live(run.root)
    const distilling = status.distillations.filter(distillation => jobs.has(distillation.id)).map(distillation => distillation.id)
    if (distilling.length) return step({ kind: "wait", running: distilling })
    const wave = (await waves(run.root)).at(-1)
    if (wave) {
      const { pending, running, ran: anyRan, failed } = waveState(wave, status, jobs, run.config.trialsPerWave)
      if (pending.length) return step({ kind: "trials", wave: wave.wave, library: wave.library, tasks: pending, running })
      if (running.length) return step({ kind: "wait", running })
      // A wave none of whose trials ran is the setup's failure, and ends the run.
      if (!anyRan) return step({ kind: "end", failed: true, reason: `no trial of the wave ran: ${failed.map(trial => `${trial.id} (${trial.task}): ${trial.error}`).join("; ") || "its trials were abandoned"}` })
    }
    const solved = solvedTasks(status)
    if (tasks.every(task => solved.has(task))) return step({ kind: "end", reason: "every task is solved" })
    const rounds = settled(status.distillations)
    if (rounds.length >= run.config.rounds) return step({ kind: "end", reason: "its rounds are done" })
    const given = (distillations: typeof rounds) => new Set(distillations.flatMap(distillation => distillation.trials))
    const distilled = given(rounds)
    // A trial that did not run is not evidence: it waits for no distillation.
    if (status.trials.some(trial => trial.status && trial.status !== "error" && !distilled.has(trial.id))) return step({ kind: "distill" })
    const opened = new Set(status.trials.map(trial => trial.task))
    // A round that neither solved a task nor published leaves the same tasks the same library: only tasks not opened yet would be new.
    const last = rounds.at(-1)
    const before = given(rounds.slice(0, -1))
    if (last && !last.version && tasks.every(task => opened.has(task)) && !status.trials.some(trial => trial.success && last.trials.includes(trial.id) && !before.has(trial.id)))
      return step({ kind: "end", reason: "the last round neither solved a task nor published a library version" })
    const opening: Wave = { wave: (wave?.wave ?? 0) + 1, library: await newestVersion(run.root), tasks: waveTasks(tasks, opened, solved, run.config.batches, await ordered(run.root)) }
    if (!opening.tasks.length) return step({ kind: "end", reason: "no task is left to try" })
    await writeJson(waveFile(run.root, opening.wave), opening)
  }
}

/** The next step of the run. It starts nothing and opens no job: the session starts the sub-agents, and each is admitted when it asks. */
export const next = (run: Run): Promise<Step> => alone(run.root, async () => (await decide(run)).step)

/** What a call may say of the trial it starts: the task, and the library version the worker is given. */
export interface TrialRequest { task: string; library?: string }

const standing = (step: Step) => step.kind === "trials" ? `wave ${step.wave} has ${step.tasks.join(", ")} to try`
  : step.kind === "distill" ? "the wave is to be distilled"
  : step.kind === "wait" ? `${step.running.join(", ")} ${step.running.length === 1 ? "is" : "are"} still running`
  : `the run has ended: ${step.reason}`

/**
 * Opens the job a sub-agent asks for, when the scheduler has it to do. Which tasks
 * are tried, how often and how many at a time is decided here, whatever the session
 * started; what a call may choose, a trial's library version, is checked here too.
 * A trial waits while as many run as the plan allows.
 */
export async function admit(run: Run, request: TrialRequest | "distill", signal?: AbortSignal): Promise<Job> {
  for (;;) {
    const job = await alone(run.root, async () => {
      const { step, status } = await decide(run)
      if (request === "distill") {
        if (step.kind !== "distill") throw new Refused(`No distillation is to be started: ${standing(step)}`)
        return openDistillation(run, status)
      }
      if (step.kind !== "trials" || !step.tasks.includes(request.task)) throw new Refused(`${request.task} is not to be tried now: ${standing(step)}`)
      const library = request.library ?? step.library
      if (!status.versions.includes(library)) throw new Refused(`No library version ${library}; the run has ${status.versions.join(", ")}`)
      if (step.running.length >= run.config.parallel) return undefined
      const limit = stepLimits(status).get(request.task)
      const seed = trialSeed(run.config, status.trials, request.task)
      // A task tried again in its wave after a trial that ran continues that trial's row: every one before failed.
      const row = status.trials.filter(trial => trial.wave === step.wave && trial.task === request.task && ran(trial))
      const follows = row.at(-1)?.id
      const input: TrialInput = { wave: step.wave, task: request.task, robot: run.config.robot ?? "", library,
        ...(seed === undefined ? {} : { seed }), ...(follows ? { follows, row: row.length + 1 } : {}), timeoutS: run.config.trialTimeoutS, ...(limit ? { limit } : {}) }
      return openJob(trialsDir(run.root), "t", input)
    }, signal)
    if (job) return job
    await new Promise(resolve => setTimeout(resolve, 1000))
    signal?.throwIfAborted()
  }
}

// A workflow of pi-subagents can pass a list of at most this many tasks.
const CALL_TASKS = 50
const literal = (value: unknown) => JSON.stringify(value)
// A value in a call's words: as it is, or a JSON string where it holds a space or a quote (main.ts).
export const word = (value: string) => /^[^\s"'`\\]+$/.test(value) ? value : JSON.stringify(value)

/** A step as the session reads it: the calls that start it, and what to do when it has ended. */
export async function describe(run: Run, step: Step): Promise<string> {
  const after = `When you are told that it has ended, call ${NEXT} again; where no such notice comes, call bg_wait first. Do not attempt the tasks yourself, and start nothing ${NEXT} did not give.`
  if (step.kind === "trials") {
    // With trials in a row the workflow asks for a task's next trial itself: at most its row and the reruns of trials that did not run, and a last ask the scheduler refuses.
    const perWave = run.config.trialsPerWave ?? 1
    const most = perWave > 1 ? perWave + RERUNS + 1 : 1
    const calls = Array.from({ length: Math.ceil(step.tasks.length / CALL_TASKS) }, (_, index) => step.tasks.slice(index * CALL_TASKS, (index + 1) * CALL_TASKS))
      .map(tasks => `subagent({ workflow: ${literal(waveScript(run.root))}, args: { run: ${literal(run.root)}, library: ${literal(step.library)}, tasks: ${literal(tasks)}${most > 1 ? `, most: ${most}` : ""} }, globalConcurrencyLimit: ${run.config.parallel}${most > 1 ? `, maxSubagentSpawnsPerRun: ${tasks.length * most}` : ""}, async: true })`)
    const versions = (await scan(run.root)).versions
    return [
      `Wave ${step.wave}: ${step.tasks.length} ${step.tasks.length === 1 ? "task" : "tasks"} to try, ${run.config.parallel} at a time, ${perWave > 1 ? `each task up to ${perWave} trials in a row, each trial` : "each a trial"} in a background sub-agent. Start ${calls.length === 1 ? "them with this call" : "them with these calls"}, unless you did a moment ago:`,
      ...calls,
      `${step.running.length ? `Still running: ${step.running.join(", ")}. ` : ""}library is the version the workers are given: ${step.library} is the newest${versions.length > 1 ? `, and it may be another of ${versions.join(", ")}` : ""}. Nothing else in the call is yours to change. ${after}`,
    ].join("\n")
  }
  if (step.kind === "distill") return [
    "The wave is done. Start its distillation now, as a background sub-agent, unless you did a moment ago:",
    `subagent({ agent: "${DISTILL_AGENT}", task: ${literal(`run=${word(run.root)}`)} })`,
    `It turns the trial records into the next library version. ${after}`,
  ].join("\n")
  if (step.kind === "wait") return `Nothing to start: ${step.running.join(", ")} ${step.running.length === 1 ? "is" : "are"} still running. ${after}`
  const how = step.failed ? `stopped on an error: ${step.reason}` : `has ended: ${step.reason}`
  const then = step.failed ? `/${STRATEGY} resume continues it.` : `Install a library version into a workspace with /${STRATEGY} install <version>.`
  return `The ${STRATEGY} run ${run.root} ${how}.\n\n${renderStatus(run.root, await scan(run.root), () => false)}\n\n${then}\nTell the user how the run ended.`
}

/** Ends the run's work at once: its jobs' processes are told to stop, and what finished stays on disk. Returns the jobs stopped. */
export const stop = (root: string) => stopJobs(jobFolders(root))
