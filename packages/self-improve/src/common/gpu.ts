import { execFile } from "node:child_process"
import { hostname } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { alive, type Job } from "./job.ts"
import { machineDir, readJson, resultFile, simulatorFile, writeJson } from "./layout.ts"
import { locked } from "./lock.ts"
import { commandLine } from "./sim.ts"

export interface Gpu { device: string; egl?: string }
interface Candidate extends Gpu { key: string }
interface Claim { directory: string; key: string }

async function candidates(command: string): Promise<Candidate[]> {
  const env = { ...process.env, ...commandLine(command).env }
  const mask = env.CUDA_VISIBLE_DEVICES
  if (mask === "" || mask === "-1") return []
  const { stdout } = await promisify(execFile)("nvidia-smi", ["--query-gpu=index,uuid", "--format=csv,noheader"], { env })
    .catch(() => ({ stdout: "" }))
  const cards = stdout.trim().split("\n").flatMap(line => {
    const [index, uuid] = line.split(",").map(field => field.trim())
    return index && uuid?.startsWith("GPU-") ? [{ index, uuid }] : []
  })
  const devices = mask === undefined ? cards.map(card => card.index) : mask.split(",")
  const pool: Candidate[] = []
  for (const token of devices) {
    const device = token.trim()
    if (!/^(\d+|GPU-[\da-f-]+|MIG-[\w/-]+)$/i.test(device)) break
    const card = cards.find(card => card.index === device || card.uuid.startsWith(device))
    const egl = card?.index ?? (/^\d+$/.test(device) ? device : undefined)
    pool.push({ device, egl, key: card?.uuid ?? device })
  }
  const renderer = env.MUJOCO_EGL_DEVICE_ID
  if (renderer === undefined || !pool.length) return pool
  const pinned = pool.length === 1 ? pool[0] : pool.find(card => card.egl === renderer)
  if (!pinned) throw new Error(`MUJOCO_EGL_DEVICE_ID=${renderer} does not select a GPU in the simulator pool`)
  return [{ ...pinned, egl: renderer }]
}

export async function admitGpu(command: string, open: (gpu?: Gpu) => Promise<Job>): Promise<Job> {
  const pool = await candidates(command)
  if (!pool.length) return open()
  const file = path.join(machineDir(), `gpus-${hostname()}.json`)
  return locked(file + ".lock", async () => {
    const active: Claim[] = []
    const counts = new Map<string, number>()
    for (const claim of await readJson<Claim[]>(file) ?? []) {
      if (!await readJson(simulatorFile(claim.directory)) && (!await alive(claim.directory) || await readJson(resultFile(claim.directory)))) continue
      active.push(claim)
      counts.set(claim.key, (counts.get(claim.key) ?? 0) + 1)
    }
    const load = (card: Candidate) => counts.get(card.key) ?? 0
    const { key, ...gpu } = pool.reduce((best, card) => load(card) < load(best) ? card : best)
    const job = await open(gpu)
    await writeJson(file, [...active, { directory: job.directory, key }])
    return job
  })
}
