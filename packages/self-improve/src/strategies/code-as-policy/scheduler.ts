import path from "node:path"
import { openJob, type Job } from "../../common/job.ts"
import { entries, readJson, writeJson } from "../../common/layout.ts"
import { Refused, alone, live as liveIn } from "../../common/schedule.ts"
import { candidates as candidateIDs } from "./candidates.ts"
import { evaluationsDir, practicesDir, roundsDir } from "./layout.ts"
import { best, judged, runnable, scan, unjudged, type EvaluationInput, type PracticeInput, type Status } from "./records.ts"
import { RERUNS, type Run } from "./run.ts"

// The scheduler of a code-as-policy run (common/schedule.ts) is code: it reads the
// run's folder and says what is to be done now, and it admits the jobs that do it.
// The driver (drive.ts) starts the jobs it names; each asks to be admitted before
// it does anything, so which candidates are practised on and run, on which seeds,
// how often and how many at a time holds whatever was started.

/** The folders of a run's jobs. */
export const jobFolders = (root: string) => [practicesDir(root), evaluationsDir(root)]

/** The jobs of the run that are being done. */
export const live = (root: string) => liveIn(jobFolders(root))

/** A round as it was opened: the candidate its workers start from and the seed each practises on stay what they were. */
export interface Round { round: number; base: string; slots: { slot: number; seed: number }[] }
const roundFile = (root: string, round: number) => path.join(roundsDir(root), `r${String(round).padStart(3, "0")}.json`)
async function rounds(root: string): Promise<Round[]> {
  const found = await Promise.all((await entries(roundsDir(root))).filter(name => name.endsWith(".json")).map(name => readJson<Round>(path.join(roundsDir(root), name))))
  return found.filter(round => round !== undefined).sort((a, b) => a.round - b.round)
}

/**
 * Where a round's practices stand. A worker is to be started when its slot has no
 * practice yet, or when its last one did not run: one that ended with status
 * error, or was abandoned, is the setup's failure and not the worker's, so the
 * slot is started again, up to RERUNS times.
 */
export function roundState(round: Round, status: Status, live: ReadonlySet<string>) {
  const own = status.practices.filter(practice => practice.round === round.round)
  const pending = round.slots.filter(({ slot }) => {
    const tried = own.filter(practice => practice.slot === slot)
    const last = tried.at(-1)
    if (!last) return true
    return !live.has(last.id) && !judged(last) && tried.length <= RERUNS
  })
  return { pending, running: own.filter(practice => live.has(practice.id)).map(practice => practice.id), ran: own.some(judged), failed: own.filter(practice => practice.status === "error") }
}

export type Step =
  /** Workers of the round to start, each from the round's base, and the round's practices still running. */
  | { kind: "practice"; round: number; base: string; slots: { slot: number; seed: number }[]; running: string[] }
  /** Programs to run by themselves, and the evaluations still running. */
  | { kind: "evaluate"; pairs: { candidate: string; seed: number }[]; holdout: boolean; running: string[] }
  /** Nothing to start until one of these ends. */
  | { kind: "wait"; running: string[] }
  | { kind: "end"; reason: string; failed?: boolean }

/** The seed a round's worker practises on: the run's seeds in turn, so that workers and rounds meet different seeds. */
export const practiceSeed = (seeds: readonly number[], round: number, slot: number) => seeds[(round - 1 + slot - 1) % seeds.length]!

/**
 * The next step, decided from the run's folder alone, so a run that was stopped
 * continues where it is. Every candidate that can be run is run on every seed
 * before anything else: a round's workers start from the best program there is and
 * are told how it did. A round is its practices, then the evaluations of what they
 * made. After the last round the best program is run on the held-out seeds, which
 * chose nothing.
 */
async function decide(run: Run, jobs: ReadonlySet<string>): Promise<Step> {
  const { config } = run
  if (await readJson(path.join(run.root, "stopped.json"))) return { kind: "end", reason: "the run was stopped" }
  for (;;) {
    const status = await scan(run.root)
    const round = (await rounds(run.root)).at(-1)
    if (round) {
      const state = roundState(round, status, jobs)
      if (state.pending.length) return { kind: "practice", round: round.round, base: round.base, slots: state.pending, running: state.running }
      if (state.running.length) return { kind: "wait", running: state.running }
      // A round none of whose practices ran is the setup's failure, and ends the run.
      if (!state.ran) return { kind: "end", failed: true, reason: `no practice of round ${round.round} ran: ${state.failed.map(practice => `${practice.id}: ${practice.error}`).join("; ") || "its practices were abandoned"}` }
    }
    const ids = status.candidates.filter(runnable).map(manifest => manifest.candidate)
    const evaluating = status.evaluations.filter(view => jobs.has(view.id)).map(view => view.id)
    const pairs = unjudged(status, ids, config.seeds, false, jobs)
    if (pairs.length) return { kind: "evaluate", pairs, holdout: false, running: evaluating }
    if (evaluating.length) return { kind: "wait", running: evaluating }
    const first = best(status, config)
    if ((round?.round ?? 0) >= config.rounds) {
      const held = first && config.holdout?.length ? unjudged(status, [first.candidate], config.holdout, true, jobs) : []
      if (held.length) return { kind: "evaluate", pairs: held, holdout: true, running: [] }
      return { kind: "end", reason: first ? `its rounds are done; its best program is ${first.candidate}` : "its rounds are done, and no program was run" }
    }
    // Workers start from the best program, or from the newest candidate while none has been run.
    const base = first?.candidate ?? (await candidateIDs(run.root)).at(-1)
    if (!base) return { kind: "end", failed: true, reason: "the run has no candidate" }
    const number = (round?.round ?? 0) + 1
    const opening: Round = { round: number, base, slots: Array.from({ length: config.workers }, (_, index) => ({ slot: index + 1, seed: practiceSeed(config.seeds, number, index + 1) })) }
    await writeJson(roundFile(run.root, number), opening)
  }
}

/** The next step of the run, with no more jobs to start than the plan allows beside those running. It opens no job. */
export const next = (run: Run): Promise<Step> => alone(run.root, async () => {
  const jobs = await live(run.root)
  const step = await decide(run, jobs)
  const free = Math.max(0, run.config.parallel - jobs.size)
  if (step.kind === "practice") return free ? { ...step, slots: step.slots.slice(0, free) } : { kind: "wait", running: step.running }
  if (step.kind === "evaluate") return free ? { ...step, pairs: step.pairs.slice(0, free) } : { kind: "wait", running: step.running }
  return step
})

/** The job a process asks for: a round's worker by its slot, or one program on one seed. */
export type Request = { slot: number } | { candidate: string; seed: number }

/** A request as the word the driver gives a job's process, and back. */
export const requestWord = (request: Request) => "slot" in request ? String(request.slot) : `${request.candidate}@${request.seed}`
export function parseRequest(word: string | undefined): Request | undefined {
  if (word && /^[1-9]\d*$/.test(word)) return { slot: Number(word) }
  const [, candidate, seed] = /^(C\d+)@(\d+)$/.exec(word ?? "") ?? []
  return candidate && seed ? { candidate, seed: Number(seed) } : undefined
}

/**
 * Opens the job a process asks for, when the scheduler has it to do now and fewer
 * jobs run than the plan allows. Which workers start and which programs are run on
 * which seeds is decided here, whatever was started.
 */
export const admit = (run: Run, request: Request): Promise<Job> => alone(run.root, async () => {
  const jobs = await live(run.root)
  const step = await decide(run, jobs)
  if (jobs.size >= run.config.parallel) throw new Refused(`${jobs.size} jobs are running, as many as the plan allows`)
  if ("slot" in request) {
    const slot = step.kind === "practice" ? step.slots.find(({ slot }) => slot === request.slot) : undefined
    if (step.kind !== "practice" || !slot) throw new Refused(`Worker ${request.slot} is not to be started now`)
    const input: PracticeInput = { round: step.round, slot: slot.slot, base: step.base, seed: slot.seed, timeoutS: run.config.practiceTimeoutS }
    return openJob(practicesDir(run.root), "p", input)
  }
  const pair = step.kind === "evaluate" ? step.pairs.find(pair => pair.candidate === request.candidate && pair.seed === request.seed) : undefined
  if (step.kind !== "evaluate" || !pair) throw new Refused(`${request.candidate} is not to be run on seed ${request.seed} now`)
  const input: EvaluationInput = { ...pair, ...(step.holdout ? { holdout: true } : {}), timeoutS: run.config.evaluateTimeoutS }
  return openJob(evaluationsDir(run.root), "e", input)
})
