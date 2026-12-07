import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { currentScope } from "@kinex/core/scope"
import { judged, spaced } from "../../common/episode.ts"
import { finishJob, type Job, type Result } from "../../common/job.ts"
import { homeOf, pythonDir } from "../../common/layout.ts"
import { preparePython, sharePython } from "../../common/python.ts"
import { START_GAP_S } from "../../common/run.ts"
import { sandboxOf } from "../../common/sandbox.ts"
import { runSession } from "../../common/session.ts"
import { openSim } from "../../common/sim.ts"
import { writeTranscript } from "../../common/transcript.ts"
import { EVALUATIONS, createCandidate, identity, install, manifestOf, payloadDir } from "./candidates.ts"
import { candidateDir } from "./layout.ts"
import { PROGRAM } from "./names.ts"
import { episodes, runnable, scan, score, scoreText, verdictText, type PracticeInput } from "./records.ts"
import { WORKER as ROLE } from "./roles.ts"
import type { Run } from "./run.ts"
import WORKER from "./worker.txt"

// How the candidate a worker starts from did, as the note it finds beside the program.
async function standing(run: Run, base: string): Promise<{ note: string; told: string }> {
  const status = await scan(run.root)
  const manifest = await manifestOf(run.root, base)
  if (!manifest || !runnable(manifest)) return { note: "", told: `You start without a program: write \`.kinex/programs/${PROGRAM}\`.` }
  const found = score(status, base, run.config.seeds)
  const lines = [...episodes(status, base, run.config.seeds)].sort(([a], [b]) => a - b)
    .map(([seed, view]) => {
      const events = view.measures?.["collision_events"]
      return [`- seed ${seed}: ${verdictText(view)}`, ...(Array.isArray(events) && events.length ? [`  collisions, by world time and the pair of bodies: ${JSON.stringify(events)}`] : [])].join("\n")
    })
  const note = [`# How this program did (${base})`, "", `Run by itself from the start of a fresh episode of each seed: ${found.judged ? scoreText(found) : "not run yet"}.`, "", ...lines, ""].join("\n")
  return { note, told: `You start from the best program so far, ${base}: \`.kinex/programs/${PROGRAM}\` and what it uses are in place. ${found.judged ? `Run by itself it did this: ${scoreText(found)}. \`.kinex/memos/${EVALUATIONS}\` has each episode, with every collision's time and pair of bodies.` : "It has not been run by itself yet."} Improve it; rewrite it only where it cannot be improved.` }
}

/** One practice: a fresh episode of the task on one seed, a fresh worker with one candidate installed, and the candidate made of what it leaves. */
export async function runPractice(run: Run, job: Job, input: PracticeInput, signal: AbortSignal): Promise<Result> {
  const python = pythonDir(homeOf(run.root))
  const confinement = { sandbox: await sandboxOf({ image: run.config.image, python }), image: run.config.image, python }
  const sim = await openSim(run.config.command, { task: run.config.task, seed: input.seed, launch: run.config.launch, record: job.record }, job.workspace)
  const base = candidateDir(run.root, input.base)
  const session = await (async () => {
    const { note, told } = await standing(run, input.base)
    await install(base, job.workspace)
    if (note) {
      await mkdir(path.join(job.workspace, ".kinex", "memos"), { recursive: true })
      await writeFile(path.join(job.workspace, ".kinex", "memos", EVALUATIONS), note)
    }
    await sharePython(python, job.workspace)
    await preparePython(python, job.workspace, currentScope().signal)
    await spaced(run.config.startGapS ?? START_GAP_S, signal)
    const rules = WORKER.trim().replaceAll("$TIMEOUT", String(input.timeoutS)).replaceAll("$PROGRAM", PROGRAM).replaceAll("$RUNTIME", String(run.config.evaluateTimeoutS)).replaceAll("$BASE", () => told)
    const prompt = `${sim.instruction.text}\n\n${rules}`
    return runSession(ROLE, job.workspace, job.record, prompt, Date.now() + input.timeoutS * 1000, { ...confinement, signal })
  })().catch(async (error: unknown) => { await sim.close().catch(() => {}); throw error })
  const verdict = await sim.close()
  const outcome = { ...judged(session, verdict), instruction: sim.instruction.text, ...verdict }
  // What the worker left is a candidate where its program or code is not the base's.
  const kinex = path.join(job.workspace, ".kinex")
  const changed = outcome.status !== "error" && await identity(kinex) !== await identity(payloadDir(base))
  const made = changed ? await createCandidate(run.root, kinex, { parent: input.base, practice: job.id, round: input.round }, python) : undefined
  await writeTranscript(job.record, { id: job.id, task: run.config.task, ...outcome, shipped: `Candidate: ${input.base}`,
    kept: made ? `What the worker left is candidate ${made.candidate}: ${payloadDir(candidateDir(run.root, made.candidate))}.` : "The worker left the program and its code as they were." }).catch(() => {})
  return finishJob(job, { ...outcome, ...(made ? { candidate: made.candidate } : {}) })
}
