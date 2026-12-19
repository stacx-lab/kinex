import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type ToolCall } from "@earendil-works/pi-ai"
import { PythonSource } from "./source.ts"
import type { DuplexSession } from "./session.ts"

/** Decorate Pi's stream. Pi still owns tool dispatch, tool results, steering and persistence. */
export function streamExec(session: DuplexSession, model: Pick<AssistantMessage, "api" | "provider"> & { id: string }, early: boolean,
  generate: (signal: AbortSignal) => Promise<AssistantMessageEventStream> | AssistantMessageEventStream, parent?: AbortSignal) {
  const generation = new AbortController()
  const signal = parent ? AbortSignal.any([parent, generation.signal]) : generation.signal
  const output = createAssistantMessageEventStream()
  const decoder = new PythonSource()
  let call: { id: string; index: number; run?: ReturnType<DuplexSession["open"]> } | undefined
  // Steering or a provider failure may arrive before the first response event.
  let partial: AssistantMessage = {
    api: model.api, provider: model.provider, model: model.id, role: "assistant",
    timestamp: Date.now(), stopReason: "pending", content: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
  const generationState = { cut, source: () => decoder.source }
  session.generation = generationState

  function detach() {
    if (session.generation === generationState) session.generation = undefined
  }

  // Cut only this generation. Finish a protocol-valid tool call even if its JSON string was still open.
  function cut(fault?: string) {
    if (session.generation !== generationState) return
    detach()
    if (!call?.run) {
      // No exec was admitted. Discard incomplete tool calls, then let Pi deliver the steering message.
      const message: AssistantMessage = {
        ...partial, stopReason: "stop",
        content: [{ type: "text", text: session.visualReplan ? "Generation interrupted before execution (visual observation)." : "Generation interrupted before execution." }],
      }
      output.push({ type: "done", reason: "stop", message })
      generation.abort()
      return
    }
    const { index, run } = call
    if (fault) {
      run.fault = fault
      run.cell.control("interrupt")
    }
    // Complete arguments keep a late description or timeout_s; otherwise only the admitted source remains.
    const block = partial.content[index]
    const args = block?.type === "toolCall" && decoder.matches(block.arguments) ? block.arguments : { python: decoder.source }
    const toolCall: ToolCall = { type: "toolCall", id: call.id, name: "exec", arguments: args }
    const message: AssistantMessage = { ...partial, content: [...partial.content.slice(0, index), toolCall], stopReason: "toolUse" }
    output.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: message })
    output.push({ type: "done", reason: "toolUse", message })
    generation.abort()
  }

  async function forward() {
    const input = await generate(signal)
    // Start inference immediately, but admit no output until the previous devices have stopped.
    await session.waitForCleanup()
    for await (const event of input) {
      // Hold new deltas behind a user correction. Camera checks never stall the stream.
      while (session.steering && !signal.aborted) await session.steering
      if (generation.signal.aborted) return
      if ("partial" in event) partial = event.partial
      if (event.type === "toolcall_start") {
        if (call?.run) {
          // One exec per turn: end the reply with the running call and drop later calls before Pi sees them.
          if (!decoder.closed) call.run.cell.seal(true)
          return cut()
        }
        // Only the first tool can stream. A second call before admission falls back to Pi.
        const block = event.partial.content[event.contentIndex]
        call = early && block?.type === "toolCall" && block.name === "exec" && block.id &&
          !block.thoughtSignature && !block.namespace ? { id: block.id, index: event.contentIndex } : undefined
        early = false
      }
      if (event.type === "toolcall_delta" && call?.index === event.contentIndex) {
        decoder.push(event.delta)
        if (call.run && decoder.invalid) return cut("Invalid streamed arguments after execution began")
        if (!call.run && !signal.aborted && !session.interrupted && decoder.ready) {
          call.run = session.open(call.id, { python: decoder.source }, parent, decoder)
        }
      }
      if (call?.run && event.type === "error" && !parent?.aborted) return cut("Model stream failed during exec")
      if (call?.run && event.type === "done") {
        const final = event.message.content[call.index]
        if (event.reason === "length" || final?.type !== "toolCall" || final.name !== "exec" ||
          final.id !== call.id || !decoder.matches(final.arguments) ||
          event.message.content.filter(block => block.type === "toolCall").length !== 1) {
          return cut("Streamed exec was truncated or its arguments changed")
        }
      }
      output.push(event)
      if (event.type === "done" || event.type === "error") return detach()
    }
    if (!generation.signal.aborted) output.end(await input.result())
  }
  void forward().catch(error => {
    if (call?.run) return cut(String(error))
    detach()
    const reason = signal.aborted ? "aborted" : "error"
    output.push({ type: "error", reason, error: { ...partial, stopReason: reason, errorMessage: String(error) } })
    generation.abort()
  }).finally(detach)
  return output
}
