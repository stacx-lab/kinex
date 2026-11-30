import { constants } from "node:fs"
import { glob, open, realpath } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parseLine, sessionFile } from "./layout.ts"

interface Cursor { inode: number; offset: number }
interface Entry { type?: string; message?: { role?: string; content?: unknown[] } }

export function sessionProgress(record: string, helpers: boolean) {
  const cursors = new Map<string, Cursor>()
  return async (baseline = false) => {
    const updates: string[] = []
    const files = [sessionFile(record)]
    if (helpers) for await (const file of glob("session/*/run-*/session.jsonl", { cwd: record })) files.push(path.join(record, file))
    for (const file of files) {
      if (await realpath(file).catch(() => undefined) !== file) continue
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
      if (!handle) continue
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) continue
        const previous = cursors.get(file)
        let offset = previous?.inode === stat.ino && previous.offset <= stat.size ? previous.offset : 0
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
        cursors.set(file, { inode: stat.ino, offset })
        if (activity) updates.push(`${file === files[0] ? "Session" : "Helper"} recorded a new ${activity}`)
      } finally { await handle.close() }
    }
    return updates
  }
}

export async function followSessionProgress(scan: ReturnType<typeof sessionProgress>, stop: AbortSignal) {
  while (!stop.aborted) {
    await delay(2000, undefined, { signal: stop }).catch(() => {})
    if (stop.aborted) return
    for (const update of await scan()) console.log(update)
  }
}
