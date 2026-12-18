import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { ExecCell, type Result } from "@kinex/core"
import { abortable } from "@kinex/core/util/abort"
import type { KinexCapabilities } from "@kinex/core/integration"
import type { Interaction } from "../interaction.ts"
import { fallback, type Snapshot, type Judge, luna } from "./decision.ts"
import { streamExec } from "./stream.ts"

interface Run {
  id: string
  cell: ExecCell
  result: Promise<Result>
  frames?: Snapshot["current"]
  previous?: Snapshot["previous"]
  confirmed?: boolean
  done?: boolean
  fault?: string
  stopping?: Promise<Result>
}

export function stopRequested(text: string) {
  return /^(?:(?:请)?(?:立刻|立即|马上)?(?:停(?:下|止|一下)?|别动|暂停)|stop(?: now)?|pause|halt)[!！。.?？\s]*$/i.test(text.trim())
}

/** Owned by one Pi session. Source, controls and the formal tool call share exactly one invocation. */
export class DuplexSession {
  private ctx?: ExtensionContext
  private task = ""
  private paused = false
  private revoked = false
  private current?: Run
  private draining?: Promise<Result>
  private decision?: AbortController
  generation?: { cut: () => void; source: () => string }
  steering?: Promise<void>

  constructor(private tools: KinexCapabilities["tools"], private interaction: Interaction, private judge: Judge = luna) {}

  start(ctx: ExtensionContext) {
    this.ctx = ctx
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
      const early = !!this.ctx && eligible() && this.interaction.preapproved(this.ctx, "python_tool") &&
        ["openai-completions", "openai-responses", "openai-codex-responses"].includes(model.api) &&
        agent.state.tools.some(tool => tool.name === "exec")
      return streamExec(this, model, early, signal => stream(model, context, { ...options, signal }), options?.signal)
    }
  }

  beginTurn() {
    this.revoked = false
    this.decision?.abort()
    this.decision = undefined
    this.steering = undefined
  }

  get interrupted() { return this.revoked }
  get running() { return !!this.current }

  open(id: string, args: Record<string, unknown>, signal?: AbortSignal, stream?: ExecCell) {
    const ctx = this.ctx
    if (!ctx || this.current || this.draining || this.revoked) throw new Error("Duplex execution is unavailable")
    const cell = stream ?? new ExecCell()
    if (!stream) cell.append(String(args.python))
    const result = this.interaction.run(ctx, signal, abort => this.tools.call("exec", args, {
      sessionID: ctx.sessionManager.getSessionId(), callID: id, abort, directory: ctx.cwd, cell,
      ask: request => this.interaction.host.ask!(request), questions: questions => this.interaction.questions(questions),
    }))
    const run: Run = { id, cell, result }
    this.current = run
    if (this.judge !== luna || process.env.OPENAI_API_KEY) {
      cell.onFrames = frames => {
        if (run !== this.current || run.done || cell.interrupted || this.decision) return
        // A missed comparison must not erase the only pre-change sample.
        if (!run.previous || run.confirmed) run.previous = run.frames
        run.confirmed = false
        run.frames = frames
        return this.decide()
      }
    }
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
      const outcome = await Promise.race([run.result, run.cell.interruption.promise])
      if (typeof outcome === "string" && this.revoked && !run.stopping && !run.fault && !signal?.aborted) {
        this.draining = run.result
        return { title: "exec (Python)", output: "interrupted " + outcome }
      }
      const result = await run.result
      const stopped = await run.stopping
      if (stopped?.isError && stopped.title !== "no robot configured") return stopped
      if (run.fault) return { title: "exec (Python)", isError: true, output: run.fault }
      return result
    } finally {
      this.decision?.abort()
      this.decision = undefined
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

  private async decide(user?: string) {
    const run = this.current
    const generation = this.generation
    const cell = run?.cell
    const executing = !!run && !run.done && !run.cell.interrupted
    const task = this.task
    if (user !== undefined) this.task = (task + "\n" + user).slice(-2000)
    if (!executing && !generation) return
    if (user !== undefined && executing) cell?.control("freeze")
    this.decision?.abort()
    const decision = this.decision = new AbortController()
    const signal = AbortSignal.any([decision.signal, AbortSignal.timeout(2000)])
    const line = cell?.line
    const source = cell?.source ?? generation?.source() ?? ""
    const snapshot: Snapshot = {
      task: task.slice(-2000), source: source.length <= 4000 ? source :
        source.split("\n", (line ?? 0) + 10).join("\n").slice(-3000) + "\n...\n" + source.slice(-1000), line,
      generating: !!generation, executing, user, previous: run?.previous, current: run?.frames,
    }
    const response = Promise.resolve().then(() => this.judge(snapshot, signal))
    const choice = await abortable(response, signal).catch(() => fallback(snapshot))
    if (decision.signal.aborted || this.decision !== decision) return
    this.decision = undefined
    if (run !== this.current || (user === undefined && (run?.done || line !== cell?.line))) return

    if (user === undefined && run) run.confirmed = choice === "CONTINUE"
    if (choice === "INTERRUPT_EXEC" && run) return this.interrupt(run)
    if (choice === "INTERRUPT_GENERATION" && generation && this.generation === generation) {
      cell?.seal(true)
      generation.cut()
    }
    if (user !== undefined) cell?.control("continue")
  }

  private interrupt(run: Run) {
    this.revoked = true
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
    this.decision?.abort()
    const run = this.current
    if (run) {
      this.interrupt(run)
      await Promise.allSettled([run.result, run.stopping])
      if (run === this.current) this.current = undefined
    }
    await this.waitForCleanup()
  }
}
