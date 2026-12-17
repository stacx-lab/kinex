type Command = "freeze" | "continue" | "finish" | "interrupt"
type Send = (command: Command | "append" | "seal", text?: string) => void

/** A streamed invocation keeps one copy of its accepted prefix for dispatch and history. */
export class ExecCell {
  private send?: Send
  private prefix = ""
  private sent = 0
  private sealed = false
  private mode: Command = "continue"
  line?: number
  onChange?: (text: string, image?: { mimeType: string; data: string }) => void

  // A legacy script that starts its own event loop must run outside the cell loop.
  static supports(source: string) {
    return !/(?:^|;)[ \t]*asyncio\.run\s*\(/m.test(source)
  }

  get source() { return this.prefix }
  get interrupted() { return this.mode === "interrupt" || this.mode === "finish" }

  append(text: string) {
    if (this.sealed || this.interrupted || !text) return
    if (this.prefix.length + text.length > 1_048_576) {
      this.control("interrupt")
      throw new Error("Inline Python exceeds the source limit")
    }
    this.prefix += text
    if (text.includes("\n")) this.flush()
  }

  seal() {
    if (this.sealed || this.interrupted) return
    this.sealed = true
    this.flush()
  }

  // A physical line is the earliest point where Python can accept a statement.
  private flush() {
    if (!this.send || this.interrupted) return
    const end = this.sealed ? this.prefix.length : this.prefix.lastIndexOf("\n") + 1
    if (end > this.sent || this.sealed) this.send(this.sealed ? "seal" : "append", this.prefix.slice(this.sent, end))
    this.sent = end
  }

  control(command: Command) {
    if (this.mode === command || this.interrupted && command !== "interrupt") return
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
