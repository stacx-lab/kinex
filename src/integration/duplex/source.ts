import { ExecCell } from "@kinex/core"

const late = new Set(["description", "timeout_s"])

/** Only an inline python string, with at most a description and timeout_s, may stream.
 * Consume actual argument deltas, never a provider's repaired partial object. */
export class PythonSource extends ExecCell {
  private buffer = ""
  private state: "header" | "python" | "closed" | "invalid" = "header"

  get invalid() { return this.state === "invalid" }

  get ready() {
    if (this.state !== "python" || !ExecCell.supports(this.source)) return false
    // Keep a legacy script's import preamble buffered until we see how it runs.
    const lines = this.source.slice(0, this.source.lastIndexOf("\n") + 1)
    return lines.split("\n").some(line => /^(?!#|import\s|from\s|async\s+def\s|def\s|class\s|@)\S/.test(line))
  }

  push(delta: string) {
    if (this.invalid) return
    this.buffer += delta
    if (this.state === "header") {
      const header = /^\s*\{\s*(?:(?:"description"\s*:\s*"(?:[^"\\]|\\.)*"|"timeout_s"\s*:\s*[\d.eE+-]+)\s*,\s*)*"python"\s*:\s*"/.exec(this.buffer)
      if (!header) {
        if (this.buffer.length > 4096) this.state = "invalid"
        return
      }
      this.state = "python"
      this.buffer = this.buffer.slice(header[0].length)
    }
    let fragment = ""
    if (this.state === "python") {
      let i = 0
      let last = 0
      while (i < this.buffer.length) {
        if (this.buffer[i] === '"') { this.state = "closed"; break }
        const length = this.buffer[i] !== "\\" ? 1 : this.buffer[i+1] === "u" ? 6 : 2
        if (i + length > this.buffer.length) break
        last = i
        i += length
      }
      // A split surrogate pair must reach Python in the same transport frame.
      if (this.state === "python" && /^(?:\\u[dD][89aAbB][\da-fA-F]{2}|[\ud800-\udbff])$/.test(this.buffer.slice(last, i))) i = last
      fragment = this.buffer.slice(0, i)
      this.buffer = this.buffer.slice(i + Number(this.state === "closed"))
    }
    try { if (fragment) this.append(JSON.parse('"' + fragment + '"')) }
    catch { this.state = "invalid" }
    // Only a description or timeout_s may follow the source. Other keys change what already ran.
    if (this.state === "closed" && [...this.buffer.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)].some(([, key = ""]) => !late.has(key)))
      this.state = "invalid"
  }

  get closed() { return this.state === "closed" }

  matches(input: Record<string, unknown>) {
    return this.state === "closed" && input.python === this.source && Object.entries(input).every(([key, value]) =>
      key === "python" || key === "description" && typeof value === "string" || key === "timeout_s" && typeof value === "number")
  }
}
