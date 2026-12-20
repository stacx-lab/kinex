import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { ImageContent, TextContent } from "@earendil-works/pi-ai"
import { ExecCell, type KinexRuntime, type Result } from "@kinex/core"
import { abortable } from "@kinex/core/util/abort"
import type { KinexCapabilities } from "@kinex/core/integration"
import type { Interaction } from "../interaction.ts"
import { fallback, type Snapshot, type Judge, luna } from "./decision.ts"
import { streamExec } from "./stream.ts"

interface Run {
  id: string
  cell: ExecCell
  result: Promise<Result>
  done?: boolean
  fault?: string
  stopping?: Promise<Result>
}

const UPDATE = "Duplex camera update: the view changed unexpectedly while you were working."

// Keep the original goal and recent corrections within the judge's task budget.
function taskExcerpt(text: string) {
  return text.length <= 2000 ? text : text.slice(0, 900) + "\n...\n" + text.slice(-1095)
}

export function stopRequested(text: string) {
  return /^(?:(?:请)?(?:立刻|立即|马上)?(?:停(?:下|止|一下)?|别动|暂停)|stop(?: now)?|pause|halt)[!！。.?？\s]*$/i.test(text.trim())
}

/** Owned by one Pi session. Source, controls and the formal tool call share exactly one invocation. */
export class DuplexSession {
  private ctx?: ExtensionContext
  private task = ""
  private paused = false
  private agent?: AgentSession["agent"]
  /** Work was interrupted this turn: no further tool call runs until the next one. */
  interrupted = false
  private monitor?: { stop: AbortController; done: Promise<void> }
  private frames?: Snapshot["current"]
  private previous?: Snapshot["previous"]
  private current?: Run
  private draining?: Promise<Result>
  private decision?: AbortController
  /** The reply being generated. observed: a camera update about it has been queued for the model. */
  generation?: { cut: () => void; source: () => string; observed?: boolean }
  steering?: Promise<void>

  constructor(private tools: KinexCapabilities["tools"], private devices: KinexRuntime["devices"],
    private interaction: Interaction, private judge: Judge = luna) {}

  start(ctx: ExtensionContext) {
    this.ctx = ctx
  }

  prompt(text: string) {
    this.task = taskExcerpt(text)
    this.paused = false
  }

  bind(session: AgentSession, eligible: () => boolean) {
    const agent = this.agent = session.agent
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
      const early = !!this.ctx && eligible() && this.interaction.preapproved(this.ctx, "python_tool") &&
        ["openai-completions", "openai-responses", "openai-codex-responses"].includes(model.api) &&
        agent.state.tools.some(tool => tool.name === "exec")
      return streamExec(this, model, early, signal => stream(model, context, { ...options, signal }), options?.signal)
    }
  }

  beginTurn() {
    this.interrupted = false
    this.steering = undefined
    if (this.monitor || !this.ctx || !this.interaction.preapproved(this.ctx, "python_tool")) return
    if (this.judge === luna && !process.env.OPENAI_API_KEY) return
    const stop = new AbortController()
    const done = this.devices.observeCameras(async frames => {
      if (stop.signal.aborted || this.paused || this.decision) return
      const previous = this.frames
      // Seed each camera once. While idle keep the last submitted reference.
      if (previous && !this.generation && !this.executing) return
      this.frames = { ...previous, ...frames }
      if (!previous || !Object.keys(frames).some(name => name in previous)) return
      this.previous = previous
      await this.decide(undefined, frames)
    }, stop.signal)
    this.monitor = { stop, done }
  }

  private get executing() {
    const run = this.current
    return !!run && !run.done && !run.cell.interrupted
  }

  get running() { return !!this.current }

  open(id: string, args: Record<string, unknown>, signal?: AbortSignal, stream?: ExecCell) {
    const ctx = this.ctx
    if (!ctx || this.current || this.draining || this.interrupted) throw new Error("Duplex execution is unavailable")
    const cell = stream ?? new ExecCell()
    if (!stream) cell.append(String(args.python))
    const result = this.interaction.run(ctx, signal, abort => this.tools.call("exec", args, {
      sessionID: ctx.sessionManager.getSessionId(), callID: id, abort, directory: ctx.cwd, cell,
      ask: request => this.interaction.host.ask!(request), questions: questions => this.interaction.questions(questions),
    }))
    const run: Run = { id, cell, result }
    this.current = run
    // finish() and errors can end Python before the model closes the tool call.
    const settled = () => {
      run.done = true
      if (this.current === run) this.generation?.cut()
    }
    void result.then(settled, settled)
    return run
  }

  /** Invoked by the ordinary Pi tool bridge, also for providers without live deltas. */
  async execute(id: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const run = this.current ?? this.open(id, args, signal)
    try {
      if (run.id !== id || args.python !== run.cell.source) {
        this.interrupt(run)
        await run.result
        throw new Error("Duplex tool identity or source changed")
      }
      run.cell.seal()
      if (typeof args.timeout_s === "number") run.cell.retime?.(args.timeout_s)
      const outcome = await Promise.race([run.result, run.cell.interruption.promise])
      // The host reports the stop location before it finishes device cleanup.
      if (typeof outcome === "string" && this.interrupted && !run.stopping && !run.fault && !signal?.aborted) {
        this.draining = run.result
        return run.cell.interruptionResult(outcome)
      }
      const result = await run.result
      const stopped = await run.stopping
      if (stopped?.isError && stopped.title !== "no robot configured") return stopped
      if (run.fault) return { title: "exec (Python)", isError: true, output: run.fault }
      return result
    } finally {
      this.current = undefined
    }
  }

  handles(id: string, args: Record<string, unknown>) {
    return this.current?.id === id || typeof args.python === "string" && !args.file && ExecCell.supports(args.python)
  }

  steer(text: string) {
    if (stopRequested(text)) return this.stop()
    const work = this.decide(text)
    this.steering = work
    void work.finally(() => { if (this.steering === work) this.steering = undefined })
  }

  private async decide(user?: string, frames = this.frames) {
    const { current: run, generation, executing, task } = this
    const visual = user === undefined
    if (!visual) this.task = taskExcerpt(task + "\n" + user)
    if (!executing && !generation) return

    const cell = run?.cell
    if (!visual && executing) cell?.control("freeze")
    this.decision?.abort()
    const decision = this.decision = new AbortController()
    const signal = AbortSignal.any([decision.signal, AbortSignal.timeout(2000)])
    const block = cell?.block
    let source = cell?.source ?? generation?.source() ?? ""
    if (!visual && source.length > 4000) {
      source = source.split("\n", (block?.end ?? 0) + 10).join("\n").slice(-3000) + "\n...\n" + source.slice(-1000)
    }
    const snapshot: Snapshot = {
      task, source, block: block && [block.start, block.end], generating: !!generation, executing, user,
      previous: this.previous, current: frames,
    }
    const response = Promise.resolve().then(() => this.judge(snapshot, signal))
    const choice = await abortable(response, signal).catch(() => fallback(snapshot))
    if (this.decision !== decision) return
    this.decision = undefined
    if (decision.signal.aborted) return
    // The reply it judged ended first, and the reference frames have moved on: the model still gets these
    // frames, after the result of whatever that reply ran.
    if (visual && choice === "INTERRUPT_GENERATION" && generation && this.generation !== generation) return this.observe(generation)
    if (run !== this.current) return
    // A camera decision holds for the whole block it judged, including every pass of a loop.
    if (visual && (run?.done || block !== cell?.block)) return

    if (choice === "INTERRUPT_EXEC" && run) {
      if (visual) this.observe(generation)
      return this.interrupt(run)
    }
    if (choice === "INTERRUPT_GENERATION" && generation && this.generation === generation) {
      if (visual) this.observe(generation)
      cell?.seal(true)
      generation.cut()
    }
    if (!visual) cell?.control("continue")
  }

  /**
   * Tell the model why a camera decision stopped its work, with the current frames if it takes images: a user
   * message Pi sends with its next request, after any tool result, and that starts the next turn. Once per reply.
   */
  private observe(generation?: { observed?: boolean }) {
    const agent = this.agent
    if (!agent || generation?.observed) return
    if (generation) generation.observed = true
    const frames = agent.state.model?.input.includes("image") ? Object.entries(this.frames ?? {}) : []
    const content: (TextContent | ImageContent)[] = [{ type: "text", text: frames.length ? UPDATE + " The current frames follow." : UPDATE }]
    for (const [name, data] of frames) content.push({ type: "text", text: name }, { type: "image", mimeType: "image/jpeg", data })
    agent.steer({ role: "user", content, timestamp: Date.now() })
  }

  private interrupt(run: Run) {
    this.interrupted = true
    run.cell.control("interrupt")
    this.generation?.cut()
  }

  stop(deviceID?: string) {
    const run = this.current
    if (!run || !this.ctx) return
    this.paused = true
    this.decision?.abort()
    this.interrupt(run)
    // The independent device host is reachable even if Python is stuck in native code.
    run.stopping ??= this.tools.call("device_stop", { deviceID }, {
      sessionID: this.ctx.sessionManager.getSessionId(), directory: this.ctx.cwd,
      abort: new AbortController().signal, ask: async () => {}, questions: async () => ({}),
    }).catch(error => ({ title: "stop", isError: true, output: String(error) }))
  }

  async waitForCleanup() {
    const pending = this.draining
    if (!pending) return
    try {
      const result = await pending
      if (result.isError) throw new Error(result.output)
    } finally {
      if (this.draining === pending) this.draining = undefined
    }
  }

  async cleanup() {
    const monitor = this.monitor
    this.monitor = undefined
    monitor?.stop.abort()
    this.frames = this.previous = undefined
    this.decision?.abort()
    this.decision = undefined
    await monitor?.done
    const run = this.current
    if (run) {
      this.interrupt(run)
      await Promise.allSettled([run.result, run.stopping])
      if (run === this.current) this.current = undefined
    }
    await this.waitForCleanup()
  }
}
