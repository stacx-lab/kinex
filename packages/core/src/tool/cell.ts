import { create } from "../util/log.ts"

const log = create("cell")
type Command = "freeze" | "continue" | "interrupt"
type Send = (command: Command | "append" | "seal" | "truncate" | "sample", text?: string) => void

/** A streamed invocation keeps one copy of its accepted prefix for dispatch and history. */
export class ExecCell {
  private send?: Send
  private prefix = ""
  private sent = 0
  private end?: "seal" | "truncate"
  private mode: Command = "continue"
  readonly interruption = Promise.withResolvers<string>()
  line?: number
  onFrames?: (frames: Record<string, string>) => void | Promise<void>

  // A legacy script that starts its own event loop must run outside the cell loop.
  static supports(source: string) {
    return !/(?:^|;)[ \t]*asyncio\.run\s*\(/m.test(source)
  }

  get source() { return this.prefix }
  get interrupted() { return this.mode === "interrupt" }

  append(text: string) {
    if (this.end || this.interrupted || !text) return
    if (this.prefix.length + text.length > 1_048_576) {
      this.control("interrupt")
      throw new Error("Inline Python exceeds the source limit")
    }
    this.prefix += text
    if (text.includes("\n")) this.flush()
  }

  seal(truncated = false) {
    if (this.end || this.interrupted) return
    this.end = truncated ? "truncate" : "seal"
    this.flush()
  }

  // A generation cut cannot turn an unfinished line or suite into executable code.
  private flush() {
    if (!this.send || this.interrupted) return
    const end = this.end === "seal" ? this.prefix.length : this.prefix.lastIndexOf("\n") + 1
    if (end > this.sent || this.end) this.send(this.end ?? "append", this.prefix.slice(this.sent, end))
    this.sent = end
  }

  // Only the camera producer waits for the consumer. Progress and cancellation stay live.
  async receiveFrames(frames: Record<string, string>) {
    const send = this.send
    try {
      await this.onFrames?.(frames)
    } catch (error) {
      log.warn("camera check failed", { error: String(error) })
    }
    if (!this.interrupted && send === this.send) send?.("sample")
  }

  control(command: Command) {
    if (this.mode === command || this.interrupted) return
    this.mode = command
    this.send?.(command)
  }

  connect(send: Send) {
    if (this.send) throw new Error("Duplex cell already connected")
    this.send = send
    if (this.mode !== "continue") send(this.mode)
    this.flush()
    return () => { this.send = undefined }
  }
}
