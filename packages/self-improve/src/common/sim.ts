import { execFile, fork } from "node:child_process"
import { once } from "node:events"
import { rm } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import path from "node:path"
import { text } from "node:stream/consumers"
import { promisify } from "node:util"
import { entries, readJson, simulatorFile } from "./layout.ts"
import { running } from "./lock.ts"
import type { Gpu } from "./gpu.ts"

// The simulator seam: list tasks, open one episode of a task for a workspace,
// close it and read the simulator's own verdict. kinex-sim is called as the
// command a user runs by hand; it is not imported.
export interface Task { id: string; robot: string }
export interface Verdict { success: boolean; steps?: number; worldS?: number; reason?: string; cause?: string; seed?: number }
/** What a worker is told to do, and where it was found: the simulator's own words, or the task's name when it gave none. */
export interface Instruction { text: string; source: "simulator" | "task name" }
export interface Sim { instruction: Instruction; stop(): Promise<void>; judge(): Promise<Verdict> }

const exec = promisify(execFile)

/** The command where a plan names none: kinex-sim on PATH. */
export const KINEX_SIM = "kinex-sim"

/**
 * The command that runs kinex-sim, as a plan gives it: words without quoting, the environment
 * it needs first as NAME=value, then the program and what comes before kinex-sim's own command.
 *   CUDA_VISIBLE_DEVICES=1 /sim/kinex-sim/.venv/bin/kinex-sim
 */
export function commandLine(command: string): { file: string; first: string[]; env: Record<string, string> } {
  const words = command.trim().split(/\s+/).filter(Boolean)
  const set = words.findIndex(word => !/^[A-Za-z_]\w*=/.test(word))
  const [file = KINEX_SIM, ...first] = set < 0 ? [] : words.slice(set)
  return { file, first, env: Object.fromEntries(words.slice(0, set < 0 ? words.length : set).map(word => [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)])) }
}

/** One episode as `kinex-sim judge` reports it. */
interface Judged { success?: boolean; step?: number; time_s?: number; reason?: string; cause?: string; error?: string; seed?: number }

/**
 * The verdict of a judged episode. One the simulator ended on an error of its own (reason "error") has the
 * error's first line as its cause: the record says what stopped the episode, which may be no fault of the task's.
 */
export function verdict(episode: Judged): Verdict {
  const failed = episode.reason === "error" ? episode.error?.split("\n").map(line => line.trim()).find(Boolean)?.slice(0, 300) : undefined
  const cause = episode.cause ?? failed
  return { success: episode.success === true, steps: episode.step, worldS: episode.time_s, reason: episode.reason, ...(cause ? { cause } : {}), seed: episode.seed }
}

// What every trial's launch is given by the method, and the seed, which the plan has a name for: a plan's own launch options may not set them.
const FIXED = ["--execution-mode", "--early-stop", "--detach", "--domain-id", "--json", "--seed"]
// Options of launch that setup takes too: the workspace it exports is the one that launch serves.
const SHARED = ["--config"]
const named = (option: string, names: readonly string[]) => names.find(name => option === name || option.startsWith(`${name}=`))

/** A plan's launch options, refused where one is the method's to give. */
export function launchOptions(options: readonly string[] = []): string[] {
  const fixed = options.map(option => named(option, FIXED)).find(Boolean)
  if (fixed) throw new Error(`${fixed} is not a launch option of a plan: every trial is stepped, ends where the simulator's check does and has a ROS domain of its own, and the seed is the plan's seed`)
  return [...options]
}

// The shared options among the launch options, each with its value.
function shared(options: readonly string[]): string[] {
  return options.flatMap((option, index) => !named(option, SHARED) ? [] : option.includes("=") ? [option] : [option, ...options.slice(index + 1, index + 2)])
}

type SimCommand = ReturnType<typeof commandLine>

export async function kinexSim({ file, first, env }: SimCommand, args: string[]): Promise<Record<string, unknown>> {
  const { stdout, failure } = await exec(file, [...first, ...args, "--json"], { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } })
    .then(result => ({ stdout: result.stdout, failure: undefined }),
      (error: Error & { stdout?: string; stderr?: string }) => ({ stdout: error.stdout ?? "", failure: error }))
  const line = stdout.trim().split("\n").at(-1) ?? ""
  const value: unknown = line.startsWith("{") ? JSON.parse(line) : undefined
  const reported = value && typeof value === "object" && "error" in value ? String(value.error) : undefined
  if (failure || reported || !value) throw new Error(`kinex-sim ${args[0]}: ${reported ?? (failure?.stderr?.trim() || failure?.message || "no JSON output")}`)
  return value as Record<string, unknown>
}

/** kinex-sim's catalog: every task, with the robot it is done with. */
export async function listTasks(command: string): Promise<Task[]> {
  const catalog = await kinexSim(commandLine(command), ["tasks", "list"]) as { ids?: string[]; robots?: Record<string, string> }
  return (catalog.ids ?? []).map(id => ({ id, robot: catalog.robots?.[id] ?? "" }))
}

// A failed stop leaves its ID for the next stop or continue. Only stop runs launched by these trials.
export async function recoverSimulators(trials: string, command: string, waitForStop = false) {
  await Promise.all((await entries(trials)).map(async trial => {
    const file = simulatorFile(path.join(trials, trial))
    for (;;) {
      const lease = await readJson<{ pid: number; id?: string }>(file)
      if (!lease) return
      if (!running(lease.pid)) {
        if (lease.id) await kinexSim(commandLine(command), ["stop", lease.id])
        await rm(file, { force: true })
        return
      }
      if (!waitForStop) return
      await delay(100)
    }
  }))
}

// What a worker is told to do is the task description of the launched episode, which
// `kinex-sim describe` reads from the run's log: the instruction upstream's evaluator gives
// its policy, then any further text the simulator states under a name of its own, as
// RoboDojo's detailed instruction. The task and the seed in it are the trial's own. The
// source is kept with the text, so a worker that was given only the task's name is seen,
// not guessed.
export function instruction(description: Record<string, unknown> | undefined, task: string): Instruction {
  const { task: _task, seed: _seed, instruction: stated, ...further } = description ?? {}
  if (typeof stated !== "string" || !stated.trim()) return { text: (task.split("/")[1] ?? task).replaceAll(/[-_]/g, " "), source: "task name" }
  const more = Object.entries(further).filter(([, text]) => typeof text === "string" && text.trim())
    .map(([name, text]) => `${name[0]?.toUpperCase()}${name.slice(1).replaceAll("_", " ")}:\n${String(text).trim()}`)
  return { text: [stated.trim(), ...more].join("\n\n"), source: "simulator" }
}

/** Launches one stepped episode on a ROS domain of its own and exports that episode's workspace onto that domain. */
export async function openSim(line: string, input: { task: string; gpu?: Gpu; seed?: number; launch?: readonly string[]; record?: string }, workspace: string, signal: AbortSignal): Promise<Sim> {
  const command = commandLine(line)
  if (input.gpu) {
    command.env.CUDA_VISIBLE_DEVICES = input.gpu.device
    if (input.gpu.egl !== undefined) command.env.MUJOCO_EGL_DEVICE_ID = input.gpu.egl
  }
  const seed = input.seed === undefined ? [] : ["--seed", String(input.seed)]
  // The options are the same for every trial of the run; {record} in one is the trial's own record folder.
  const options = launchOptions(input.launch).map(option => input.record ? option.replaceAll("{record}", input.record) : option)
  signal.throwIfAborted()
  const owner = fork(new URL("./sim-owner.ts", import.meta.url), [
    command.file, JSON.stringify(command.first), simulatorFile(path.dirname(workspace)),
    "launch", input.task, "--execution-mode", "stepped", "--early-stop", "--detach", ...seed, ...options,
  ], { execArgv: [], detached: true, env: { ...process.env, ...command.env }, stdio: ["ignore", "ignore", "pipe", "ipc"] })
  const errors = text(owner.stderr!)
  const stopped = once(owner, "exit").then(async ([code]) => {
    if (code !== 0) throw new Error((await errors).trim() || `Simulator owner exited with code ${code}`)
  })
  const release = () => { if (owner.connected) owner.disconnect() }
  const stop = () => { signal.removeEventListener("abort", release); release(); return stopped }
  signal.addEventListener("abort", release, { once: true })
  try {
    const [record] = await Promise.race([once(owner, "message"), stopped.then(() => { throw new Error("Simulator launch ended before ready") })])
    signal.throwIfAborted()
    await kinexSim(command, ["setup", input.task, ...seed, ...shared(options), "--directory", workspace, "--domain-id", String(record.domain_id)])
    const description = await kinexSim(command, ["describe", "--domain-id", String(record.domain_id)]).catch(() => undefined)
    return { instruction: instruction(description, input.task), stop, async judge() {
      const judged = await kinexSim(command, ["judge", record.id]) as { episodes?: Judged[] }
      const outcome = judged.episodes?.at(-1)
      if (!outcome) throw new Error(`kinex-sim judged no episode for run ${record.id}`)
      return verdict(outcome)
    } }
  } catch (error) {
    await stop()
    throw error
  }
}
