import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { aborted } from "node:util"
import { text } from "node:stream/consumers"
import { Type } from "typebox"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import type { AgentLauncher } from "@kinex/core"
import { spawnProcess } from "@kinex/core/util/process"
import { kinex, modelFlags } from "@kinex/self-improve/common/kinex"
import { childEnv } from "@kinex/self-improve/common/session"
import { removeContainer, sandboxed } from "@kinex/self-improve/common/sandbox"
import type { ForegroundTurn } from "@kinex/self-improve/strategies/code-as-skill/distill"
import { DISTILLER } from "@kinex/self-improve/strategies/code-as-skill/roles"
import { CHECK, PUBLISH } from "@kinex/self-improve/strategies/code-as-skill/names"
import type { SessionControl } from "./extension.ts"
import { agentLauncher } from "./background-agent.ts"

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} })
export const distillFileTools = ["read", "write", "edit", "bash", "grep", "find", "ls"]
const phaseTools = [...distillFileTools, CHECK, PUBLISH, "subagent", "bg_wait"]

async function sandboxTool(turn: ForegroundTurn, name: string, args: unknown, signal: AbortSignal) {
  const env = childEnv(DISTILLER)
  const container = turn.sandbox === "docker" ? `kinex-tool-${randomUUID()}` : undefined
  const argv = sandboxed([process.execPath, kinex.entry!, "__distill-tool", turn.python!], turn.workspace, [],
    turn.sandbox, { ...turn, name: container, env, stdin: true })
  const child = spawnProcess(argv, { env, signal, group: true, cwd: turn.workspace })
  child.stdin.write(JSON.stringify({ name, args }))
  child.stdin.end()
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, text(child.stdout), text(child.stderr)])
    if (code) throw new Error(stderr.trim() || `Sandbox exited ${code}`)
    return JSON.parse(stdout) as Awaited<ReturnType<ToolDefinition["execute"]>>
  } finally { if (container && signal.aborted) await removeContainer(container) }
}

export function foregroundDistillation(pi: ExtensionAPI, control: Pick<SessionControl, "current" | "transcript">) {
  let active = false
  let sealed = false
  async function distill(turn: ForegroundTurn, stop: AbortSignal) {
    const session = control.current()
    const manager = session.sessionManager
    const file = path.join(turn.record, "session.jsonl")
    const phase = new AbortController()
    const signal = AbortSignal.any([phase.signal, stop, AbortSignal.timeout(Math.max(1, turn.deadline - Date.now()))])
    const submitted = Promise.withResolvers<void>()
    const abort = () => submitted.reject(signal.reason)
    const helpers = new Set<Promise<void>>()
    const reports: string[] = []
    const launch = agentLauncher(pi, signal, signal, (task, summary) => reports.push(`${task}: ${summary}`))
    if (!existsSync(file)) await writeFile(file, JSON.stringify({ ...manager.getHeader(), cwd: turn.workspace }) + "\n")
    await Promise.race([session.waitForIdle(), aborted(signal, session)])
    signal.throwIfAborted()
    const tools = pi.getActiveTools()
    const originals = distillFileTools.map(name => session.getToolDefinition(name)!)
    control.transcript(file)
    active = true
    sealed = false
    const install = (tool: ToolDefinition) => pi.registerTool({ ...tool, defaultActive: false, executionMode: "sequential",
      execute(...args) {
        signal.throwIfAborted()
        if (sealed) throw new Error("Candidate already submitted")
        return tool.execute(...args)
      },
    })
    try {
      for (const { name, label, description, parameters } of originals) install({ name, label, description, parameters,
        execute: (_id, args, callSignal) => sandboxTool(turn, name, args, callSignal ? AbortSignal.any([callSignal, signal]) : signal) })
      install({ name: CHECK, label: "Check candidate", description: "Validate library/ and report problems.", parameters: Type.Object({}),
        execute: () => sandboxTool(turn, CHECK, {}, signal) })
      install({ name: "subagent", label: "Delegate", description: "Start one helper in this distillation workspace.",
        parameters: Type.Object({ agent: Type.Literal("delegate"), task: Type.String(), async: Type.Optional(Type.Literal(true)) }),
        async execute(_id, args) {
          if (helpers.size >= turn.helpers) throw new Error(`All ${turn.helpers} helper slots are occupied. Use bg_wait.`)
          const id = randomUUID()
          const spec = { workspace: turn.workspace, record: path.join(turn.record, "session", id, "run-0"),
            deadline: turn.deadline, sandbox: turn.sandbox, image: turn.image, python: turn.python }
          const task = (args as { task: string }).task
          const done = launch({ role: "kinex-helper", task, cwd: turn.workspace, timeoutMs: Math.max(1, turn.deadline - Date.now()),
            args: [kinex.entry!, "__distill-helper", JSON.stringify(spec), task, ...modelFlags()] })
            .catch(error => { reports.push(`${task} failed: ${error}`) })
            .finally(() => helpers.delete(done))
          helpers.add(done)
          return result(`Started helper ${id}`)
        } })
      install({ name: "bg_wait", label: "Wait for helpers", description: "Wait for this round's helpers and collect their outcomes.",
        parameters: Type.Object({}), async execute() { await Promise.all(helpers); return result(reports.splice(0).join("\n") || "No helpers.") } })
      install({ name: PUBLISH, label: "Publish candidate", description: "Submit the finished library to the driver.",
        parameters: Type.Object({}), async execute() {
          if (helpers.size) throw new Error("Helpers are still running. Use bg_wait before publishing.")
          sealed = true
          submitted.resolve()
          return { ...result("Submitted to the driver."), terminate: true }
        } })
      pi.setActiveTools(phaseTools)
      signal.addEventListener("abort", abort, { once: true })
      const first = session.prompt(turn.prompt, { expandPromptTemplates: false }).then(() => {
        const last = session.messages.findLast(message => message.role === "assistant")
        if (last?.role === "assistant" && last.stopReason === "error") throw new Error(last.errorMessage)
      })
      await Promise.all([first, submitted.promise])
    } finally {
      signal.removeEventListener("abort", abort)
      if (signal.aborted) await session.abort()
      phase.abort()
      await Promise.all(helpers)
      await session.waitForIdle()
      active = false
      sealed = false
      control.transcript()
      for (const tool of originals) pi.registerTool(tool)
      pi.setActiveTools(tools)
    }
  }
  return {
    get active() { return active },
    allows: (name: string) => !sealed && phaseTools.includes(name),
    async run(job: Parameters<AgentLauncher>[0], signal: AbortSignal) {
      const child = fork(job.args[0]!, job.args.slice(1), { execArgv: [], silent: true, cwd: job.cwd })
      child.stdout!.resume()
      const errors = text(child.stderr!)
      const lifetime = new AbortController()
      const stop = () => child.kill("SIGTERM")
      signal.addEventListener("abort", stop, { once: true })
      if (signal.aborted) stop()
      let handling = Promise.resolve()
      child.on("message", (turn: ForegroundTurn) => {
        handling = distill(turn, AbortSignal.any([signal, lifetime.signal])).then(() => ({ status: "done" }),
          error => ({ status: error?.name === "TimeoutError" ? "timeout" : "error", error: String(error) }))
          .then(exit => { if (child.connected) child.send(exit, () => {}) })
      })
      try {
        const code = await new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject) })
        if (code) throw new Error((await errors).trim() || `Distillation job exited ${code}`)
      } finally {
        lifetime.abort()
        signal.removeEventListener("abort", stop)
        await handling
      }
    },
  }
}
