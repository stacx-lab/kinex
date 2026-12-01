import { once } from "node:events"
import { rm } from "node:fs/promises"
import { writeJson } from "./layout.ts"
import { kinexSim } from "./sim.ts"

// Pi can kill the whole job process group. This process owns the launch in a separate
// group and stops that exact episode when the trial closes its IPC channel or dies.
const [file, prefix, lease, ...args] = process.argv.slice(2)
const command = { file: file!, first: JSON.parse(prefix!) as string[], env: {} }
if (process.connected) {
  const released = once(process, "disconnect")
  let id: string | undefined
  try {
    await writeJson(lease!, { pid: process.pid })
    const record = await kinexSim(command, args)
    if (typeof record.id !== "string" || !record.id) throw new Error("kinex-sim launch returned no run ID")
    id = record.id
    await writeJson(lease!, { pid: process.pid, id })
    if (process.connected) process.send!(record, () => {})
    await released
  } finally {
    if (process.connected) process.disconnect()
    if (id) await kinexSim(command, ["stop", id])
    await rm(lease!, { force: true })
  }
}
