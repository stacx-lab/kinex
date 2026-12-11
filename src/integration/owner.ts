import path from "node:path"
import { createKinexRuntime, type KinexRuntime, type RuntimeOptions } from "@kinex/core"
import type { ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent"
import { Interaction, type Mode } from "./interaction.ts"
import type { Subagents } from "./subagent.ts"

// Workspace ownership outlives SDK sessions and extension reloads.
type Entry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number]

// Recordings trace the conversation; transcript system messages carry the harness prompt and tools.
function conversation(entry: Entry): entry is Extract<Entry, { type: "message" }> {
  return entry.type === "message" && entry.message.role !== "system"
}

export class RoboticsOwner {
  readonly interaction: Interaction
  runtime?: KinexRuntime
  failure?: Error
  // Set by the application once its model runtime exists; programs reach it through the runtime.
  subagents?: Subagents
  // Set by the session in front of the user, which counts what subagents spend.
  appendUsage?: (record: UsageRecord) => void
  private context?: ExtensionContext
  private trace?: ExtensionContext["sessionManager"]
  private observed = new Set<string>()
  constructor(public enableRecording: boolean, mode: Mode, private readonly resources: Pick<RuntimeOptions, "builtinSkillRoots" | "builtinLibRoots" | "reservedToolNames"> = {}) { this.interaction = new Interaction(mode) }

  async enter(cwd: string): Promise<KinexRuntime> {
    const directory = path.resolve(cwd)
    if (this.runtime?.directory === directory) return this.runtime
    await this.dispose()
    this.runtime = createKinexRuntime({ directory, ...this.resources, enableRecording: this.enableRecording, host: {
      ...this.interaction.host,
      subagent: (request, signal) => {
        if (!this.subagents) throw new Error("Subagents are not available in this session")
        return this.subagents.run(request, signal)
      },
      exportTrace: async (sessionID, range) => {
        if (this.trace?.getSessionId() !== sessionID) return { sessionID, messages: [] }
        const entries = this.trace.getBranch().filter(conversation)
        const first = range.first ? entries.findIndex(entry => entry.id === range.first) : 0
        const last = range.last ? entries.findIndex(entry => entry.id === range.last) : entries.length - 1
        return { sessionID, messages: entries.slice(Math.max(0, first), last < 0 ? undefined : last + 1).map(entry => ({
          id: entry.id, role: entry.message.role,
          content: "content" in entry.message ? cleanContent(entry.message.content) : [],
        })) }
      },
    } })
    return this.runtime
  }

  /** The model of the session in front of the user, which subagents use until one is chosen. */
  get model() { return this.context?.model }

  bind(ctx: ExtensionContext) {
    this.context = ctx
    this.trace = ctx.sessionManager
    this.observed = new Set(ctx.sessionManager.getBranch().map(entry => entry.id))
  }

  observeMessages(ctx: ExtensionContext) {
    for (const entry of ctx.sessionManager.getBranch()) {
      if (!conversation(entry) || this.observed.has(entry.id)) continue
      this.observed.add(entry.id)
      this.runtime?.observe({ type: "message", sessionID: ctx.sessionManager.getSessionId(), id: entry.id,
        completed: entry.message.role === "assistant" && entry.message.stopReason !== "toolUse" })
    }
  }

  async leaveSession() {
    this.interaction.reset()
    await this.runtime?.recording.stop({ summary: "Chat session ended" })
    this.trace = undefined
    this.context = undefined
  }

  async dispose() {
    this.interaction.reset()
    const runtime = this.runtime
    this.runtime = undefined
    try { await runtime?.dispose() } finally { this.trace = undefined }
  }
}

function cleanContent(content: unknown): unknown {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return []
  return content.flatMap<unknown>((block: unknown) => {
    if (!block || typeof block !== "object" || !("type" in block)) return []
    if (block.type === "text" && "text" in block) return [{ type: "text", text: block.text }]
    if (block.type === "toolCall" && "name" in block && "arguments" in block) return [{ type: "toolCall", name: block.name, arguments: block.arguments }]
    if (block.type === "image") return [{ type: "image", omitted: true }]
    return []
  })
}
