import { spawn } from "node:child_process"
import { open, rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { jobEntry, writeScheduler } from "../../common/agents.ts"
import { locked } from "../../common/lock.ts"
import { EVALUATE, PRACTICE, STRATEGY } from "./names.ts"
import { renderStatus, scan } from "./records.ts"
import type { Run } from "./run.ts"
import { next, requestWord, type Step } from "./scheduler.ts"

// The driver of a run is code, with no model in it: it asks the scheduler what is
// to be done, starts each job it names as a detached process (main.ts), and asks
// again when one ends, until the run ends. Jobs outlive it: a driver started again
// on the run takes the run up where its folder says it is.

/** The jobs a step starts, each as its kind and the word that names it. */
function starts(step: Step): { kind: string; word: string }[] {
  if (step.kind === "practice") return step.slots.map(({ slot }) => ({ kind: PRACTICE, word: requestWord({ slot }) }))
  if (step.kind === "evaluate") return step.pairs.map(pair => ({ kind: EVALUATE, word: requestWord(pair) }))
  return []
}

async function start(root: string, kind: string, word: string): Promise<void> {
  const log = await open(path.join(root, "drive.log"), "a")
  try {
    const job = spawn(process.execPath, [jobEntry, STRATEGY, kind, root, word], { detached: true, stdio: ["ignore", log.fd, log.fd] })
    job.unref()
    await new Promise<void>((resolve, reject) => {
      job.once("error", reject)
      job.once("exit", (code, signal) => code === 0 || signal ? resolve() : reject(new Error(`A ${kind} job exited ${code}; see ${root}/drive.log`)))
    })
  } finally { await log.close() }
}

/** Drives the run until it ends, and returns how it ended with its status. */
export async function drive(run: Run, signal?: AbortSignal): Promise<string> {
  const stop = new AbortController()
  const interrupt = () => stop.abort()
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  const abort = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  try {
    return await locked(path.join(run.root, ".driver"), async () => {
      await rm(path.join(run.root, "stopped.json"), { force: true })
      await writeScheduler(run.root)
      const started = new Set<string>()
      let wake = new AbortController()
      let failure: unknown
      for (;;) {
        if (failure) throw failure
        abort.throwIfAborted()
        wake = new AbortController()
        const step = await next(run)
        if (step.kind === "end") {
          const status = renderStatus(run.root, await scan(run.root), run.config, () => false)
          const then = step.failed ? `/${STRATEGY} drive continues it.` : `/${STRATEGY} install installs its best program.`
          const summary = `The ${STRATEGY} run ${step.failed ? "stopped on an error" : "has ended"}: ${step.reason}.\n${status}\n${then}\nLog: ${run.root}/drive.log`
          if (step.failed) throw new Error(summary)
          return summary
        }
        for (const { kind, word } of starts(step)) {
          const key = `${kind} ${word}`
          if (started.has(key)) continue
          started.add(key)
          start(run.root, kind, word).catch(error => { failure = error }).finally(() => { started.delete(key); wake.abort() })
        }
        const changed = AbortSignal.any([abort, wake.signal])
        await delay(5000, undefined, { signal: changed }).catch(error => { if (!changed.aborted) throw error })
      }
    }, abort)
  } finally {
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
}
