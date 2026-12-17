import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type ToolCall } from "@earendil-works/pi-ai"
import { PythonSource } from "./source.ts"
import type { DuplexSession } from "./session.ts"

/** Decorate Pi's stream. Pi still owns tool dispatch, tool results, steering and persistence. */
export async function streamExec(session: DuplexSession,
  generate: (signal: AbortSignal) => Promise<AssistantMessageEventStream> | AssistantMessageEventStream, parent?: AbortSignal) {
  const generation = new AbortController()
  const signal = parent ? AbortSignal.any([parent, generation.signal]) : generation.signal
  const input = await generate(signal)
  const output = createAssistantMessageEventStream()
  const decoder = new PythonSource()
  let active: ReturnType<DuplexSession["open"]> | undefined
  let partial: AssistantMessage | undefined
  let call: ToolCall | undefined
  let index = -1
  let closed = false

  // Cut only this generation. Finish a protocol-valid tool call even if its JSON string was still open.
  function cut(fault?: string) {
    if (!active || !partial || !call || closed) return
    closed = true
    active.cut = undefined
    if (fault) {
      active.fault = fault
      active.cell.control("interrupt")
    }
    const toolCall: ToolCall = { type: "toolCall", id: active.id, name: "exec", arguments: { python: active.source } }
    const message: AssistantMessage = { ...partial, content: [...partial.content.slice(0, index), toolCall], stopReason: "toolUse" }
    output.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: message })
    output.push({ type: "done", reason: "toolUse", message })
    output.end()
    generation.abort()
  }

  async function forward() {
    for await (const event of input) {
      if (closed) return
      if ("partial" in event) partial = event.partial
      if (event.type === "toolcall_start") {
        if (active) return cut("A streamed exec must be the only tool call")
        const block = event.partial.content[event.contentIndex]
        if (index === -1 && block?.type === "toolCall" && block.name === "exec" && block.id &&
          !block.thoughtSignature && !block.namespace) {
          index = event.contentIndex
          call = block
        } else index = -2
      }
      if (event.type === "toolcall_delta" && call && index === event.contentIndex) {
        decoder.push(event.delta)
        if (active && decoder.invalid) return cut("Invalid streamed arguments after execution began")
        if (!active && !signal.aborted && !session.interrupted && decoder.ready) {
          active = session.open(call.id, { python: decoder.source }, parent, cut)
        }
        if (active && decoder.source.length > active.source.length) {
          active.cell.append(decoder.source.slice(active.source.length))
          active.source = decoder.source
        }
      }
      if (active && event.type === "error" && !parent?.aborted) return cut("Model stream failed during exec")
      if (active && event.type === "done") {
        const final = event.message.content[index]
        if (event.reason === "length" || final?.type !== "toolCall" || final.name !== "exec" ||
          final.id !== active.id || !decoder.matches(final.arguments) ||
          event.message.content.filter(block => block.type === "toolCall").length !== 1) {
          return cut("Streamed exec was truncated or its arguments changed")
        }
        active.cut = undefined
      }
      output.push(event)
    }
    if (!closed) output.end(await input.result())
  }
  void forward().catch(error => {
    if (active) return cut(String(error))
    if (partial) output.push({ type: "error", reason: "error", error: { ...partial, stopReason: "error", errorMessage: String(error) } })
    output.end()
  })
  return output
}
