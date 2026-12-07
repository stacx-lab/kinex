import { finishJob, type Result } from "../../common/job.ts"
import { inputFile, readJson, recordDir } from "../../common/layout.ts"
import { openRunAt } from "../../common/run.ts"
import { Refused } from "../../common/schedule.ts"
import type { JobCall, JobKind } from "../../common/strategy.ts"
import { runEvaluation } from "./evaluate.ts"
import { EVALUATE, PRACTICE } from "./names.ts"
import { runPractice } from "./practice.ts"
import { describeEvaluation, describePractice, type EvaluationInput, type PracticeInput } from "./records.ts"
import type { Config } from "./run.ts"
import { admit, parseRequest } from "./scheduler.ts"

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

// A job ends itself at its run's limit for it, counted from when the scheduler admitted it.
// One that fails still leaves a result, so it counts as finished: it did not run, and is started again.
// The driver names the job in the word after the run: a practice by its worker's slot, an evaluation as <candidate>@<seed>.
async function practice({ root, task, signal, within }: JobCall): Promise<string> {
  const request = parseRequest(task)
  if (!request || !("slot" in request)) throw new Refused("The call names no worker's slot")
  const run = await openRunAt<Config>(root)
  const job = await admit(run, request)
  within(run.config.practiceTimeoutS)
  const input = await readJson<PracticeInput>(inputFile(job.directory))
  const result: Result = await runPractice(run, job, input!, signal).catch((error: unknown) => finishJob(job, { status: "error", error: message(error) }))
  return `${describePractice({ id: job.id, ...input!, ...result }, false)}\nIts record: ${recordDir(job.directory)} (summary.md first).`
}

async function evaluate({ root, task, signal, within }: JobCall): Promise<string> {
  const request = parseRequest(task)
  if (!request || "slot" in request) throw new Refused("The call names no program and seed, <candidate>@<seed>")
  const run = await openRunAt<Config>(root)
  const job = await admit(run, request)
  within(run.config.evaluateTimeoutS)
  const input = await readJson<EvaluationInput>(inputFile(job.directory))
  const result: Result = await runEvaluation(run, job, input!, signal).catch((error: unknown) => finishJob(job, { status: "error", error: message(error) }))
  return `${describeEvaluation({ id: job.id, ...input!, ...result }, false)}\nIts record: ${recordDir(job.directory)}.`
}

export const jobs: Record<string, JobKind> = {
  [PRACTICE]: { what: "practice", run: practice },
  [EVALUATE]: { what: "evaluation", run: evaluate },
}
