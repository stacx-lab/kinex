import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { readFile } from "node:fs/promises"

export async function images(files, signal) {
  return Promise.all(
    files.map(async ({ path, mimeType }) => ({
      type: "image",
      mimeType,
      data: await readFile(path, { encoding: "base64", signal }),
    })),
  )
}

// Keep tool traffic on child pipes. Pi owns stdin, stdout and the session.
export function connect(cwd, config) {
  const child = spawn(config.python, ["-I", "-m", "kinex_cli.hosts.standalone.bridge"], {
    cwd,
    env: { ...process.env, KINEX_STANDALONE: JSON.stringify(config) },
    stdio: ["pipe", "pipe", "inherit"],
  })
  const pending = new Map()
  let serial = 0
  let failure
  const end = (error) => {
    failure = error
    for (const item of pending.values()) item.reject(error)
    pending.clear()
  }
  child.stdin.on("error", end)
  child.on("error", end)
  const closed = new Promise((resolve) =>
    child.once("close", (code) => {
      end(new Error("Kinex Python session closed (" + code + ")"))
      resolve()
    }),
  )
  function send(message) {
    if (!failure && !child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + "\n")
  }
  createInterface({ input: child.stdout }).on("line", async (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch (e) {
      end(e)
      child.stdin.end()
      return
    }
    if (message.recording) {
      client.onRecording?.(message.recording)
      return
    }
    const { id, ask, subject, error, value } = message
    const item = pending.get(id)
    if (!item) return
    if (ask) {
      let reply = false
      try {
        reply = (await item.confirm?.(ask, subject)) ?? false
      } catch {
        reply = false
      } finally {
        send({ id, reply })
      }
      return
    }
    if (error)
      item.reject(Object.assign(new Error(error), { denied: message.denied, cancelled: message.cancelled }))
    else item.resolve(value)
    pending.delete(id)
  })
  const client = {
    cwd,
    async request(op, fields = {}, signal, confirm) {
      if (failure) throw failure
      signal?.throwIfAborted()
      const id = ++serial
      const cancel = () => send({ id, op: "cancel" })
      signal?.addEventListener("abort", cancel, { once: true })
      try {
        return await new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject, confirm })
          send({ id, op, ...fields })
        })
      } finally {
        signal?.removeEventListener("abort", cancel)
        pending.delete(id)
      }
    },
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill("SIGTERM"), 15000)
      try {
        await closed
      } finally {
        clearTimeout(timer)
      }
    },
  }
  return client
}
