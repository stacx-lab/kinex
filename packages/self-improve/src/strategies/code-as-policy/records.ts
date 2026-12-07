import path from "node:path"
import { jobViews } from "../../common/job.ts"
import { candidates, manifestOf, type Manifest } from "./candidates.ts"
import { candidateDir, evaluationsDir, practicesDir } from "./layout.ts"
import { PROGRAM } from "./names.ts"
import { RERUNS, type Config } from "./run.ts"

interface Usage { input: number; output: number; cost: number }

/** What the simulator said of one episode, as both kinds of job keep it. */
export interface Outcome {
  /** Absent while the job has no result: running in the process that started it, or abandoned. */
  status?: "done" | "timeout" | "error"
  success?: boolean
  steps?: number
  /** World time when the episode ended. */
  worldS?: number
  reward?: number
  /** The simulator's: success, failure (with its cause), timeout at its step limit, or stopped before either. */
  reason?: string
  cause?: string
  /** The simulator's own measures of the episode, such as how often the robot pressed on something it must not. */
  measures?: Record<string, unknown>
  wallS?: number
  error?: string
  /** What went wrong outside the task in an episode that was still judged. */
  note?: string
  usage?: Usage
}

export interface PracticeInput {
  round: number
  /** Which of the round's workers it is; slots count from 1. */
  slot: number
  /** The candidate the worker starts from. */
  base: string
  seed: number
  timeoutS: number
}
export interface PracticeView extends PracticeInput, Outcome {
  id: string
  /** The candidate made of what the worker left, where its program or code differs from the base's. */
  candidate?: string
  instruction?: string
}
export interface EvaluationInput { candidate: string; seed: number; holdout?: boolean; timeoutS: number }
export interface EvaluationView extends EvaluationInput, Outcome { id: string }
export interface Status {
  candidates: Manifest[]
  practices: PracticeView[]
  evaluations: EvaluationView[]
}

/** The state of a run, read from its folders; nothing else records it. */
export async function scan(root: string): Promise<Status> {
  const manifests = await Promise.all((await candidates(root)).map(candidate => manifestOf(root, candidate)))
  return { candidates: manifests.filter(manifest => manifest !== undefined),
    practices: await jobViews<PracticeView>(practicesDir(root)), evaluations: await jobViews<EvaluationView>(evaluationsDir(root)) }
}

/** Whether a job's episode was judged: one that ended in an error did not run, and says nothing of its candidate. */
export const judged = (view: Outcome) => view.status !== undefined && view.status !== "error"

/** How often the robot pressed on something other than what it works on, where the simulator counts it; none where it does not. */
export const collisions = (view: Outcome) => typeof view.measures?.["collisions"] === "number" ? view.measures["collisions"] : 0

/** An episode a program passed: the task done, and nothing pressed on that must not be. */
export const passed = (view: Outcome) => view.success === true && collisions(view) === 0

/**
 * How a candidate's program did over a set of seeds, each by its last judged episode. Programs are ranked by
 * the episodes they pass, then those they succeed in, then the simulator's reward, then by fewer collisions,
 * and last by the world time of their successful episodes.
 */
export interface Score {
  candidate: string
  /** Seeds with a judged episode, of those asked for. */
  judged: number
  seeds: number
  passes: number
  successes: number
  /** Mean reward over the judged episodes; absent where the simulator gives none. */
  reward?: number
  collisions: number
  /** Mean world time of the successful episodes. */
  worldS?: number
}

const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined

/** The last judged episode of a candidate on each seed, held-out seeds or the others. */
export function episodes(status: Status, candidate: string, seeds: readonly number[], holdout = false): Map<number, EvaluationView> {
  const found = new Map<number, EvaluationView>()
  for (const view of status.evaluations)
    if (view.candidate === candidate && Boolean(view.holdout) === holdout && seeds.includes(view.seed) && judged(view)) found.set(view.seed, view)
  return found
}

export function score(status: Status, candidate: string, seeds: readonly number[], holdout = false): Score {
  const views = [...episodes(status, candidate, seeds, holdout).values()]
  const rewards = views.map(view => view.reward).filter(reward => reward !== undefined)
  const reward = mean(rewards)
  const worldS = mean(views.filter(view => view.success).map(view => view.worldS).filter(time => time !== undefined))
  return { candidate, judged: views.length, seeds: seeds.length, passes: views.filter(passed).length, successes: views.filter(view => view.success).length,
    ...(reward === undefined ? {} : { reward }), collisions: views.reduce((sum, view) => sum + collisions(view), 0), ...(worldS === undefined ? {} : { worldS }) }
}

/** Negative when `a` ranks before `b`. */
export function compare(a: Score, b: Score): number {
  return b.passes - a.passes || b.successes - a.successes || (b.reward ?? 0) - (a.reward ?? 0) || a.collisions - b.collisions
    || (a.worldS ?? Infinity) - (b.worldS ?? Infinity) || 0
}

/** Whether a candidate's program can be run. */
export const runnable = (manifest: Manifest) => !manifest.problems?.length

/** The (candidate, seed) pairs with no judged episode yet that are still to be tried: a pair whose episode did not run is tried again, up to RERUNS times. */
export function unjudged(status: Status, ids: readonly string[], seeds: readonly number[], holdout: boolean, live: ReadonlySet<string>): { candidate: string; seed: number }[] {
  const pairs: { candidate: string; seed: number }[] = []
  for (const candidate of ids) for (const seed of seeds) {
    const tried = status.evaluations.filter(view => view.candidate === candidate && view.seed === seed && Boolean(view.holdout) === holdout)
    if (tried.some(judged) || tried.some(view => live.has(view.id))) continue
    if (tried.length <= RERUNS) pairs.push({ candidate, seed })
  }
  return pairs
}

/** The run's best candidate so far: the first in rank among those judged on at least one seed, an earlier one before a later one that is no better. */
export function best(status: Status, config: Pick<Config, "seeds">): Score | undefined {
  const scores = status.candidates.filter(runnable).map(manifest => score(status, manifest.candidate, config.seeds)).filter(found => found.judged > 0)
  return scores.reduce<Score | undefined>((first, found) => first && compare(first, found) <= 0 ? first : found, undefined)
}

const dollars = (views: { usage?: Usage }[]) => `$${views.reduce((sum, view) => sum + (view.usage?.cost ?? 0), 0).toFixed(2)}`
const seconds = (value: number | undefined) => value === undefined ? "-" : `${value.toFixed(1)} s`
const outcome = (view: Outcome, running: boolean) => view.status ?? (running ? "running" : "abandoned")

/** One episode in a few words: its verdict, what was pressed on, how long it took in the world. */
export function verdictText(view: Outcome, running = false): string {
  if (!judged(view)) return [outcome(view, running), view.error].filter(Boolean).join(": ")
  const pressed = collisions(view)
  const pairs = view.measures?.["collision_pairs"]
  const named = pressed && pairs && typeof pairs === "object" ? ` (${Object.entries(pairs).map(([pair, count]) => `${pair} x${String(count)}`).join(", ")})` : ""
  return [`${view.success ? "success" : "failure"}${view.status === "timeout" ? " (wall time ran out)" : ""}`, view.success ? undefined : view.reason, view.cause,
    view.reward === undefined || view.success ? undefined : `reward ${view.reward.toFixed(2)}`, `${pressed} collision${pressed === 1 ? "" : "s"}${named}`,
    `${seconds(view.worldS)} of world time`, view.note].filter(Boolean).join(", ")
}

export function scoreText(found: Score): string {
  return `${found.passes}/${found.seeds} passed, ${found.successes} succeeded, ${found.collisions} collision${found.collisions === 1 ? "" : "s"}, ${seconds(found.worldS)} mean world time of the successes${found.judged < found.seeds ? ` (${found.judged} of ${found.seeds} seeds judged)` : ""}`
}

export function describePractice(view: PracticeView, running: boolean): string {
  return [view.id, `round ${view.round} worker ${view.slot}`, `from ${view.base} on seed ${view.seed}`, view.candidate ? `made ${view.candidate}` : judged(view) ? "left the program as it was" : undefined,
    `its own episode: ${verdictText(view, running)}`, view.wallS === undefined ? undefined : `${view.wallS} s`, view.usage ? dollars([view]) : undefined].filter(Boolean).join(", ")
}

export function describeEvaluation(view: EvaluationView, running: boolean): string {
  return [view.id, `${view.candidate} on ${view.holdout ? "held-out " : ""}seed ${view.seed}`, verdictText(view, running), view.wallS === undefined ? undefined : `${view.wallS} s`].filter(Boolean).join(", ")
}

/** The candidates in rank over the run's seeds, each with its episodes: what status shows of how the programs did. */
export function scoreboard(root: string, status: Status, config: Pick<Config, "seeds" | "holdout">): string[] {
  const scores = status.candidates.map(manifest => ({ manifest, found: score(status, manifest.candidate, config.seeds) }))
    .sort((a, b) => (b.found.judged ? 1 : 0) - (a.found.judged ? 1 : 0) || compare(a.found, b.found))
  return scores.flatMap(({ manifest, found }) => {
    const origin = manifest.practice ? `from ${manifest.parent} by ${manifest.practice}` : "what the workspace had"
    if (!runnable(manifest)) return [`- ${manifest.candidate} (${origin}): not run: ${manifest.problems?.join("; ")}`]
    const held = config.holdout?.length ? score(status, manifest.candidate, config.holdout, true) : undefined
    return [`- ${manifest.candidate} (${origin}): ${found.judged ? scoreText(found) : "not run yet"}${held?.judged ? `; held-out seeds: ${scoreText(held)}` : ""} — ${path.join(candidateDir(root, manifest.candidate), "payload", "programs", PROGRAM)}`,
      ...[...episodes(status, manifest.candidate, config.seeds)].sort(([a], [b]) => a - b).map(([seed, view]) => `  - seed ${seed} (${view.id}): ${verdictText(view)}`),
      ...(config.holdout?.length ? [...episodes(status, manifest.candidate, config.holdout, true)].sort(([a], [b]) => a - b).map(([seed, view]) => `  - held-out seed ${seed} (${view.id}): ${verdictText(view)}`) : [])]
  })
}

/** What the user reads of a run: the candidates in rank first, then every job in one line. */
export function renderStatus(root: string, status: Status, config: Config, running: (id: string) => boolean): string {
  const first = best(status, config)
  return [
    `Run: ${root}`,
    `Task: ${config.task}, seeds ${config.seeds.join(", ")}${config.holdout?.length ? `, held-out seeds ${config.holdout.join(", ")}` : ""}`,
    `Best program: ${first ? `${first.candidate} (${scoreText(first)})` : "none run yet"}`,
    "",
    "Candidates, best first (a program passes an episode it succeeds in without a collision):",
    ...scoreboard(root, status, config),
    "",
    `Practices (${root}/practices/<id>/record):`,
    ...status.practices.map(view => `- ${describePractice(view, running(view.id))}`),
    "",
    `Evaluations (${root}/evaluations/<id>/record):`,
    ...status.evaluations.map(view => `- ${describeEvaluation(view, running(view.id))}`),
    "",
    `Cost: practices ${dollars(status.practices)}`,
  ].join("\n")
}
