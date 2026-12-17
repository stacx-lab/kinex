import { randomUUID } from "node:crypto"
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { ExecCell, type Result } from "@kinex/core"
import type { KinexCapabilities } from "@kinex/core/integration"
import type { Interaction } from "../interaction.ts"
import { type Change, type Judge, luna } from "./decision.ts"
import { script } from "./source.ts"
import { streamExec } from "./stream.ts"

interface Run {
  id: string
  cell: ExecCell
  source: string
  result: Promise<Result>
  cut?: () => void
  fault?: string
  decision?: AbortController
  stopping?: Promise<Result>
}

export function stopRequested(text: string) {
  return /^(?:(?:请)?(?:立刻|立即|马上)?(?:停(?:下|止|一下)?|别动|暂停)|stop(?: now)?|pause|halt)[!！。.?？\s]*$/i.test(text.trim())
}

/** Owned by one Pi session. Source, controls and the formal tool call share exactly one invocation. */
export class DuplexSession {
  private namespace = randomUUID()
  private ctx?: ExtensionContext
  private task = ""
  private paused = false
  private revoked = false
  private current?: Run
  private pending?: Change
  private latest?: Change

  constructor(private tools: KinexCapabilities["tools"], private interaction: Interaction, private judge: Judge = luna) {}

  start(ctx: ExtensionContext) {
    this.ctx = ctx
    this.namespace = randomUUID()
  }

  prompt(text: string) {
    this.task = text
    this.paused = false
  }

  bind(session: AgentSession, eligible: () => boolean) {
    const agent = session.agent
    const finish = agent.finishTurn
    agent.finishTurn = async (turn, signal) => {
      const outcome = await finish?.(turn, signal)
      if (!this.paused) return outcome || undefined
      // Pi normally restarts a settled loop to drain steering. Preserve paused input
      // in the transcript without triggering any request until the user resumes.
      const queued = session.clearQueue()
      for (const text of [...queued.steering, ...queued.followUp]) {
        const message = { role: "user" as const, content: text, timestamp: Date.now() }
        session.sessionManager.appendMessage(message)
        agent.state.messages = [...agent.state.messages, message]
      }
      return { action: "end" }
    }
    const stream = agent.streamFunction
    agent.streamFunction = (model, context, options) => {
      if (!this.ctx || !eligible() || !this.interaction.preapproved(this.ctx, "python_tool") ||
        !["openai-completions", "openai-responses", "openai-codex-responses"].includes(model.api) ||
        !agent.state.tools.some(tool => tool.name === "exec")) return stream(model, context, options)
      return streamExec(this, signal => stream(model, context, { ...options, signal }), options?.signal)
    }
  }

  beginTurn() {
    this.revoked = false
    this.pending = undefined
    this.latest = undefined
  }

  get interrupted() { return this.revoked }
  get running() { return !!this.current }

  open(id: string, args: Record<string, unknown>, signal?: AbortSignal, cut?: () => void) {
    const ctx = this.ctx
    if (!ctx || this.current || this.revoked) throw new Error("Duplex execution is unavailable")
    const cell = new ExecCell(this.namespace)
    const source = String(args.python)
    cell.append(source)
    const result = this.interaction.run(ctx, signal, abort => this.tools.call("exec", args, {
      sessionID: ctx.sessionManager.getSessionId(), callID: id, abort, directory: ctx.cwd, cell,
      ask: request => this.interaction.host.ask!(request), questions: questions => this.interaction.questions(questions),
    }))
    const run: Run = { id, cell, source, result, cut }
    this.current = run
    cell.onChange = (text, image) => {
      if (this.current === run) this.change({ type: "environment", text, image })
    }
    // finish() and failures can both precede the end of the argument stream.
    void result.then(() => run.cut?.(), () => run.cut?.())
    if (this.pending) {
      const event = this.pending
      this.pending = undefined
      this.change(event)
    }
    return run
  }

  /** Invoked by the ordinary Pi tool bridge, also for providers without live deltas. */
  async execute(id: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const run = this.current ?? this.open(id, args, signal)
    try {
      if (run.id !== id || args.python !== run.source) {
        this.revoke(run, false)
        await run.result
        throw new Error("Duplex tool identity or source changed")
      }
      run.cell.seal()
      const result = await run.result
      const stopped = await run.stopping
      if (stopped?.isError && stopped.title !== "no robot configured") return stopped
      if (run.fault) return { title: "exec (Python)", isError: true, output: run.fault }
      return result
    } finally {
      run.decision?.abort()
      this.current = undefined
    }
  }

  handles(id: string, args: Record<string, unknown>) {
    return this.current?.id === id || typeof args.python === "string" && !args.file && !script(args.python)
  }

  change(event: Change) {
    const run = this.current
    if (!run) {
      if (this.pending?.type === "user") {
        if (event.type === "user") this.pending.text += "\n" + event.text
      } else this.pending = event
      return
    }
    if (event.type === "user" && stopRequested(event.text)) {
      this.pause()
      return
    }
    if (this.revoked) {
      if (event.type === "user") this.revoke(run, false)
      return
    }
    if (event.type === "environment" && run.decision) {
      this.latest = event
      return
    }
    run.cell.control("freeze")
    run.decision?.abort()
    const decision = run.decision = new AbortController()
    const signal = AbortSignal.any([decision.signal, AbortSignal.timeout(2000)])
    const line = run.cell.line
    const source = run.source.split("\n").slice(0, (line ?? 0) + 5).join("\n").slice(-4000)
    const snapshot = { task: this.task.slice(-2000), source, line, event }
    if (event.type === "user") this.task = (this.task + "\n" + event.text).slice(-2000)
    const timeout = new Promise<"INTERRUPT">(resolve => {
      signal.addEventListener("abort", () => resolve("INTERRUPT"), { once: true })
    })
    const response = Promise.resolve().then(() => this.judge(snapshot, signal))
    void Promise.race([response, timeout]).catch(() => "INTERRUPT" as const).then(choice => {
      if (this.current !== run || decision.signal.aborted) return
      run.decision = undefined
      if (signal.aborted) choice = "INTERRUPT"
      if (choice === "CONTINUE") {
        if (!this.latest) return run.cell.control("continue")
        const next = this.latest
        this.latest = undefined
        return this.change(next)
      }
      if (choice === "PAUSE") return this.pause()
      this.revoke(run, choice === "FINISH_CURRENT" && line !== undefined && line === run.cell.line)
    })
  }

  private revoke(run: Run, finish: boolean) {
    this.revoked = true
    run.decision?.abort()
    run.cell.control(finish ? "finish" : "interrupt")
    run.cut?.()
  }

  pause(deviceID?: string) {
    const run = this.current
    if (!run || !this.ctx) return
    this.paused = true
    this.revoke(run, false)
    // The independent device host is reachable even if Python is stuck in native code.
    run.stopping ??= this.tools.call("device_stop", { deviceID }, {
      sessionID: this.ctx.sessionManager.getSessionId(), directory: this.ctx.cwd,
      abort: new AbortController().signal, ask: async () => {}, questions: async () => ({}),
    }).catch(error => ({ title: "stop", isError: true, output: String(error) }))
  }

  async cleanup() {
    const run = this.current
    if (run) {
      this.revoke(run, false)
      await Promise.allSettled([run.result, run.stopping])
      if (run === this.current) this.current = undefined
    }
  }
}
