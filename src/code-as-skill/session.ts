import { createWriteStream } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { parseSessionEntries } from "@earendil-works/pi-coding-agent"
import { spawnProcess } from "@kinex/core/util/process"
import type { Campaign } from "./config.ts"
import { outputFile, promptFile, sessionFile } from "./layout.ts"
import { KINEX, removeContainers, sandboxed, type Sandbox } from "./sandbox.ts"

// The one place a campaign starts a model: a stock headless `kinex run` in a
// sandbox, recorded in its own folder (prompt.md, session.jsonl, output.log). A
// worker starts no sub-agents. A principal's helpers keep their sessions beside
// its own, so a principal may write its whole record folder.
export interface Child {
  role: "worker" | "principal"
  agent: Campaign["worker"] | Campaign["principal"]
  /** The only folder the child may write besides its record. */
  cwd: string
  record: string
  prompt: string
  deadline: number
  sandbox: Sandbox
  /** The campaign's shared Python environment, which the child reads. */
  python: string
  /** Go on in the conversation the record holds. */
  resume?: boolean
  signal: AbortSignal
}
export interface Exit { status: "done" | "timeout" | "error"; exitCode: number; wallS: number }

/** Runs the child to its end or its deadline; a child stopped by `signal` throws, since it ended nothing. */
export async function runSession(child: Child): Promise<Exit> {
  const { cwd, record } = child
  await mkdir(record, { recursive: true })
  if (!child.resume) {
    await writeFile(promptFile(record), child.prompt)
    await writeFile(sessionFile(record), "")
  }
  const argv = [process.execPath, KINEX, "run", "--yolo", "--model", child.agent.model, ...child.agent.thinking ? ["--thinking", child.agent.thinking] : [],
    "--session", sessionFile(record), "--", child.prompt]
  // ROS_HOME and ROS_LOG_DIR name host folders the sandbox lacks: without them ROS logs in the sandbox's ~/.ros.
  const { ROS_HOME: _home, ROS_LOG_DIR: _log, ...env } = process.env
  // A child is a session of its own, not a sub-agent of whatever started the driver; a principal's helpers start none.
  for (const variable of Object.keys(env)) if (variable.startsWith("PI_SUBAGENT")) delete env[variable]
  env.PI_SUBAGENT_MAX_DEPTH = child.role === "principal" ? "1" : "0"
  // A container is named after this job's process, so that the driver can remove it if the job is killed.
  const name = child.sandbox === "docker" ? `${containersOf(process.pid)}${Date.now()}` : undefined
  const own = [cwd, child.role === "principal" ? record : sessionFile(record)]
  const started = Date.now()
  const proc = spawnProcess(sandboxed(child.sandbox, argv, cwd, own, { python: child.python, name, env }), { cwd, env, group: true, signal: child.signal })
  proc.stdin.end()
  const log = createWriteStream(outputFile(record), { flags: "a" })
  const output = Promise.allSettled([proc.stdout, proc.stderr].map(async stream => { for await (const chunk of stream) log.write(chunk) }))
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; proc.kill() }, Math.max(0, child.deadline - Date.now()))
  const exitCode = await proc.exit.finally(() => clearTimeout(timer))
  if (name) await removeContainers(name)
  await output
  await new Promise(resolve => log.end(resolve))
  child.signal.throwIfAborted()
  return { status: timedOut ? "timeout" : exitCode === 0 ? "done" : "error", exitCode, wallS: Math.round((Date.now() - started) / 1000) }
}

/** The error a child's conversation ended on when its last model call failed, a rate limit say; Pi has retried it already. */
export async function modelError(record: string): Promise<string | undefined> {
  const entries = parseSessionEntries(await readFile(sessionFile(record), "utf8"))
  const last = entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant")
  if (last?.type !== "message" || last.message.role !== "assistant" || last.message.stopReason !== "error") return undefined
  return last.message.errorMessage ?? "the model call failed"
}

/** The prefix of the containers a job's children run in, by the job's process id. */
export const containersOf = (pid: number) => `kinex-campaign-${pid}-`
