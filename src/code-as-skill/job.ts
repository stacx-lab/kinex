import { spawn } from "node:child_process"
import { open, readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseSessionEntries } from "@earendil-works/pi-coding-agent"
import { entries, readJson, reserve, running, writeJson } from "./files.ts"
import { claimFile, inputFile, jobLog, resultFile } from "./layout.ts"

// A job is one detached process doing one trial or one principal session in a
// folder of its own: the driver writes input.json and starts it, claim.json names
// its process, and result.json, written once, marks it finished. A job without a
// result whose process is gone was abandoned. Jobs outlive the driver.
export interface Usage { input: number; output: number; cost: number }
export interface Job<Input, Result> {
  id: string
  dir: string
  input: Input
  claim?: { pid: number; startedAt: string }
  result?: Result & { usage: Usage; endedAt: string }
  state: "running" | "finished" | "abandoned"
}

export async function jobsIn<Input, Result>(folder: string): Promise<Job<Input, Result>[]> {
  const jobs: Job<Input, Result>[] = []
  for (const id of await entries(folder)) {
    const dir = path.join(folder, id)
    const input = await readJson<Input>(inputFile(dir))
    if (!input) continue
    const claim = await readJson<Job<Input, Result>["claim"]>(claimFile(dir))
    const result = await readJson<Job<Input, Result>["result"]>(resultFile(dir))
    jobs.push({ id, dir, input, claim, result, state: result ? "finished" : claim && running(claim.pid) ? "running" : "abandoned" })
  }
  return jobs
}

/** Opens a job folder and starts its process (job-worker.ts) in a process group of its own. */
export async function startJob(folder: string, prefix: string, input: object): Promise<string> {
  const dir = path.join(folder, await reserve(folder, prefix))
  await writeJson(inputFile(dir), input)
  const log = await open(jobLog(dir), "a")
  try {
    const worker = fileURLToPath(new URL("./job-worker.ts", import.meta.url))
    const child = spawn(process.execPath, [worker, dir], { detached: true, stdio: ["ignore", log.fd, log.fd] })
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject) })
    await writeJson(claimFile(dir), { pid: child.pid, startedAt: new Date().toISOString() })
    child.unref()
  } finally { await log.close() }
  return dir
}

/** Asks a running job to stop: its process ends its session and stops its simulator itself. */
export function stopJob(job: Job<unknown, unknown>): boolean {
  if (job.state !== "running" || !job.claim) return false
  process.kill(job.claim.pid, "SIGTERM")
  return true
}

// Tokens and cost as Kinex recorded them in the job's sessions: its own and, for a principal, its helpers'.
async function usage(dir: string): Promise<Usage> {
  const total = { input: 0, output: 0, cost: 0 }
  const sessions = (await readdir(dir, { recursive: true })).filter(file => path.basename(file) === "session.jsonl" && !file.split(path.sep).includes("workspace"))
  for (const file of sessions) for (const entry of parseSessionEntries(await readFile(path.join(dir, file), "utf8"))) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue
    const { input, cacheRead, output, cost } = entry.message.usage
    total.input += input + cacheRead
    total.output += output
    total.cost += cost.total
  }
  return total
}

export async function finishJob(dir: string, result: object): Promise<void> {
  await writeJson(resultFile(dir), { ...result, usage: await usage(dir), endedAt: new Date().toISOString() })
}
