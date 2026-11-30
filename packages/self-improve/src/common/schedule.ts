import path from "node:path"
import { alive, unfinished } from "./job.ts"
import { claimFile, lockDir, readJson } from "./layout.ts"
import { locked, running } from "./lock.ts"

export interface Scheduled { strategy: string; root?: string }

let scheduled: Scheduled | undefined
export const current = () => scheduled
export const schedule = (next: Scheduled | undefined) => { scheduled = next }

/** Why a job a call asked for is not done; the session that asked is told, and asks what to start next. */
export class Refused extends Error {}

/** Runs `work` while this process alone holds the run's lock: the scheduler and every job are processes of their own. */
export const alone = <T>(root: string, work: () => Promise<T>, signal?: AbortSignal) => locked(lockDir(root), work, signal)

/** The jobs in `folders` that are being done: those without a result whose process is alive. Any other job without one is abandoned. */
export async function live(folders: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>()
  for (const directory of await unfinished(folders)) if (await alive(directory)) found.add(path.basename(directory))
  return found
}

/** Ends the work in `folders` at once: their jobs' processes are told to stop, and what finished stays on disk. Returns the jobs stopped. */
export async function stopJobs(folders: readonly string[]): Promise<string[]> {
  const stopped: string[] = []
  for (const directory of await unfinished(folders)) {
    const claimed = await readJson<{ pid?: number }>(claimFile(directory)).catch(() => undefined)
    if (typeof claimed?.pid !== "number" || !running(claimed.pid)) continue
    process.kill(claimed.pid, "SIGTERM")
    stopped.push(path.basename(directory))
  }
  return stopped
}
