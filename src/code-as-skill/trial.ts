import { cp, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Campaign } from "./config.ts"
import { entries, readJson, writeJson } from "./files.ts"
import { finishJob } from "./job.ts"
import { episodeDir, recordDir, simulatorFile, type CampaignLayout } from "./layout.ts"
import { keep, snapshot } from "./learned.ts"
import { install } from "./library.ts"
import { preparePython, sharePython } from "./python.ts"
import { sandboxOf, type Sandbox } from "./sandbox.ts"
import { modelError, runSession } from "./session.ts"
import { openSim, type Verdict } from "./sim.ts"
import { writeTranscript } from "./transcript.ts"
import WORKER from "./worker.txt"

// A trial: up to N episodes of one task in order with one library version, until
// the first success. Each episode is a fresh simulator episode and a fresh
// worker conversation; what a worker left in its workspace carries over to the
// next episode, which learns only that the previous one did not succeed.
export interface TrialInput {
  kind: "trial"
  task: string
  /** The version shipped: `V<n>` with the task's own part, `eval-V<n>` with the global payload only. */
  label: string
  /** The task's k-th trial in the campaign. */
  attempt: number
  seeds: number[]
  gpu?: string
  timeoutS: number
}
export interface Episode extends Verdict { k: number; seed: number; wallS: number; timeout?: true; error?: string }
export interface TrialResult { scored: boolean; success: boolean; episodes: Episode[]; instruction?: string; error?: string }

interface Context {
  campaign: Campaign
  layout: CampaignLayout
  dir: string
  input: TrialInput
  library: string
  task?: string
  sandbox: Sandbox
  signal: AbortSignal
  /** What the first episode's workspace held before its worker started: what the trial was given. */
  shipped?: Record<string, string>
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
// What kinex-sim exports into each episode's workspace; everything else there is the worker's and carries over.
const EXPORTED = new Set(["workspace.yaml", "devices", "kinex.json", "python"])

async function carry(from: string, to: string) {
  for (const name of await entries(from)) {
    if (name !== ".kinex") await cp(path.join(from, name), path.join(to, name), { recursive: true, verbatimSymlinks: true })
  }
  for (const name of await entries(path.join(from, ".kinex"))) {
    if (!EXPORTED.has(name)) await cp(path.join(from, ".kinex", name), path.join(to, ".kinex", name), { recursive: true, force: true, verbatimSymlinks: true })
  }
}

function prompt(input: TrialInput, k: number, instruction: string, brief: string): string {
  const fill: Record<string, string> = {
    ATTEMPT: String(input.attempt), EPISODE: String(k), EPISODES: String(input.seeds.length), TIMEOUT: String(input.timeoutS),
    PREVIOUS: k > 1 ? ` Episode ${k - 1} of this trial did not succeed; this one may not start as that one did.` : "",
    BRIEF: brief ? `\n\nThe library's brief:\n\n${brief}` : "",
  }
  return `${instruction}\n\n${WORKER.trim().replaceAll(/\$([A-Z]+)/g, (_, name: string) => fill[name]!)}`
}

// The memo a worker ends its last reply with.
async function memo(episode: string): Promise<string | undefined> {
  const history = await readJson<{ role?: string; text?: string }[]>(path.join(episode, "history.json"))
  const words = history?.findLast(entry => entry.role === "assistant" && entry.text)?.text
  const at = words?.search(/^#+\s*For the library/im) ?? -1
  return at >= 0 ? words!.slice(at).trim() : undefined
}

/** One episode: launched, the library installed, what the previous episode left carried over, the worker run, judged. */
async function episode(context: Context, k: number, seed: number, previous?: string): Promise<Episode & { instruction: string }> {
  const { campaign, layout, dir, input, signal } = context
  const folder = episodeDir(dir, k)
  const workspace = path.join(folder, "workspace")
  await mkdir(workspace, { recursive: true })
  const sim = await openSim(campaign.sim.command, { task: input.task, seed, gpu: input.gpu, launch: campaign.sim.launch, lease: simulatorFile(dir) }, workspace)
  const exit = await (async () => {
    const brief = await install(context.library, workspace, context.task)
    if (previous) await carry(previous, workspace)
    else context.shipped = await snapshot(workspace)
    await sharePython(layout.python, workspace)
    await preparePython(layout.python, workspace, signal)
    return runSession({ role: "worker", agent: campaign.worker, cwd: workspace, record: folder, prompt: prompt(input, k, sim.instruction, brief),
      deadline: Date.now() + input.timeoutS * 1000, sandbox: context.sandbox, python: layout.python, signal })
  })().finally(() => sim.stop())
  // An episode says something of the task only if its worker could work: it did not fail before the world moved, and
  // its conversation did not end on a failed model call (a rate limit, say), which is not the task's failure either.
  const verdict = await sim.judge()
  const failed = await modelError(folder)
  const error = failed ? `the model call failed: ${failed}` : exit.status === "error" && !verdict.steps
    ? `the worker exited ${exit.exitCode} before the world moved; see e${k}/output.log` : undefined
  const result: Episode = { k, seed, ...verdict, wallS: exit.wallS, ...exit.status === "timeout" ? { timeout: true as const } : {}, ...error ? { error } : {} }
  await writeJson(path.join(folder, "verdict.json"), result)
  await writeTranscript(folder, { id: `${path.basename(dir)} e${k}`, task: input.task, shipped: `Library: ${input.label}`, ...result, status: exit.status })
  return { ...result, instruction: sim.instruction }
}

async function run(context: Context): Promise<TrialResult> {
  const episodes: Episode[] = []
  const memos: string[] = []
  let instruction: string | undefined
  let error: string | undefined
  for (const [index, seed] of context.input.seeds.entries()) {
    const k = index + 1
    const previous = k > 1 ? path.join(episodeDir(context.dir, k - 1), "workspace") : undefined
    const result = await episode(context, k, seed, previous).catch((cause: unknown) => {
      if (context.signal.aborted) throw cause
      error = `episode ${k}: ${message(cause)}`
    })
    if (!result) break
    const { instruction: stated, ...judged } = result
    instruction ??= stated
    episodes.push(judged)
    const note = await memo(episodeDir(context.dir, k))
    if (note) memos.push(`# Episode ${k}\n\n${note}`)
    if (judged.error || judged.success) break
  }
  const record = recordDir(context.dir)
  await mkdir(record, { recursive: true })
  if (episodes.length) await keep(path.join(episodeDir(context.dir, episodes.length), "workspace"), context.shipped ?? {}, record)
  await writeFile(path.join(record, "memo.md"), memos.join("\n\n") || "No episode left a memo.")
  const judged = episodes.filter(item => !item.error)
  return { scored: judged.length > 0, success: judged.some(item => item.success), episodes, ...instruction ? { instruction } : {}, ...error ? { error } : {} }
}

/** The job: a trial cut short because it was stopped leaves no result; one that failed leaves an unscored one. */
export async function trialJob(campaign: Campaign, layout: CampaignLayout, dir: string, input: TrialInput, signal: AbortSignal): Promise<string> {
  const practice = !input.label.startsWith("eval-")
  const library = path.join(layout.libraries, input.label.replace(/^eval-/, ""))
  const context = { campaign, layout, dir, input, library, ...practice ? { task: input.task } : {}, sandbox: await sandboxOf(layout.python), signal }
  const result = await run(context)
  await finishJob(dir, result)
  const outcome = result.success ? "success" : result.scored ? "no success" : "not scored"
  return `${input.task} with ${input.label}: ${outcome}${result.error ? ` (${result.error})` : ""}`
}
