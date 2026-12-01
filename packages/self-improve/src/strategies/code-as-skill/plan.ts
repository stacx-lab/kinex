import { readFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import type { AgentLauncher } from "@kinex/core"
import { currentScope } from "@kinex/core/scope"
import { pythonDir, selfImproveDir } from "../../common/layout.ts"
import { checked } from "../../common/plan.ts"
import { sandboxName } from "../../common/sandbox.ts"
import { KINEX_SIM, launchOptions, listTasks } from "../../common/sim.ts"
import { drive } from "./drive.ts"
import { createRun, renameLegacySchedule } from "./run.ts"

const count = z.number().int().positive()
const seeds = z.array(z.number().int()).min(1)
const planFile = z.strictObject({
  tasks: z.array(z.string()).min(1), trainSeeds: seeds, testSeeds: seeds,
  rounds: count, parallel: count, newTasksPerRound: z.union([count, z.array(z.number().int().nonnegative()).min(1)]), trialsPerTask: count,
  distillerSessions: z.enum(["continue", "fresh"]),
  command: z.string().default(KINEX_SIM), launch: z.array(z.string()).optional(),
  trialTimeoutS: count.default(3600), distillTimeoutS: count.default(7200), helpers: count.default(10),
})

export async function drivePlan(file: string, directory: string, kinex: string, signal?: AbortSignal, approve?: (text: string) => Promise<void>, launchAgent?: AgentLauncher) {
  const source = path.resolve(directory, file)
  const plan = planFile.parse(renameLegacySchedule(JSON.parse(await readFile(source, "utf8"))))
  if (plan.trainSeeds.some(seed => plan.testSeeds.includes(seed))) throw new Error("Training and test seeds must be disjoint")
  launchOptions(plan.launch)
  const sandbox = await sandboxName({ python: pythonDir(selfImproveDir(kinex)) })
  await approve?.(`Run ${source} in ${sandbox}:\n${JSON.stringify(plan, null, 2)}`)
  signal?.throwIfAborted()
  const catalog = await listTasks(plan.command)
  const tasks = checked(plan.tasks, catalog)
  const robot = catalog.find(task => task.id === tasks[0])!.robot
  signal?.throwIfAborted()
  const run = await createRun(kinex, { ...plan, tasks, robot, selection: source, libRoots: [...currentScope().builtinLibRoots ?? []] })
  return drive(run, signal, launchAgent)
}
