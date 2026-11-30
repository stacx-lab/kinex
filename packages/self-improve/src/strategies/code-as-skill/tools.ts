import { readFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { define, type Def } from "@kinex/core"
import { ConfigPaths } from "@kinex/core/config/paths"
import { currentScope } from "@kinex/core/scope"
import { homeOf, pythonDir, runOf, selfImproveDir } from "../../common/layout.ts"
import { UNATTENDED, checked } from "../../common/plan.ts"
import { sandboxName } from "../../common/sandbox.ts"
import { current, schedule } from "../../common/schedule.ts"
import { KINEX_SIM, launchOptions, listTasks } from "../../common/sim.ts"
import { candidateDir } from "./distill.ts"
import { drive } from "./drive.ts"
import { check } from "./library.ts"
import { CHECK, PLAN, STRATEGY } from "./names.ts"
import { DISTILLER } from "./roles.ts"
import { createRun } from "./run.ts"

export const toolNames = [PLAN, CHECK]
const count = z.number().int().positive()
const seeds = z.array(z.number().int()).min(1)
const planFile = z.strictObject({
  tasks: z.array(z.string()).min(1), trainSeeds: seeds, testSeeds: seeds,
  rounds: count, parallel: count, tasksPerRound: count, trialsPerWave: count,
  distillerSessions: z.enum(["continue", "fresh"]),
  command: z.string().default(KINEX_SIM), launch: z.array(z.string()).optional(),
  trialTimeoutS: count.default(3600), distillTimeoutS: count.default(7200), helpers: count.default(10),
})

export async function drivePlan(file: string, directory: string, kinex: string, signal?: AbortSignal, approve?: (text: string) => Promise<void>, progress?: (message: string) => void) {
  progress?.("Checking plan and sandbox…")
  const source = path.resolve(directory, file)
  const plan = planFile.parse(JSON.parse(await readFile(source, "utf8")))
  if (plan.trainSeeds.some(seed => plan.testSeeds.includes(seed))) throw new Error("Training and test seeds must be disjoint")
  const catalog = await listTasks(plan.command)
  const tasks = checked(plan.tasks, catalog)
  launchOptions(plan.launch)
  const sandbox = await sandboxName({ python: pythonDir(selfImproveDir(kinex)) })
  const robot = catalog.find(task => task.id === tasks[0])!.robot
  await approve?.(`Run ${source} on ${robot} in ${sandbox}:\n${JSON.stringify(plan, null, 2)}`)
  const run = await createRun(kinex, { ...plan, tasks, robot, selection: source, libRoots: [...currentScope().builtinLibRoots ?? []] })
  schedule({ strategy: STRATEGY, root: run.root })
  try { return await drive(run, signal, progress) } finally { schedule(undefined) }
}

const planTool = define(PLAN, {
  description: "Approve the completed plan.json and drive its run to completion.",
  parameters: z.strictObject({ file: z.string() }),
  execute: async ({ file }, ctx) => {
    const result = await drivePlan(file, ctx.directory, await ConfigPaths.projectDir(ctx.directory), ctx.abort,
      text => ctx.ask({ permission: UNATTENDED, description: text }), ctx.progress)
    return { title: "Practice run", output: result }
  },
})

const checkTool = define(CHECK, {
  description: "The gate: loads library/payload the way Kinex would and returns what does not load, a lib module named like a builtin kinex.lib module, Python in lib/ or programs/ that does not compile, a skill or the brief naming something a lib module does not define, a row in memory/rows that is not a JSON object, and a brief.md longer than 15 lines or 2,000 characters. A library with problems is not published.",
  parameters: z.strictObject({}),
  execute: async (_args, ctx) => {
    // A distiller works in its distillation's workspace, inside the run whose trials' Python compiles its code.
    const problems = await check(candidateDir(ctx.directory), pythonDir(homeOf(runOf(ctx.directory))))
    return { title: problems.length ? `${problems.length} problems` : "No problems", output: problems.join("\n") || "No problems: the library may ship.", isError: problems.length > 0 }
  },
})

export function tools(role?: string): Def[] {
  if (role) return role === DISTILLER.name ? [checkTool] : []
  const planned = current()
  return planned?.strategy === STRATEGY && !planned.root ? [planTool] : []
}
