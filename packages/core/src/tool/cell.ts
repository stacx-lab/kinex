type Command = "freeze" | "continue" | "interrupt"
type Send = (command: Command | "append" | "seal" | "truncate", text?: string) => void

/** A streamed invocation keeps one copy of its accepted prefix for dispatch and history. */
export class ExecCell {
  private send?: Send
  private prefix = ""
  private sent = 0
  private end?: "seal" | "truncate"
  private mode: Command = "continue"
  readonly interruption = Promise.withResolvers<string>()
  interruptionReason?: string
  /** The running top-level block's first and last line. Each started block is a new object. */
  block?: { start: number; end: number }
  /** Moves the call's deadline, still counted from its start. */
  retime?: (seconds: number) => void

  // A legacy script that starts its own event loop must run outside the cell loop.
  static supports(source: string) {
    return !/(?:^|;)[ \t]*asyncio\.run\s*\(/m.test(source)
  }

  get source() { return this.prefix }
  get interrupted() { return this.mode === "interrupt" }

  interruptionResult(location: string) {
    const reason = this.interruptionReason
    const output = ["interrupted", location, reason && `(${reason})`].filter(Boolean).join(" ")
    return { title: "exec (Python)", output }
  }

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
