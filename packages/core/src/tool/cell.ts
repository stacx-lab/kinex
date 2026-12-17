type Command = "freeze" | "continue" | "finish" | "interrupt"
type Send = (command: Command | "append" | "seal", text?: string) => void

/** One invocation. Buffer only until its runtime has started, then use the existing ordered dialog. */
export class ExecCell {
  private send?: Send
  private buffered = ""
  private sealed = false
  private mode: Command = "continue"
  private length = 0
  line?: number
  end?: number
  onChange?: (text: string, image?: { mimeType: string; data: string }) => void

  // A legacy script that starts its own event loop must run outside the cell loop.
  static supports(source: string) {
    return !/(?:^|;)[ \t]*asyncio\.run\s*\(/m.test(source)
  }

  static complete(source: string) {
    const cell = new ExecCell()
    cell.append(source)
    cell.seal()
    return cell
  }

  get interrupted() { return this.mode === "interrupt" || this.mode === "finish" }

  append(text: string) {
    if (this.sealed || this.interrupted || !text) return
    this.length += text.length
    if (this.length > 1_048_576) {
      this.control("interrupt")
      throw new Error("Inline Python exceeds the source limit")
    }
    if (this.send) this.send("append", text)
    else this.buffered += text
  }

  seal() {
    if (this.sealed || this.interrupted) return
    this.sealed = true
    this.send?.("seal")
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
    if (!this.interrupted && this.buffered) send("append", this.buffered)
    if (this.sealed) send("seal")
    this.buffered = ""
    return () => { this.send = undefined }
  }
}
