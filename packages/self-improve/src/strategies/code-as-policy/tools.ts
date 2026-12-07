import { readFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { define, type Def } from "@kinex/core"
import { ConfigPaths } from "@kinex/core/config/paths"
import { currentScope } from "@kinex/core/scope"
import { pythonDir, selfImproveDir } from "../../common/layout.ts"
import { UNATTENDED, checked } from "../../common/plan.ts"
import { sandboxName } from "../../common/sandbox.ts"
import { current, schedule } from "../../common/schedule.ts"
import { KINEX_SIM, launchOptions, listTasks } from "../../common/sim.ts"
import { drive } from "./drive.ts"
import { PLAN, PROGRAM, STRATEGY } from "./names.ts"
import { createRun, type Config } from "./run.ts"

// The session that plans a run has this strategy's one tool only while it does:
// it approves the plan file and drives the run. Its workers and the children that
// run programs have none.
export const toolNames: readonly string[] = [PLAN]

const count = z.number().int().positive()
const seeds = z.array(z.number().int().nonnegative())
const planFile = z.strictObject({
  task: z.string(), seeds: seeds.min(1), holdout: seeds.default([]),
  rounds: count, workers: count, parallel: count,
  command: z.string().default(KINEX_SIM), launch: z.array(z.string()).optional(),
  practiceTimeoutS: count.default(3600), evaluateTimeoutS: count.default(1800),
})
type Plan = z.infer<typeof planFile>

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`

/**
 * What the user approves, in sections: the task and its seeds, what a round is, how kinex-sim is run, the
 * commands an episode is started, ended and judged with, how programs are ranked, and the sandbox the jobs
 * run in.
 */
export function planText(source: string, plan: Plan, robot: string, sandbox: string): string {
  const launch = launchOptions(plan.launch)
  const also = launch.length ? ` ${launch.join(" ")}` : ""
  return [
    `${STRATEGY} plan ${source}: ${plan.task} on robot ${robot}`,
    `  Every program is run on ${plural(plan.seeds.length, "seed")}: ${plan.seeds.join(", ")}`,
    ...(plan.holdout.length ? [`  The best program is run at the end on ${plural(plan.holdout.length, "held-out seed")}: ${plan.holdout.join(", ")}`] : []),
    "",
    `${plural(plan.rounds, "round")}, ${plural(plan.workers, "worker")} a round, ${plural(plan.parallel, "job")} at a time`,
    "  A round is its workers, each improving the best program in an episode of its own,",
    "  then every new program run by itself on every seed.",
    "",
    ...(plan.command === KINEX_SIM ? ["kinex-sim, below, is the one on PATH"] : ["kinex-sim, below, is run as", `  ${plan.command}`]),
    "",
    "An episode, of a practice or of an evaluation, in a fresh workspace",
    `  start  kinex-sim launch ${plan.task} --execution-mode stepped --early-stop --detach --seed <seed>${also}`,
    "         on a ROS domain of its own, then kinex-sim setup of the task and seed into the workspace",
    "  end    kinex-sim stop",
    "  judge  kinex-sim judge: the simulator's verdict and measures, never a worker's report",
    "",
    `A practice: one worker with the best candidate installed, for at most ${plan.practiceTimeoutS} s;`,
    `  what it leaves in .kinex/programs/${PROGRAM}, with its code, is a new candidate.`,
    `An evaluation: /exec --timeout ${plan.evaluateTimeoutS} .kinex/programs/${PROGRAM} by itself; no model is called.`,
    "",
    "Programs are ranked by the episodes they pass (the task done without a collision),",
    "  then successes, the simulator's reward, fewer collisions and less world time.",
    "",
    "Practices and evaluations run as detached jobs with nobody to approve their steps,",
    `each in a ${sandbox} sandbox that shows it only its own folder.`,
  ].join("\n")
}

/** Reads a plan file, has it approved where `approve` is given, makes the run and drives it until it ends. */
export async function drivePlan(file: string, directory: string, kinex: string, signal?: AbortSignal, approve?: (text: string) => Promise<void>): Promise<string> {
  const source = path.resolve(directory, file)
  const plan = planFile.parse(JSON.parse(await readFile(source, "utf8")))
  const catalog = await listTasks(plan.command)
  const [task = plan.task] = checked([plan.task], catalog)
  const robot = catalog.find(entry => entry.id === task)?.robot ?? ""
  const launch = launchOptions(plan.launch)
  // A seed that is both is not held out.
  const unique = (values: readonly number[]) => [...new Set(values)]
  const holdout = unique(plan.holdout).filter(seed => !plan.seeds.includes(seed))
  const sandbox = await sandboxName({ python: pythonDir(selfImproveDir(kinex)) })
  await approve?.(planText(source, { ...plan, holdout }, robot, sandbox))
  const config: Config = { selection: source, task, robot, seeds: unique(plan.seeds), ...(holdout.length ? { holdout } : {}),
    rounds: plan.rounds, workers: plan.workers, parallel: plan.parallel, practiceTimeoutS: plan.practiceTimeoutS, evaluateTimeoutS: plan.evaluateTimeoutS,
    command: plan.command, ...(launch.length ? { launch } : {}), libRoots: [...currentScope().builtinLibRoots ?? []] }
  const run = await createRun(kinex, config)
  schedule({ strategy: STRATEGY, root: run.root })
  try { return await drive(run, signal) } finally { schedule(undefined) }
}

const planTool = define(PLAN, {
  description: "Approve the completed code-as-policy plan file and drive its run to completion: the user is shown the plan with the commands an episode is started, ended and judged with, and approves it; then practices and evaluations run until the run ends, and the result says how it ended.",
  parameters: z.strictObject({ file: z.string().describe("the plan file, relative to the workspace") }),
  execute: async ({ file }, ctx) => {
    const result = await drivePlan(file, ctx.directory, await ConfigPaths.projectDir(ctx.directory), ctx.abort,
      text => ctx.ask({ permission: UNATTENDED, description: text }))
    return { title: "Policy run", output: result }
  },
})

/** The tools of a session: none for a run's children; the plan tool of the user's session while it plans a run of this strategy. */
export function tools(role?: string): Def[] {
  if (role) return []
  const planned = current()
  return planned?.strategy === STRATEGY && !planned.root ? [planTool] : []
}
