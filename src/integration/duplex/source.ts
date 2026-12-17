/** Only an inline python string with fixed invocation defaults may stream.
 * Consume actual argument deltas, never a provider's repaired partial object. */
export class PythonSource {
  private buffer = ""
  private started = false
  private closed = false
  source = ""
  invalid = false

  get ready() {
    if (this.closed || this.invalid || script(this.source)) return false
    // Keep a legacy script's import preamble buffered until we see how it runs.
    const lines = this.source.slice(0, this.source.lastIndexOf("\n") + 1)
    return lines.split("\n").some(line => /^(?!#|import\s|from\s|async\s+def\s|def\s|class\s|@)\S/.test(line))
  }

  push(delta: string) {
    if (this.invalid) return
    this.buffer += delta
    if (!this.started) {
      const header = /^\s*\{\s*(?:"description"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"python"\s*:\s*"/.exec(this.buffer)
      if (!header) {
        if (this.buffer.length > 4096) this.invalid = true
        return
      }
      this.started = true
      this.buffer = this.buffer.slice(header[0].length)
    }
    if (!this.closed) {
      let i = 0
      let last = 0
      while (i < this.buffer.length) {
        if (this.buffer[i] === '"') { this.closed = true; break }
        const length = this.buffer[i] !== "\\" ? 1 : this.buffer[i+1] === "u" ? 6 : 2
        if (i + length > this.buffer.length) break
        last = i
        i += length
      }
      // A split surrogate pair must reach Python in the same transport frame.
      if (!this.closed && /^(?:\\u[dD][89aAbB][\da-fA-F]{2}|[\ud800-\udbff])$/.test(this.buffer.slice(last, i))) i = last
      try { this.source += JSON.parse('"' + this.buffer.slice(0, i) + '"') }
      catch { this.invalid = true; return }
      this.buffer = this.buffer.slice(i + Number(this.closed))
    }
    if (this.closed && !/^\s*\}?\s*$/.test(this.buffer)) this.invalid = true
    if (this.source.length > 1_048_576) this.invalid = true
  }

  matches(input: Record<string, unknown>) {
    return !this.invalid && this.closed && this.buffer.trim() === "}" && input.python === this.source &&
      Object.keys(input).every(key => key === "python" || key === "description" && typeof input.description === "string")
  }
}

export function script(source: string) {
  return /^\s*(?:async\s+def\s+main\s*\(|asyncio\.run\s*\()/m.test(source)
}
