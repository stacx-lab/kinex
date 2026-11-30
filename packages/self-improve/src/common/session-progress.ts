import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { parseLine, sessionFile } from "./layout.ts"

interface Cursor { inode: number; offset: number }
interface Entry { type?: string; message?: { role?: string; content?: unknown[] } }

export function sessionProgress(record: string) {
  const file = sessionFile(record)
  let cursor: Cursor | undefined
  return async (baseline = false) => {
    if (await realpath(file).catch(() => undefined) !== file) return
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
    if (!handle) return
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) return
      let offset = cursor?.inode === stat.ino && cursor.offset <= stat.size ? cursor.offset : 0
      if (baseline) offset = stat.size
      let activity: string | undefined
      if (offset < stat.size) {
        const input = handle.createReadStream({ start: offset, end: stat.size - 1, encoding: "utf8", autoClose: false })
        let partial = ""
        for await (const chunk of input) {
          const lines = (partial + chunk).split("\n")
          partial = lines.pop()!
          for (const line of lines) {
            offset += Buffer.byteLength(line) + 1
            const entry = parseLine(line) as Entry | undefined
            const msg = entry?.type === "message" ? entry.message : undefined
            if (msg?.role === "toolResult") activity = "tool result"
            else if (msg?.role === "assistant" && msg.content?.length) activity = "assistant message"
          }
        }
        input.destroy()
      }
      cursor = { inode: stat.ino, offset }
      if (activity) return `Session recorded a new ${activity}`
    } finally { await handle.close() }
  }
}

export async function followSessionProgress(scan: ReturnType<typeof sessionProgress>, stop: AbortSignal) {
  while (!stop.aborted) {
    await delay(2000, undefined, { signal: stop }).catch(() => {})
    if (stop.aborted) return
    const update = await scan()
    if (update) console.log(update)
  }
}
