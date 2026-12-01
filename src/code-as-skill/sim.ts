import { execFile } from "node:child_process"
import { rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"
import { entries, readJson, running, writeJson } from "./files.ts"
import { simulatorFile } from "./layout.ts"

// The simulator seam: kinex-sim is run as the command a user runs by hand, never imported.
const exec = promisify(execFile)
const Catalog = z.object({ ids: z.array(z.string()), robots: z.record(z.string(), z.string()).default({}) })
const Launched = z.object({ id: z.string().min(1), domain_id: z.number().int() })
const Judged = z.object({ episodes: z.array(z.object({
  success: z.boolean().default(false), step: z.number().optional(), reason: z.string().optional(), cause: z.string().optional(), error: z.string().optional(),
})).min(1) })

export interface Verdict { success: boolean; steps?: number; reason?: string; cause?: string }
export interface Sim { instruction: string; stop(): Promise<void>; judge(): Promise<Verdict> }
interface Command { file: string; first: string[]; env: Record<string, string> }

/** `NAME=value` words first, then the program and what precedes kinex-sim's own command. */
function commandLine(command: string): Command {
  const words = command.trim().split(/\s+/).filter(Boolean)
  const at = words.findIndex(word => !/^[A-Za-z_]\w*=/.test(word))
  const [file = "kinex-sim", ...first] = at < 0 ? [] : words.slice(at)
  const env = Object.fromEntries(words.slice(0, at < 0 ? words.length : at).map(word => [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)]))
  return { file, first, env }
}

async function kinexSim<T extends z.ZodType>({ file, first, env }: Command, args: string[], schema: T): Promise<z.infer<T>> {
  // A failed command may still print the JSON error it failed with.
  const { stdout, failure } = await exec(file, [...first, ...args, "--json"], { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } }).then(
    result => ({ stdout: result.stdout, failure: undefined }),
    (error: Error & { stdout?: string; stderr?: string }) => ({ stdout: error.stdout ?? "", failure: error }))
  const line = stdout.trim().split("\n").at(-1) ?? ""
  const value: unknown = line.startsWith("{") ? JSON.parse(line) : undefined
  const reported = z.object({ error: z.string() }).safeParse(value).data?.error
  if (failure || reported || value === undefined) {
    throw new Error(`kinex-sim ${args[0]}: ${reported ?? (failure?.stderr?.trim() || failure?.message || "no JSON output")}`)
  }
  return schema.parse(value)
}

/** kinex-sim's catalog: each task with its robot. */
export async function listTasks(command: string): Promise<Map<string, string>> {
  const { ids, robots } = await kinexSim(commandLine(command), ["tasks", "list"], Catalog)
  return new Map(ids.map(id => [id, robots[id] ?? ""]))
}

/** The CUDA devices simulators share: the campaign's, those kinex-sim's command is limited to, or what nvidia-smi lists. */
export async function gpuPool(command: string, gpus?: string[]): Promise<string[]> {
  if (gpus) return gpus
  const mask = { ...process.env, ...commandLine(command).env }.CUDA_VISIBLE_DEVICES
  if (mask !== undefined) return mask.split(",").map(device => device.trim()).filter(device => device && device !== "-1")
  // A host without nvidia-smi has no GPU to share.
  const { stdout } = await exec("nvidia-smi", ["--query-gpu=index", "--format=csv,noheader"]).catch(() => ({ stdout: "" }))
  return stdout.split("\n").map(line => line.trim()).filter(line => /^\d+$/.test(line))
}

/** Stops the episodes whose trial died while its lease still names them; returns what happened to each. */
export async function recoverSimulators(trials: string, command: string): Promise<string[]> {
  const outcomes: string[] = []
  for (const trial of await entries(trials)) {
    const file = simulatorFile(path.join(trials, trial))
    const lease = await readJson<{ pid: number; id: string }>(file)
    if (!lease || running(lease.pid)) continue
    // A lease that cannot be stopped now is kept, and tried again next cycle.
    const failure = await kinexSim(commandLine(command), ["stop", lease.id], z.unknown()).then(() => rm(file), (error: unknown) => String(error))
    outcomes.push(failure ? `could not stop the simulator of ${trial} (${lease.id}): ${failure}` : `stopped the simulator of ${trial}: ${lease.id}`)
  }
  return outcomes
}

// A launch is ready once its ROS graph is; its episode starts when the simulator has initialized it, and only then
// states its description. Waits for that as long as a launch may take.
async function description(command: Command, domain: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15 * 60_000
  for (;;) {
    try {
      return await kinexSim(command, ["describe", "--domain-id", String(domain)], z.record(z.string(), z.unknown()))
    } catch (error) {
      if (!String(error).includes("has not started its episode yet") || Date.now() > deadline) throw error
    }
    await delay(1000)
  }
}

// The worker's goal is the launched episode's description: the instruction upstream's evaluator gives its policy,
// then any further text the simulator states (as RoboDojo's detailed instruction).
function instruction(description: Record<string, unknown>, task: string): string {
  const { task: _task, seed: _seed, instruction: stated, ...further } = description
  if (typeof stated !== "string" || !stated.trim()) return (task.split("/")[1] ?? task).replaceAll(/[-_]/g, " ")
  const more = Object.entries(further).filter(([, value]) => typeof value === "string" && value.trim())
    .map(([name, value]) => `${name[0]?.toUpperCase()}${name.slice(1).replaceAll("_", " ")}:\n${String(value).trim()}`)
  return [stated.trim(), ...more].join("\n\n")
}

/**
 * Launches one stepped, early-stopping episode on a ROS domain of its own and exports its workspace into `workspace`.
 * The trial's lease names the run until it is stopped, so the driver stops it if the trial dies first.
 */
export async function openSim(line: string, input: { task: string; seed: number; gpu?: string; launch: readonly string[]; lease: string },
  workspace: string): Promise<Sim> {
  const command = commandLine(line)
  if (input.gpu) Object.assign(command.env, { CUDA_VISIBLE_DEVICES: input.gpu, ...(/^\d+$/.test(input.gpu) ? { MUJOCO_EGL_DEVICE_ID: input.gpu } : {}) })
  const seed = ["--seed", String(input.seed)]
  const run = await kinexSim(command, ["launch", input.task, "--execution-mode", "stepped", "--early-stop", "--detach", ...seed, ...input.launch], Launched)
  await writeJson(input.lease, { pid: process.pid, id: run.id })
  const stop = async () => {
    await kinexSim(command, ["stop", run.id], z.unknown())
    await rm(input.lease)
  }
  try {
    // setup takes the launch's --config, so that the workspace it exports is the one the launch serves.
    const at = input.launch.findIndex(option => option === "--config" || option.startsWith("--config="))
    const config = at < 0 ? [] : input.launch.slice(at, input.launch[at] === "--config" ? at + 2 : at + 1)
    await kinexSim(command, ["setup", input.task, ...seed, ...config, "--directory", workspace, "--domain-id", String(run.domain_id)], z.unknown())
    return { instruction: instruction(await description(command, run.domain_id), input.task), stop, async judge() {
      const episode = (await kinexSim(command, ["judge", run.id], Judged)).episodes.at(-1)!
      // An episode the simulator ended on an error of its own has that error's first line as its cause.
      const cause = episode.cause ?? (episode.reason === "error" ? episode.error?.split("\n").map(part => part.trim()).find(Boolean)?.slice(0, 300) : undefined)
      return { success: episode.success, steps: episode.step, reason: episode.reason, ...(cause ? { cause } : {}) }
    } }
  } catch (error) {
    await stop()
    throw error
  }
}
