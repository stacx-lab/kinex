import { cp, stat } from "node:fs/promises"
import path from "node:path"
import { currentScope } from "@kinex/core/scope"
import { judged, spaced } from "../../common/episode.ts"
import { finishJob, type Job, type Result } from "../../common/job.ts"
import { homeOf, inputFile, pythonDir, readJson, recordDir, workspaceDir } from "../../common/layout.ts"
import { preparePython, sharePython } from "../../common/python.ts"
import { START_GAP_S } from "../../common/run.ts"
import { sandboxOf } from "../../common/sandbox.ts"
import { runSession } from "../../common/session.ts"
import { openSim } from "../../common/sim.ts"
import { trialsDir, versionDir } from "./layout.ts"
import { keep } from "./learned.ts"
import { install } from "./library.ts"
import { writeRecord, type TrialInput } from "./records.ts"
import { WORKER as ROLE } from "./roles.ts"
import type { Run } from "./run.ts"
import WORKER from "./worker.txt"
import ROW from "./worker-row.txt"

// kinex-sim does not report an episode's step limit, so a worker is told the
// number only once an earlier trial of its task has been ended at it.
const limitNote = (limit: TrialInput["limit"]) => limit
  ? ` An earlier trial of this task was ended at that limit after ${limit.steps} steps${limit.worldS === undefined ? "" : ` (${limit.worldS.toFixed(1)} s of world time)`}.` : ""

const exists = (target: string) => stat(target).then(() => true, () => false)

/**
 * A trial that continues a row starts with what the trial before it kept beyond its library, as that one's record
 * holds it (learned/), copied over the library this trial installed. Where that record was never written, what the
 * trial kept is read from its workspace now.
 */
export async function continueRow(root: string, from: string, workspace: string): Promise<void> {
  const previous = path.join(trialsDir(root), from)
  if (!(await exists(path.join(recordDir(previous), "learned.md")))) {
    const input = await readJson<TrialInput>(inputFile(previous))
    if (!input) throw new Error(`No trial ${from} to continue`)
    await keep(workspaceDir(previous), versionDir(root, input.library), recordDir(previous))
  }
  // A trial that kept nothing beyond its library leaves the next one the library alone.
  const kept = path.join(recordDir(previous), "learned", ".kinex")
  if (await exists(kept)) await cp(kept, path.join(workspace, ".kinex"), { recursive: true, force: true })
}

/** One trial: a fresh episode of one task, a fresh worker with one library version, the simulator's verdict. */
export async function runTrial(run: Run, job: Job, input: TrialInput, signal: AbortSignal): Promise<Result> {
  const python = pythonDir(homeOf(run.root))
  const confinement = { sandbox: await sandboxOf({ image: run.config.image, python }), image: run.config.image, python }
  const sim = await openSim(run.config.command, { ...input, launch: run.config.launch, record: job.record }, job.workspace)
  const session = await (async () => {
    await install(versionDir(run.root, input.library), job.workspace)
    if (input.follows) await continueRow(run.root, input.follows, job.workspace)
    await sharePython(python, job.workspace)
    await preparePython(python, job.workspace, currentScope().signal)
    // Each worker starts a ROS process per device: workers started in the same
    // moment time each other's device loads out. Simulators still launch together.
    await spaced(run.config.startGapS ?? START_GAP_S, signal)
    const row = input.follows ? `\n\n${ROW.trim().replaceAll("$ROW", String(input.row ?? 2))}` : ""
    const prompt = `${sim.instruction.text}\n\n${WORKER.trim().replaceAll("$TIMEOUT", String(input.timeoutS)).replaceAll("$LIMIT", () => limitNote(input.limit))}${row}`
    return runSession(ROLE, job.workspace, job.record, prompt, Date.now() + input.timeoutS * 1000, { ...confinement, signal })
  })().catch(async (error: unknown) => { await sim.close().catch(() => {}); throw error })
  const verdict = await sim.close()
  const outcome = { ...judged(session, verdict), instruction: sim.instruction.text, instructionSource: sim.instruction.source, ...verdict }
  // A record that cannot be written must not cost the trial its verdict: the distillation writes it again.
  const unwritten = await writeRecord(run.root, { id: job.id, ...input, ...outcome }).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error))
  return finishJob(job, { ...outcome, ...(unwritten ? { recordError: unwritten } : {}) })
}
