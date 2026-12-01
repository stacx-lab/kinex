import type { AgentLauncher } from "@kinex/core"
import { spawn } from "node:child_process"
import { open, rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { JOB_SLACK_S, jobEntry, writeScheduler } from "../../common/agents.ts"
import { current, schedule } from "../../common/schedule.ts"
import { recoverSimulators } from "../../common/sim.ts"
import { trialsDir } from "./layout.ts"
import { locked } from "../../common/lock.ts"
import { renderStatus, scan, type TrialInput } from "./records.ts"
import { DISTILL, STRATEGY, TRIAL } from "./names.ts"
import { REPAIRS, REPAIR_S, type Run } from "./run.ts"
import { next } from "./scheduler.ts"

async function start(run: Run, job: TrialInput | number, signal: AbortSignal, launchAgent?: AgentLauncher) {
  const { root, config } = run
  const trial = typeof job === "number" ? undefined : job
  const args = [STRATEGY, ...(trial ? [TRIAL, root, trial.task] : [DISTILL, root])]
  if (launchAgent) {
    const role = trial ? (trial.phase === "train" ? "kinex-worker" : "kinex-backtest") : "kinex-distiller"
    const timeout = trial?.timeoutS ?? config.distillTimeoutS + REPAIRS * REPAIR_S
    return launchAgent({ role, cwd: process.cwd(), args: [jobEntry, "--pi", ...args],
      task: trial ? `Round ${trial.wave} · ${trial.phase} · ${trial.task} · seed ${trial.seed}` : `Distill round ${job}`,
      timeoutMs: (timeout + 2 * JOB_SLACK_S) * 1000 }, signal)
  }
  const log = await open(path.join(root, "drive.log"), "a")
  try {
    const job = spawn(process.execPath, [jobEntry, ...args], { detached: true, stdio: ["ignore", log.fd, log.fd] })
    job.unref()
    await new Promise<void>((resolve, reject) => {
      job.once("error", reject)
      job.once("exit", (code, signal) => code === 0 || signal ? resolve() : reject(new Error(`Job exited ${code}; see ${root}/drive.log`)))
    })
  } finally { await log.close() }
}

export async function drive(run: Run, signal?: AbortSignal, launchAgent?: AgentLauncher): Promise<string> {
  const stop = new AbortController()
  const interrupt = () => stop.abort()
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  const abort = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  let foreground: Promise<void> | undefined
  try {
    return await locked(path.join(run.root, ".driver"), async () => {
      schedule(run)
      await rm(path.join(run.root, "stopped.json"), { force: true })
      await recoverSimulators(trialsDir(run.root), run.config.command)
      await writeScheduler(run.root)
      const started = new Set<string | undefined>()
      let wake = new AbortController()
      let failure: unknown
      for (;;) {
        if (failure) throw failure
        abort.throwIfAborted()
        wake = new AbortController()
        const step = await next(run)
        if (step.kind === "end") {
          const status = renderStatus(run.root, run.config, await scan(run.root), () => false)
          const summary = `${step.reason}\n${status}\nLog: ${run.root}/drive.log`
          if (step.failed) throw new Error(summary)
          return summary
        }
        const jobs = step.kind === "trials" ? step.inputs : step.kind === "distill" ? [step.wave] : []
        for (const job of jobs) {
          const task = typeof job === "number" ? undefined : job.task
          if (started.has(task)) continue
          started.add(task)
          const running = start(run, job, abort, launchAgent).catch(error => { failure = error }).finally(() => { started.delete(task); wake.abort() })
          if (launchAgent && typeof job === "number") foreground = running
        }
        const changed = AbortSignal.any([abort, wake.signal])
        await delay(5000, undefined, { signal: changed }).catch(error => { if (!changed.aborted) throw error })
      }
    }, abort)
  } finally {
    await foreground
    if (current() === run) schedule(undefined)
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
}
