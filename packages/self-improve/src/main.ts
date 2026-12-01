import { appendFile } from "node:fs/promises"
import path from "node:path"
import { createScope, inScope, withSignal } from "@kinex/core/scope"
import { JOB_SLACK_S, type Scheduler } from "./common/agents.ts"
import { readJson, schedulerFile, strategyOf } from "./common/layout.ts"
import { kinex } from "./common/kinex.ts"
import { loadRunAt } from "./strategies/code-as-skill/run.ts"
import { Refused } from "./common/schedule.ts"
import { jobs } from "./strategies/code-as-skill/jobs.ts"
import { STRATEGY } from "./strategies/code-as-skill/names.ts"

kinex.piJob = process.argv[2] === "--pi"
const [name = "", kind = "", root = "", task] = process.argv.slice(kinex.piJob ? 3 : 2)
const job = name === STRATEGY ? jobs[kind] : undefined
if (!job || !path.isAbsolute(root) || strategyOf(root) !== name) throw new Error("Invalid job")
const { what, run: work } = job

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

async function report(text: string) {
  if (kinex.piJob) await appendFile(path.join(root, "drive.log"), text + "\n")
  console.log(text)
}

async function main(): Promise<void> {
  const run = await loadRunAt(root)
  const scheduler = (await readJson<Scheduler>(schedulerFile(root)))!
  kinex.entry = scheduler.entry
  kinex.args = scheduler.flags
  const abort = new AbortController()
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => abort.abort(new Error("The job was stopped")))
  if (process.send) process.once("disconnect", () => abort.abort(new Error("Foreground session disconnected")))
  let deadline: NodeJS.Timeout | undefined
  const within = (seconds: number) => { deadline = setTimeout(() => abort.abort(new Error("The job ran past its deadline")), (seconds + JOB_SLACK_S) * 1000) }
  const scope = createScope(run.config.libRoots ? { builtinLibRoots: run.config.libRoots } : {})
  scope.signal = abort.signal
  try {
    await report(await inScope(scope, () => withSignal(abort.signal, () => work({ run, task, signal: abort.signal, within }))))
  } catch (error) {
    if (error instanceof Refused) { await report(`Not started: ${error.message}.`); return }
    await report(abort.signal.aborted ? `The ${what} was stopped and left no result.` : `The ${what} failed: ${message(error)}.`)
    if (!abort.signal.aborted) process.exitCode = 1
  } finally {
    clearTimeout(deadline)
    scope.closed = true
    if (process.connected) process.disconnect()
  }
}
await main()
