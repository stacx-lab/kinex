import { appendFile, readFile } from "node:fs/promises"
import path from "node:path"
import type { Campaign } from "./config.ts"
import { readJson, writeJson } from "./files.ts"
import { jobsIn, startJob, type Job } from "./job.ts"
import type { CampaignLayout } from "./layout.ts"
import { schedule, versions } from "./library.ts"
import type { PrincipalInput, PrincipalResult } from "./principal.ts"
import { removeContainers, type Sandbox } from "./sandbox.ts"
import { containersOf } from "./session.ts"
import { recoverSimulators } from "./sim.ts"
import type { TrialInput, TrialResult } from "./trial.ts"

// The campaign's loop, rsi's H13 controller, as code: each cycle reads the
// campaign folder, decides and starts jobs. A task is solved once any practice
// trial of it succeeded. First trials open in batches, in the order the principal
// wrote (schedule.json `next`), each batch once the library was distilled since the
// last one opened; `hold` skips tasks the newest version adds nothing for. Every
// open, unsolved task gets its trials with the newest version. When all of them
// have reported and nothing practises, a principal distills the new evidence into
// the next version. The campaign ends when nothing runs and nothing can start.
export interface State { opened: string[]; batch: number; batchOpenedAt?: string; curve?: number[] }
export interface Driver {
  campaign: Campaign
  layout: CampaignLayout
  state: State
  gpus: string[]
  capacity: number
  sandbox: Sandbox
  log(text: string): Promise<void>
  /** When the last trial started, for the ramp. */
  lastStart: number
  /** Jobs whose end has been logged. */
  seen: Set<string>
  /** When this run of the driver started: the trials it retries are its own. */
  started: string
}
type Trial = Job<TrialInput, TrialResult>
type Principal = Job<PrincipalInput, PrincipalResult>
type Want = Omit<TrialInput, "gpu" | "timeoutS">

// A task's trial that left no verdict (the simulator, the sandbox or the model API failed), and a failed principal
// session, are retried this many times; trials after a doubling delay from RETRY_MS. Each run of the driver retries
// afresh: a stop or an outage does not use a task up.
const RETRIES = 2
const RETRY_MS = 60_000
const running = (job: Job<unknown, unknown>) => job.state === "running"
const scored = (trial: Trial) => trial.result?.scored === true
const success = (trial: Trial) => trial.result?.success === true
const episodesOf = (trial: Trial) => scored(trial) ? trial.result!.episodes.filter(episode => !episode.error).length : 0
const sum = (trials: Trial[]) => trials.reduce((total, trial) => total + episodesOf(trial), 0)
const failed = (job: Principal) => job.state === "abandoned" || (job.state === "finished" && !job.result!.version && !job.result!.problems)
const published = (principals: Principal[]) => principals.filter(job => job.result?.version)

/** The starting states of a trial's episodes: episode k starts from seeds[k], cyclically. */
export function seedsFor(campaign: Campaign, seeds = campaign.episodes.seeds): number[] {
  return Array.from({ length: campaign.episodes.perTrial }, (_, k) => seeds[k % seeds.length]!)
}

async function report(driver: Driver, jobs: Job<unknown, unknown>[]) {
  for (const job of jobs.filter(job => !running(job) && !driver.seen.has(job.id))) {
    driver.seen.add(job.id)
    // A killed job leaves its Docker child running: bubblewrap's dies with its parent, a container does not.
    if (job.state === "abandoned" && job.claim && driver.sandbox === "docker") await removeContainers(containersOf(job.claim.pid))
    const outcome = job.state === "abandoned" ? "abandoned: its process is gone without a result"
      : (await readFile(path.join(job.dir, "job.log"), "utf8")).trim().split("\n").at(-1)
    await driver.log(`${job.id} ended: ${outcome}`)
  }
  for (const outcome of await recoverSimulators(driver.layout.trials, driver.campaign.sim.command)) await driver.log(outcome)
}

/** One pass of the loop; `ended` says why the campaign is over, `soonS` when to come back sooner than a cycle. */
export async function cycle(driver: Driver): Promise<{ ended?: string; soonS?: number }> {
  const { campaign, layout, state, log } = driver
  const { policy } = campaign
  const trials = await jobsIn<TrialInput, TrialResult>(layout.trials)
  const principals = await jobsIn<PrincipalInput, PrincipalResult>(layout.principals)
  await report(driver, [...trials, ...principals])
  const version = (await versions(layout.libraries)).at(-1)!
  const library = path.join(layout.libraries, version)
  const { createdAt } = (await readJson<{ createdAt: string }>(path.join(library, "manifest.json")))!
  const plan = await schedule(library)
  const practice = trials.filter(trial => /^V\d+$/.test(trial.input.label))
  const solved = new Set(practice.filter(success).map(trial => trial.input.task))
  const unsolved = campaign.tasks.filter(task => !solved.has(task))
  const late = policy.deadline !== undefined && Date.now() >= Date.parse(policy.deadline)
  // Past a budget or the deadline nothing new starts; the campaign ends when what runs has ended.
  const budget = late || (policy.maxEpisodes !== undefined && sum(trials) >= policy.maxEpisodes)
  const last = principals.at(-1)
  const distilling = !!last && running(last)
  const retries = principals.toReversed().findIndex(job => !failed(job) || !job.input.retryOf)
  const retried = retries < 0 ? principals.length : retries
  // The principal gave up on this version: the gate refused its library, or its session failed every retry.
  const gaveUp = !!last && !running(last) && (!!last.result?.problems || (failed(last) && retried >= RETRIES))

  // Batches, then the tasks open for trials.
  if (policy.batches) {
    const remaining = campaign.tasks.filter(task => !state.opened.includes(task))
    const since = state.batchOpenedAt
    const distilled = !since || createdAt > since || (gaveUp && (last.result?.endedAt ?? "") > since)
    if (remaining.length && distilled && !practice.some(running) && !distilling) {
      const ordered = [...plan.next.filter(task => remaining.includes(task)), ...remaining.filter(task => !plan.next.includes(task))]
      const opening = ordered.slice(0, policy.batches[state.batch] ?? ordered.length)
      Object.assign(state, { opened: [...state.opened, ...opening], batch: state.batch + 1, batchOpenedAt: new Date().toISOString() })
      await writeJson(layout.state, state)
      await log(`batch ${state.batch} opened with ${version}: ${opening.join(", ")}`)
    }
  } else state.opened = [...campaign.tasks]
  const open = unsolved.filter(task => state.opened.includes(task))
  const unheld = open.filter(task => !plan.hold.includes(task))
  // Held tasks come back with the next version, or when nothing else is left.
  const eligible = budget ? [] : unheld.length || state.opened.length < campaign.tasks.length ? unheld : open

  // Trials: practice with the newest version first, then its evaluation.
  const own = (task: string, label: string) => trials.filter(trial => trial.input.task === task && trial.input.label === label)
  const unscored = (task: string, label: string) => own(task, label).filter(trial => !running(trial) && !scored(trial) && (trial.claim?.startedAt ?? "") >= driver.started)
  let waiting = false
  // Whether a task may start a trial under `label` now: not after RETRIES unscored ones, and not before its delay.
  const due = (task: string, label: string) => {
    const failures = unscored(task, label)
    if (failures.length > RETRIES) return false
    const last = Math.max(0, ...failures.map(trial => Date.parse(trial.result?.endedAt ?? trial.claim!.startedAt)))
    const ready = !failures.length || Date.now() - last >= RETRY_MS * 2 ** (failures.length - 1)
    waiting ||= !ready
    return ready
  }
  const wants: Want[] = []
  for (const task of eligible) {
    const mine = own(task, version)
    const counted = mine.filter(trial => running(trial) || scored(trial)).length
    if (mine.some(success) || counted >= policy.maxAttempts || !due(task, version)) continue
    const before = practice.filter(trial => trial.input.task === task && (running(trial) || scored(trial))).length
    for (let k = counted; k < policy.maxAttempts; k++) wants.push({ kind: "trial", task, label: version, attempt: before + k - counted + 1, seeds: seedsFor(campaign) })
  }
  wants.sort((a, b) => a.attempt - b.attempt)
  // Every version is evaluated once, oldest first, also one a newer version has replaced.
  const evaluation = budget ? undefined : campaign.evaluation
  for (const name of evaluation ? await versions(layout.libraries) : []) for (const task of evaluation!.tasks) {
    if (own(task, `eval-${name}`).some(trial => running(trial) || scored(trial)) || !due(task, `eval-${name}`)) continue
    wants.push({ kind: "trial", task, label: `eval-${name}`, attempt: 1, seeds: seedsFor(campaign, evaluation!.seeds) })
  }
  let free = driver.capacity - trials.filter(running).length
  const ramp = campaign.sim.rampS * 1000
  while (wants.length && free > 0 && Date.now() - driver.lastStart >= ramp) {
    const load = (gpu: string) => trials.filter(trial => running(trial) && trial.input.gpu === gpu).length
    const gpu = driver.gpus.toSorted((a, b) => load(a) - load(b))[0]
    const input: TrialInput = { ...wants.shift()!, ...gpu ? { gpu } : {}, timeoutS: campaign.worker.timeoutS }
    const dir = await startJob(layout.trials, "t", input)
    trials.push({ id: path.basename(dir), dir, input, state: "running" })
    driver.lastStart = Date.now()
    free--
    await log(`${path.basename(dir)}: ${input.task} with ${input.label}, attempt ${input.attempt}${gpu ? `, GPU ${gpu}` : ""}`)
    if (ramp) break
  }

  // The principal, when every eligible task has reported under this version and no practice runs or waits to start.
  const practising = trials.some(trial => running(trial) && /^V\d+$/.test(trial.input.label)) || wants.some(want => want.label === version)
  const distilled = new Set(published(principals).flatMap(job => job.input.trials))
  const fresh = practice.filter(trial => scored(trial) && !distilled.has(trial.id))
  const reported = (task: string) => own(task, version).some(scored) || unscored(task, version).length > RETRIES
  const pending = eligible.length > 0 || state.opened.length < campaign.tasks.length
  // After a session that published nothing, another needs evidence that one did not have.
  const news = !last || !!last.result?.version || fresh.some(trial => trial.result!.endedAt > (last.claim?.startedAt ?? ""))
  const maxed = policy.maxVersions !== undefined && published(principals).length >= policy.maxVersions
  const start = async (reason: string, retryOf?: string) => {
    const input: PrincipalInput = { kind: "principal", base: version, trials: practice.filter(scored).map(trial => trial.id),
      fresh: fresh.map(trial => trial.id), ...retryOf ? { retryOf } : {} }
    const dir = await startJob(layout.principals, "p", input)
    await log(`${path.basename(dir)}: principal on ${input.trials.length} trials (${input.fresh.length} new) from ${version}: ${reason}`)
    return true
  }
  let started = false
  if (!distilling && !maxed && !budget) {
    if (last && failed(last) && retried < RETRIES) started = await start(`retry after ${last.id} failed`, last.id)
    else if (pending && fresh.length && news && !practising && eligible.every(reported)) started = await start("every open task has reported")
  }

  const curve = [sum(practice), solved.size]
  if (state.curve?.join() !== curve.join()) {
    state.curve = curve
    await writeJson(layout.state, state)
    await appendFile(layout.curve, JSON.stringify({ at: new Date().toISOString(), version, episodes: curve[0], solved: curve[1] }) + "\n")
  }
  if (trials.some(running) || distilling || started || wants.length || waiting) return wants.length && free > 0 ? { soonS: campaign.sim.rampS } : {}
  const why = !unsolved.length ? "every task solved" : late ? "deadline reached" : budget ? "episode budget reached" : maxed ? "version budget reached"
    : `stalled: nothing left to try for ${unsolved.join(", ")} under ${version}`
  return { ended: `${why}: ${solved.size}/${campaign.tasks.length} tasks after ${curve[0]} episodes, ${published(principals).length} distilled versions` }
}
