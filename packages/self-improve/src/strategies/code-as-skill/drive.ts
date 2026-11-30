import { spawn } from "node:child_process"
import { open, rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { jobEntry, writeScheduler } from "../../common/agents.ts"
import { current, schedule } from "../../common/schedule.ts"
import { locked } from "../../common/lock.ts"
import { renderStatus, scan } from "./records.ts"
import { DISTILL, STRATEGY, TRIAL } from "./names.ts"
import type { Run } from "./run.ts"
import { next } from "./scheduler.ts"

async function start(root: string, task?: string) {
  const log = await open(path.join(root, "drive.log"), "a")
  try {
    const args = task ? [TRIAL, root, task] : [DISTILL, root]
    const job = spawn(process.execPath, [jobEntry, STRATEGY, ...args], { detached: true, stdio: ["ignore", log.fd, log.fd] })
    job.unref()
    await new Promise<void>((resolve, reject) => {
      job.once("error", reject)
      job.once("exit", (code, signal) => code === 0 || signal ? resolve() : reject(new Error(`Job exited ${code}; see ${root}/drive.log`)))
    })
  } finally { await log.close() }
}

export async function drive(run: Run, signal?: AbortSignal, progress?: (message: string) => void): Promise<string> {
  const scheduled = { strategy: STRATEGY, root: run.root }
  const stop = new AbortController()
  const interrupt = () => stop.abort()
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  const abort = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  try {
    return await locked(path.join(run.root, ".driver"), async () => {
      schedule(scheduled)
      await rm(path.join(run.root, "stopped.json"), { force: true })
      await writeScheduler(run.root)
      const since = Date.now()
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
        if (progress) {
          const wave = step.kind === "trials" ? step.inputs[0]!.wave : step.wave
          const jobs = step.kind === "wait" ? step.jobs : step.kind === "distill" ? ["Starting distillation"]
            : step.inputs.map(t => `Starting ${t.phase} · ${t.task} · seed ${t.seed}`)
          progress(`Round ${wave}/${run.config.rounds} · ${Math.floor((Date.now() - since) / 1000)}s elapsed\n${jobs.join("\n")}`)
        }
        const tasks = step.kind === "trials" ? step.inputs.map(input => input.task) : step.kind === "distill" ? [undefined] : []
        for (const task of tasks) {
          if (started.has(task)) continue
          started.add(task)
          start(run.root, task).catch(error => { failure = error }).finally(() => { started.delete(task); wake.abort() })
        }
        const changed = AbortSignal.any([abort, wake.signal])
        await delay(5000, undefined, { signal: changed }).catch(error => { if (!changed.aborted) throw error })
      }
    }, abort)
  } finally {
    if (current() === scheduled) schedule(undefined)
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
}
