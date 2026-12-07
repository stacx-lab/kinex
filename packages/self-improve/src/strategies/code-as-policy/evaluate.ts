import { currentScope } from "@kinex/core/scope"
import { judged, spaced } from "../../common/episode.ts"
import { finishJob, type Job, type Result } from "../../common/job.ts"
import { homeOf, pythonDir } from "../../common/layout.ts"
import { preparePython, sharePython } from "../../common/python.ts"
import { START_GAP_S } from "../../common/run.ts"
import { sandboxOf } from "../../common/sandbox.ts"
import { runSession } from "../../common/session.ts"
import { openSim } from "../../common/sim.ts"
import { install } from "./candidates.ts"
import { candidateDir } from "./layout.ts"
import { PROGRAM } from "./names.ts"
import type { EvaluationInput } from "./records.ts"
import { RUNNER } from "./roles.ts"
import type { Run } from "./run.ts"

/**
 * The direct command a program is run with. exec gives a program two minutes of wall time unless told otherwise,
 * less than a whole task takes: the program has the evaluation's own limit, and the job ends its child at the same.
 */
export const runCommand = (timeoutS: number) => `/exec --timeout ${timeoutS} .kinex/programs/${PROGRAM}`

/**
 * One evaluation: a fresh episode of the task on one seed, and the candidate's program run in it by itself.
 * The child Kinex is sent the direct command that runs a saved program, so no model is called; it runs in
 * the sandbox as a worker does, and the simulator's verdict is the result.
 */
export async function runEvaluation(run: Run, job: Job, input: EvaluationInput, signal: AbortSignal): Promise<Result> {
  const python = pythonDir(homeOf(run.root))
  const confinement = { sandbox: await sandboxOf({ image: run.config.image, python }), image: run.config.image, python }
  const sim = await openSim(run.config.command, { task: run.config.task, seed: input.seed, launch: run.config.launch, record: job.record }, job.workspace)
  const session = await (async () => {
    await install(candidateDir(run.root, input.candidate), job.workspace)
    await sharePython(python, job.workspace)
    await preparePython(python, job.workspace, currentScope().signal)
    await spaced(run.config.startGapS ?? START_GAP_S, signal)
    return runSession(RUNNER, job.workspace, job.record, runCommand(input.timeoutS), Date.now() + input.timeoutS * 1000, { ...confinement, signal })
  })().catch(async (error: unknown) => { await sim.close().catch(() => {}); throw error })
  const verdict = await sim.close()
  return finishJob(job, { ...judged(session, verdict), ...verdict })
}
