import { randomUUID } from "node:crypto"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { AgentLauncher } from "@kinex/core"
import { registerAgentViaEvents } from "pi-subagents/agents"

type Reply = { success: false; error: { message: string } } | { success: true; data: { details: { asyncId: string } } }
interface Completion { toolCallId?: string; success: boolean; summary: string }

export function agentLauncher(pi: ExtensionAPI, signal: AbortSignal, stop: AbortSignal, onResult?: (task: string, summary: string) => void): AgentLauncher {
  const bus = pi.events
  let admission = Promise.resolve()
  return async job => {
    signal.throwIfAborted()
    const requestId = randomUUID()
    const agent = `${job.role}-${requestId.slice(0, 8)}`
    let runId: string | undefined
    const cancel = () => {
      if (runId) bus.emit("subagents:rpc:v1:request", { version: 1, requestId: randomUUID(), method: "stop", params: { id: runId } })
    }
    const done = Promise.withResolvers<void>()
    const detached = () => done.resolve()
    const offComplete = bus.on("subagent:async-complete", data => {
      const event = data as Completion
      if (event.toolCallId !== `rpc-spawn-${requestId}`) return
      if (event.success) { onResult?.(job.task, event.summary); done.resolve() }
      else done.reject(new Error(event.summary))
    })
    const launched = admission.then(async () => {
      signal.throwIfAborted()
      const registration = registerAgentViaEvents({ pi, name: agent, definition: {
        description: job.task, systemPrompt: "Execute the assigned Kinex job.",
        runner: { type: "external-cli", command: process.execPath, args: job.args },
      } })
      const reply = Promise.withResolvers<Reply>()
      const offReply = bus.on(`subagents:rpc:v1:reply:${requestId}`, data => reply.resolve(data as Reply))
      try {
        bus.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "spawn", params: {
          agent, task: job.task, cwd: job.cwd, timeoutMs: job.timeoutMs,
        } })
        const result = await reply.promise
        if (!result.success) throw new Error(result.error.message)
        runId = result.data.details.asyncId
        if (stop.aborted) cancel()
      } finally {
        registration.dispose()
        offReply()
      }
    })
    admission = launched.catch(() => {})
    stop.addEventListener("abort", cancel, { once: true })
    signal.addEventListener("abort", detached, { once: true })
    try {
      await Promise.all([launched, done.promise])
    } finally {
      offComplete()
      signal.removeEventListener("abort", detached)
      stop.removeEventListener("abort", cancel)
    }
  }
}
