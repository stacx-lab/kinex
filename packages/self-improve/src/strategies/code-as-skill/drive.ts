import { spawn } from "node:child_process"
import { open } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { jobCommand } from "../../common/agents.ts"
import { writeAgents } from "./agents.ts"
import { DISTILL, STRATEGY, TRIAL } from "./names.ts"
import type { Run } from "./run.ts"
import { next, word, type Step } from "./scheduler.ts"

// A run scheduled by code instead of a session's model: `/code-as-skill drive`.
// It asks the scheduler for the next step, as skill_next does, and starts the
// process of each job the step names itself, the command a session's sub-agent
// would run (main.ts). The scheduler admits every job as it does for a session,
// so which tasks are tried, how often and how many at a time is decided the same
// way; only nobody improvises when something fails.

/** What the processes of the jobs a drive started printed, each its one line of how it ended. */
export const driveLog = (root: string) => path.join(root, "drive.log")

// How often the run's folder is read again while no job this drive started has ended: jobs another Kinex started end too.
const POLL_MS = 30_000

/**
 * Starts the process of one job, the call's words on its standard input, and resolves with its exit code. It is
 * detached and is not the owned process helper's: a job outlives the Kinex that started it, as a sub-agent's does.
 * Its one line goes to the run's drive.log; its heartbeat, which only pi-subagents reads, goes nowhere.
 */
async function startJob(root: string, kind: string, words: string): Promise<number> {
  const log = await open(driveLog(root), "a")
  try {
    const [command, ...args] = jobCommand(STRATEGY, kind)
    const child = spawn(command, args, { detached: true, stdio: ["pipe", log.fd, "ignore"] })
    const exit = new Promise<number>((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", code => resolve(code ?? 128))
    })
    child.stdin?.end(`run=${word(root)}${words ? ` ${words}` : ""}\n`)
    return await exit
  } finally {
    await log.close()
  }
}

/**
 * Schedules the run until it ends and returns how. Each step's jobs are started once: a trial for every task the
 * step names, as many at a time as the plan allows, or the distillation; a task is asked for again only after the
 * process started for it has ended, when the step says whether it is to be tried again. The children are this Kinex
 * on the model it was started with, as for a session that schedules the run.
 */
export async function drive(run: Run, signal?: AbortSignal): Promise<Extract<Step, { kind: "end" }>> {
  await writeAgents(run.root)
  const started = new Map<string, Promise<unknown>>()
  for (;;) {
    signal?.throwIfAborted()
    const step = await next(run)
    if (step.kind === "end") return step
    const wanted = step.kind === "trials" ? step.tasks.map(task => ({ key: `${TRIAL} ${task}`, kind: TRIAL, words: `task=${word(task)}` }))
      : step.kind === "distill" ? [{ key: DISTILL, kind: DISTILL, words: "" }] : []
    for (const job of wanted) {
      if (started.has(job.key)) continue
      // A trial beyond the plan's number would only wait for its admission.
      if (job.kind === TRIAL && [...started.keys()].filter(key => key.startsWith(`${TRIAL} `)).length >= run.config.parallel) break
      // A job's process that cannot be started at all ends the drive with that error.
      started.set(job.key, startJob(run.root, job.kind, job.words).finally(() => started.delete(job.key)))
    }
    await Promise.race([...started.values(), delay(POLL_MS, undefined, { signal })])
  }
}
