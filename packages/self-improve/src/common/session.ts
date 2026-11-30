import { createWriteStream, existsSync } from "node:fs"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { spawnProcess } from "@kinex/core/util/process"
import { followSessionProgress, sessionProgress } from "./session-progress.ts"
import { kinex, modelFlags } from "./kinex.ts"
import { outputFile, promptFile, sessionFile } from "./layout.ts"
import { ROLE_VARIABLE, roleName, type Role } from "./roles.ts"
import { removeContainer, sandboxed, type Sandbox } from "./sandbox.ts"

export interface SessionExit {
  status: "done" | "timeout" | "error"
  exitCode: number
  wallS: number
}

/** How a child runs: in which sandbox, with which Docker image, reading which Python environment. */
export interface Confinement { sandbox: Sandbox; image?: string; python?: string }

/** The environment a child of `role` runs with in its sandbox: this process's, less what names the host's kinex-sim or folders the sandbox does not have. */
export function childEnv(role: Role): NodeJS.ProcessEnv {
  // ROS_HOME and ROS_LOG_DIR name host folders the sandbox does not have, where its devices could not
  // start their logging: without them ROS keeps its logs in ~/.ros, in the sandbox's own home.
  const { KINEX_SUBAGENTS: _subagents, KINEX_SIM_PROJECT: _project, VIRTUAL_ENV: _venv, ROS_HOME: _rosHome, ROS_LOG_DIR: _rosLog, ...inherited } = process.env
  // A trial or distillation starts with its own delegation budget.
  for (const name of Object.keys(inherited)) if (name.startsWith("PI_SUBAGENT")) delete inherited[name]
  // kinex-sim is put on PATH by activating its environment; a child never needs it.
  const visible = (entry: string) => !(existsSync(path.join(entry, "kinex-sim")) && existsSync(path.join(entry, "activate")))
  return { ...inherited, [ROLE_VARIABLE]: roleName(role),
    // A child that starts sub-agents of its own has its Kinex open pi-subagents from the start; any other starts none.
    ...(role.subagents ? { KINEX_SUBAGENTS: "on" } : { PI_SUBAGENT_MAX_DEPTH: "0" }),
    PATH: (process.env.PATH ?? "").split(path.delimiter).filter(visible).join(path.delimiter) }
}

// The one place a child's command is built; it runs inside its sandbox.
function command(role: Role, cwd: string, record: string, prompt: string, deadline: number, { sandbox, image, python }: Confinement) {
  if (!kinex.entry) throw new Error("Cannot locate the running Kinex entry point")
  const worker = role.name === "worker" && !kinex.piJob ? ["__worker-subagent", String(deadline)] : []
  const argv = [process.execPath, kinex.entry, ...worker, "run", "--yolo", ...modelFlags(), "--session", sessionFile(record), "--", ...role.first, prompt]
  const env = childEnv(role)
  // A container is named so that it can be removed when the command that started it was killed.
  const container = sandbox === "docker" ? `kinex-self-improve-${process.pid}-${path.basename(path.dirname(record))}-${Date.now()}` : undefined
  // A child writes its transcript. pi-subagents keeps what a session's sub-agents leave (their sessions, artifacts
  // and exports) in the folder of that session's file, so a child whose sub-agents run in its sandbox writes its record.
  const write = role.subagents ? [record] : [sessionFile(record)]
  return { argv: sandboxed(argv, cwd, write, sandbox, { name: container, image, python, env }), env, container }
}

/**
 * Runs one headless Kinex in `cwd`, inside its sandbox, and leaves its record in
 * `record`: the prompt, the transcript Kinex writes into the session file it is
 * given, and its output. The child can write only `cwd`, its transcript (its
 * record, when it starts sub-agents) and Kinex's agent folder. With
 * `resume` the child goes on in the session the record already holds. The child
 * ends at `deadline` or when `signal` aborts.
 */
export async function runSession(role: Role, cwd: string, record: string, prompt: string, deadline: number, options: Confinement & { resume?: boolean; signal?: AbortSignal }): Promise<SessionExit> {
  await mkdir(record, { recursive: true })
  if (!options.resume) {
    await writeFile(promptFile(record), prompt)
    // An empty file opens as a fresh session.
    await writeFile(sessionFile(record), "")
  }
  const started = Date.now()
  const { argv, env, container } = command(role, cwd, record, prompt, deadline, options)
  const progress = kinex.piJob ? sessionProgress(await realpath(record)) : undefined
  await progress?.(true)
  const child = spawnProcess(argv, { cwd, env, group: true, signal: options.signal })
  const watching = new AbortController()
  const observed = progress && followSessionProgress(progress, watching.signal).catch(() => {})
  child.stdin.end()
  const log = createWriteStream(outputFile(record), { flags: "a" })
  const copy = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) {
      log.write(chunk)
      if (kinex.piJob) process.stdout.write(chunk)
    }
  }
  const output = Promise.allSettled([copy(child.stdout), copy(child.stderr)])
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill() }, Math.max(0, deadline - Date.now()))
  const exitCode = await child.exit.finally(async () => {
    clearTimeout(timer)
    watching.abort()
    await observed
  })
  if (container) await removeContainer(container)
  await output
  await new Promise(resolve => log.end(resolve))
  return { status: timedOut ? "timeout" : exitCode === 0 ? "done" : "error", exitCode, wallS: Math.round((Date.now() - started) / 1000) }
}
