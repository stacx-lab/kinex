import path from "node:path"
import { createScope, inScope, withSignal } from "@kinex/core/scope"
import type { Scheduler } from "./common/agents.ts"
import { readJson, schedulerFile, strategyOf } from "./common/layout.ts"
import { kinex } from "./common/kinex.ts"
import { openRunAt } from "./common/run.ts"
import { Refused } from "./common/schedule.ts"
import { strategyNamed } from "./strategies/index.ts"

const [name = "", kind = "", root = "", task] = process.argv.slice(2)
const job = strategyNamed(name)?.jobs[kind]
if (!job || !path.isAbsolute(root) || strategyOf(root) !== name) throw new Error("Invalid job")
const { what, run: work } = job

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

// What a job's process may take beyond its session: launching a simulator, a first build of the shared Python environment, records.
const SLACK_S = 3600

async function main(): Promise<void> {
  const run = await openRunAt(root)
  const scheduler = (await readJson<Scheduler>(schedulerFile(root)))!
  kinex.entry = scheduler.entry
  kinex.args = scheduler.flags
  const abort = new AbortController()
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => abort.abort(new Error("The job was stopped")))
  let deadline: NodeJS.Timeout | undefined
  const within = (seconds: number) => { deadline = setTimeout(() => abort.abort(new Error("The job ran past its deadline")), (seconds + SLACK_S) * 1000) }
  const scope = createScope(run.config.libRoots ? { builtinLibRoots: run.config.libRoots } : {})
  scope.signal = abort.signal
  try {
    console.log(await inScope(scope, () => withSignal(abort.signal, () => work({ root, task, signal: abort.signal, within }))))
  } catch (error) {
    if (error instanceof Refused) { console.log(`Not started: ${error.message}.`); return }
    console.log(abort.signal.aborted ? `The ${what} was stopped and left no result.` : `The ${what} failed: ${message(error)}.`)
    if (!abort.signal.aborted) process.exitCode = 1
  } finally {
    clearTimeout(deadline)
    scope.closed = true
  }
}
await main()
