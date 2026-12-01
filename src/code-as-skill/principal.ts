import { existsSync, readFileSync } from "node:fs"
import { cp, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Campaign } from "./config.ts"
import { agentName, fill, writeReference, writeRuns, type TrialJob } from "./corpus.ts"
import { readJson, writeJson } from "./files.ts"
import { finishJob, jobsIn } from "./job.ts"
import { recordDir, resultFile, workspaceDir, type CampaignLayout } from "./layout.ts"
import { check, memoryDir, publish } from "./library.ts"
import { sandboxOf } from "./sandbox.ts"
import { runSession, type Exit } from "./session.ts"
import type { TrialInput, TrialResult } from "./trial.ts"
import FRAME from "./frame.txt"
import NOTICE from "./notice.txt"
import REPAIR from "./repair.txt"
import RULES from "./rules.txt"

// A principal: one Kinex session that turns the campaign's trial records into the
// next version, in a workspace of its own. It runs no trials. Its helpers are
// pi-subagents' `delegate`, which only its workspace loads. A library the gate
// refuses gets short repair turns in the same conversation.
export interface PrincipalInput {
  kind: "principal"
  base: string
  trials: string[]
  fresh: string[]
  /** The failed session this one retries, whose failure it is told (NOTICE.md). */
  retryOf?: string
}
export interface PrincipalResult { status: Exit["status"]; version?: string; problems?: string[]; error?: string }

const REPAIRS = 2
const REPAIR_MS = 30 * 60_000
// The session is told its deadline and ends itself; it is ended this much later.
const GRACE_MS = 10 * 60_000

// pi-subagents exports no package.json: its folder is the one above its entry whose manifest names it.
function subagentsPackage(): string {
  const named = (folder: string) => existsSync(path.join(folder, "package.json"))
    && JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")).name === "pi-subagents"
  let directory = path.dirname(fileURLToPath(import.meta.resolve("pi-subagents")))
  while (!named(directory)) directory = path.dirname(directory)
  return directory
}

async function prepare(campaign: Campaign, layout: CampaignLayout, workspace: string, input: PrincipalInput, trials: TrialJob[]) {
  await writeRuns(campaign, path.join(workspace, "runs"), trials, new Set(input.fresh))
  await writeReference(path.join(workspace, "reference"), trials, campaign.tasks, layout.python)
  // The schedule is each session's own: holds are for the version that session writes.
  const base = path.join(layout.libraries, input.base)
  await cp(base, path.join(workspace, "library"), { recursive: true, filter: source => source !== path.join(memoryDir(base), "schedule.json") })
  await mkdir(path.join(workspace, "notes"))
  if (input.retryOf) {
    const failed = await readJson<PrincipalResult>(resultFile(path.join(layout.principals, input.retryOf)))
    await writeFile(path.join(workspace, "NOTICE.md"), fill(NOTICE, { SESSION: input.retryOf, ERROR: failed?.error ?? "its process was gone" }))
  }
  // Only this workspace loads pi-subagents, with its builtin `delegate` alone.
  await writeJson(path.join(workspace, ".kinex", "agent", "settings.json"), { packages: [subagentsPackage()] })
  const delegate = { disabled: false, ...campaign.principal.thinking ? { thinking: campaign.principal.thinking } : {} }
  await writeJson(path.join(workspace, ".pi", "settings.json"), { subagents: { disableBuiltins: true, agentOverrides: { delegate } } })
}

async function run(campaign: Campaign, layout: CampaignLayout, dir: string, input: PrincipalInput, signal: AbortSignal): Promise<PrincipalResult> {
  const workspace = workspaceDir(dir)
  const trials = (await jobsIn<TrialInput, TrialResult>(layout.trials)).filter(trial => input.trials.includes(trial.id))
  await prepare(campaign, layout, workspace, input, trials)
  const goals = new Map(trials.flatMap(({ input: { task }, result }) => result?.instruction ? [[task, result.instruction.split("\n")[0]!] as const] : []))
  const sandbox = await sandboxOf(layout.python)
  let deadline = Date.now() + campaign.principal.hours * 3_600_000
  const turn = (prompt: string, resume: boolean) => runSession({ role: "principal", agent: campaign.principal, cwd: workspace, record: recordDir(dir),
    prompt, deadline: deadline + GRACE_MS, sandbox, python: layout.python, resume, signal })
  let exit = await turn(fill(`${FRAME.trim()}\n\n${RULES.trim()}`, {
    WORKER: agentName(campaign.worker), TIMEOUT: String(campaign.worker.timeoutS), HELPERS: String(campaign.principal.helpers),
    SESSION: path.basename(dir), DEADLINE: new Date(deadline).toISOString(), HOURS: campaign.principal.hours.toFixed(1),
    TASKS: campaign.tasks.map(task => `- ${task}: ${goals.get(task) ?? "(no trial yet)"}`).join("\n"),
  }), false)
  const gate = () => check(path.join(workspace, "library"), { python: layout.python, tasks: campaign.tasks })
  let problems = exit.status === "done" ? await gate() : []
  for (let repairs = 0; exit.status === "done" && problems.length && repairs < REPAIRS; repairs++) {
    deadline = Date.now() + REPAIR_MS
    exit = await turn(fill(REPAIR.trim(), { PROBLEMS: problems.join("\n"), DEADLINE: new Date(deadline).toISOString() }), true)
    if (exit.status === "done") problems = await gate()
  }
  // Only a session that ended normally publishes: one cut short may leave a half-written library.
  if (exit.status === "timeout") return { status: exit.status, error: "the session ran past its deadline" }
  if (exit.status === "error") return { status: exit.status, error: `the principal exited ${exit.exitCode}; see record/output.log` }
  if (problems.length) return { status: "done", problems }
  return { status: "done", version: await publish(layout.libraries, path.join(workspace, "library"), path.basename(dir)) }
}

export async function principalJob(campaign: Campaign, layout: CampaignLayout, dir: string, input: PrincipalInput, signal: AbortSignal): Promise<string> {
  const result = await run(campaign, layout, dir, input, signal).catch((error: unknown): PrincipalResult => {
    if (signal.aborted) throw error
    return { status: "error", error: error instanceof Error ? error.message : String(error) }
  })
  await finishJob(dir, result)
  if (result.version) return `published ${result.version}`
  return result.problems ? `the gate refused the library: ${result.problems.join("; ")}` : `no version: ${result.error}`
}
