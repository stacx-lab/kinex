import { appendFile, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import { check as locked, lock } from "proper-lockfile"
import { setupLibRoots } from "@kinex/setup"
import { createScope, inScope } from "@kinex/core/scope"
import { loadCampaign } from "./config.ts"
import { cycle, type State } from "./controller.ts"
import { readJson, running } from "./files.ts"
import { jobsIn, stopJob } from "./job.ts"
import { campaignLayout, type CampaignLayout } from "./layout.ts"
import { check, publish, versions } from "./library.ts"
import type { PrincipalInput, PrincipalResult } from "./principal.ts"
import { sandboxOf } from "./sandbox.ts"
import { gpuPool, listTasks } from "./sim.ts"
import type { TrialInput, TrialResult } from "./trial.ts"

// `kinex code-as-skill`: the process that runs a campaign is its driver. It never
// builds an agent session; its workers and principals are headless Kinex sessions.
const USAGE = `Usage: kinex code-as-skill run <campaign.json>       run the campaign until it ends; run it again to continue
       kinex code-as-skill status [folder]                 tasks solved, episodes, cost, versions
       kinex code-as-skill stop [folder] [--jobs]          stop the driver; --jobs also its trials and principal
       kinex code-as-skill check <library> [--tasks <json>] [--python <dir>]   the gate a library passes to ship

A minimal campaign.json (docs/code-as-skill.md lists every field):
  {"tasks": ["robodojo/stack-bowls"], "worker": {"model": "openai-codex/gpt-6.2-astra"},
   "principal": {"model": "openai-codex/gpt-6.2-astra", "thinking": "xhigh"}}`

export async function runCampaignCommand(args: string[]): Promise<boolean> {
  if (args[0] !== "code-as-skill") return false
  const { values, positionals: [command, ...rest] } = parseArgs({ args: args.slice(1), allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, jobs: { type: "boolean" }, tasks: { type: "string" }, python: { type: "string" },
  } })
  const target = path.resolve(rest[0] ?? ".")
  if (values.help || !command) console.log(USAGE)
  else if (command === "run" && rest.length === 1) await run(await layoutOf(target))
  else if (command === "status" && rest.length <= 1) console.log(await status(await layoutOf(target)))
  else if (command === "stop" && rest.length <= 1) console.log(await stop(await layoutOf(target), values.jobs === true))
  else if (command === "check" && rest.length === 1) {
    const tasks = values.tasks ? await readJson<string[]>(path.resolve(values.tasks)) : undefined
    // A library may not replace Kinex's own kinex.lib modules, setup's included.
    const options = { python: values.python && path.resolve(values.python), tasks }
    const problems = await inScope(createScope({ builtinLibRoots: setupLibRoots }), () => check(target, options))
    console.log(problems.join("\n") || "No problems: the library may ship.")
    if (problems.length) process.exitCode = 1
  } else throw new Error(USAGE)
  return true
}

async function layoutOf(target: string): Promise<CampaignLayout> {
  if ((await stat(target)).isDirectory()) return campaignLayout(target)
  if (path.basename(target) !== "campaign.json") throw new Error(`${target}: a campaign is the folder of its campaign.json`)
  return campaignLayout(path.dirname(target))
}

// The driver holds a lock on campaign.json while it runs, and names itself in driver.pid.
const LOCK = { realpath: false, stale: 30_000 }
async function driverPid(layout: CampaignLayout): Promise<number | undefined> {
  if (!(await locked(layout.config, LOCK))) return undefined
  const pid = Number(await readFile(layout.pid, "utf8").catch(() => ""))
  return pid && running(pid) ? pid : undefined
}

async function run(layout: CampaignLayout): Promise<void> {
  const campaign = await loadCampaign(layout.config)
  const release = await lock(layout.config, LOCK).catch(async () => { throw new Error(`The driver ${await driverPid(layout) ?? "of another process"} runs this campaign already`) })
  await writeFile(layout.pid, String(process.pid))
  const log = async (text: string) => {
    const line = `${new Date().toISOString()} ${text}`
    await appendFile(layout.log, line + "\n")
    console.log(line)
  }
  const stopping = new AbortController()
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stopping.abort())
  try {
    // What would fail every job is found before any starts.
    const catalog = await listTasks(campaign.sim.command)
    const unknown = [...campaign.tasks, ...campaign.evaluation?.tasks ?? []].filter(task => !catalog.has(task))
    if (unknown.length) throw new Error(`kinex-sim has no task ${unknown.join(", ")}`)
    if (new Set(campaign.tasks.map(task => catalog.get(task))).size > 1) throw new Error("A campaign's tasks must use one robot")
    const sandbox = await sandboxOf(layout.python)
    const gpus = await gpuPool(campaign.sim.command, campaign.sim.gpus)
    if (!(await versions(layout.libraries)).length) await publish(layout.libraries, undefined, "empty")
    const state = await readJson<State>(layout.state) ?? { opened: [], batch: 0 }
    const jobs = [...await jobsIn(layout.trials), ...await jobsIn(layout.principals)]
    const seen = new Set(jobs.filter(job => job.state !== "running").map(job => job.id))
    const driver = { campaign, layout, state, gpus, capacity: campaign.capacity ?? Math.max(gpus.length, 1), sandbox, log, lastStart: 0, seen,
      started: new Date().toISOString() }
    await log(`driver ${process.pid}: ${campaign.tasks.length} tasks, ${driver.capacity} trials at once${gpus.length ? ` on GPUs ${gpus}` : ""}, ${sandbox} sandbox`)
    while (!stopping.signal.aborted) {
      // The driver outlives any one cycle's failure; the next cycle reads everything again.
      const { ended, soonS } = await cycle(driver).catch(async (error: unknown) => {
        await log(`cycle failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        return { ended: undefined, soonS: undefined }
      })
      if (ended) return log(ended)
      await delay((soonS ?? campaign.policy.cycleS) * 1000, undefined, { signal: stopping.signal }).catch(() => {})
    }
    await log("driver stopped; its jobs go on, and running it again continues the campaign")
  } finally { await release() }
}

async function stop(layout: CampaignLayout, jobs: boolean): Promise<string> {
  const pid = await driverPid(layout)
  if (pid) process.kill(pid, "SIGTERM")
  const stopped = jobs ? [...await jobsIn(layout.trials), ...await jobsIn(layout.principals)].filter(stopJob).map(job => job.id) : []
  return [pid ? `Stopped the driver ${pid}.` : "No driver runs.", ...jobs ? [`Stopped ${stopped.join(", ") || "no job"}.`] : []].join(" ")
}

async function status(layout: CampaignLayout): Promise<string> {
  const campaign = await loadCampaign(layout.config)
  const trials = await jobsIn<TrialInput, TrialResult>(layout.trials)
  const principals = await jobsIn<PrincipalInput, PrincipalResult>(layout.principals)
  const state = await readJson<State>(layout.state)
  const pid = await driverPid(layout)
  const solved = new Set(trials.filter(trial => /^V\d+$/.test(trial.input.label) && trial.result?.success).map(trial => trial.input.task))
  const cost = [...trials, ...principals].reduce((total, job) => total + (job.result?.usage.cost ?? 0), 0)
  const unsolved = campaign.tasks.filter(task => !solved.has(task))
  const labels = [...new Set(trials.map(trial => trial.input.label))].map(label => {
    const own = trials.filter(trial => trial.input.label === label)
    const active = own.filter(trial => trial.state === "running").length
    const successes = own.filter(trial => trial.result?.success).length
    return `  ${label}: ${successes}/${own.filter(trial => trial.result?.scored).length} successes${active ? `, ${active} running` : ""}`
  })
  const outcome = ({ state: jobState, result }: (typeof principals)[number]) => jobState !== "finished" ? jobState
    : result!.version ? `published ${result!.version}` : result!.problems ? "refused by the gate" : `failed: ${result!.error}`
  return [
    `${layout.dir}: driver ${pid ? `${pid} running` : "not running"}; last: ${(await readFile(layout.log, "utf8").catch(() => "")).trim().split("\n").at(-1) ?? ""}`,
    `Solved ${solved.size}/${campaign.tasks.length} tasks after ${state?.curve?.[0] ?? 0} episodes; cost $${cost.toFixed(2)}. Unsolved: ${unsolved.join(", ") || "none"}`,
    `Versions ${(await versions(layout.libraries)).join(", ")}; successes per version:`, ...labels,
    ...principals.map(job => `  ${job.id} from ${job.input.base}: ${outcome(job)}`),
  ].join("\n")
}
