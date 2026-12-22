import { scoped, currentScope, currentSignal } from "../scope.ts"
import { abortable } from "../util/abort.ts"
import { pythonEnvironment, pythonRuntime } from "../python/environment.ts"
import { spawnProcess } from "../util/process.ts"
import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { Assets } from "../installation/assets.ts"
import { NamedError } from "../util/error.ts"
import type { Device } from "./profile/schema.ts"
import { jointErrors } from "./profile/joint.ts"
import { gripErrors } from "./profile/gripper.ts"
import { frameErrors } from "./profile/frames.ts"
import { UrdfTree, modelErrors, resolvedTrees, urdfSpec } from "./profile/urdf.ts"

const trees = scoped(() => new Map<string, Promise<UrdfTree>>())

// Resolve the tree below base in Kinex Python (kinex.host.urdf).
async function urdf(directory: string, base: string, xml: string, signal?: AbortSignal): Promise<unknown> {
  const runtime = await pythonRuntime(directory, undefined, signal)
  const env = { ...runtime.env, PYTHONPATH: [Assets.python(), runtime.env.PYTHONPATH].filter(Boolean).join(path.delimiter) }
  const proc = spawnProcess([runtime.executable, "-m", "kinex.host.urdf", base], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, signal })
  proc.stdin.write(xml)
  proc.stdin.end()
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new NamedError("DeviceModelError", err.trim())
  return JSON.parse(out)
}

// The URDF tree below base, parsed once per runtime for each file content.
export async function urdfTree(directory: string, file: string, base: string, prepare = true): Promise<UrdfTree> {
  const signal = currentSignal()
  signal?.throwIfAborted()
  const xml = await readFile(file, "utf8")
  signal?.throwIfAborted()
  const key = JSON.stringify([directory, file, base, createHash("sha256").update(xml).digest("hex")])
  if (!prepare && !trees().has(key) && !(await pythonEnvironment(directory)).present)
    throw new NamedError("DeviceModelError", "Kinex Python is not prepared")
  const cached = trees().get(key)
  if (cached) return abortable(cached, signal)
  // Parsing is shared by callers in this runtime. Only disposal cancels the
  // shared work; an invocation's cancellation releases its own waiter.
  const ownerSignal = currentScope().signal ?? new AbortController().signal
  const pending = urdf(directory, base, xml, ownerSignal).then(tree => UrdfTree.parse(tree))
  trees().set(key, pending)
  void pending.catch(() => {
    if (trees().get(key) === pending) trees().delete(key)
  })
  if (trees().size > 64) {
    const oldest = trees().keys().next().value
    if (oldest !== undefined) trees().delete(oldest)
  }
  return abortable(pending, signal)
}

// A resolved tree also completes frame validation: parents may name URDF links.
async function resolve(device: Device, directory: string, prepare: boolean): Promise<Device> {
  const spec = urdfSpec(device)
  if (!spec || (device.type !== "joint" && device.type !== "gripper")) return device
  const tree = await urdfTree(directory, path.resolve(directory, spec.path), spec.base_link, prepare)
  resolvedTrees.set(spec, tree)
  const errors = [...frameErrors([device], false), ...device.type === "joint" ? jointErrors(device, tree) : gripErrors(device, tree)]
  if (!errors.length) return device
  resolvedTrees.delete(spec)
  throw new NamedError("DeviceModelError", `${device.name}: ${errors.join("; ")}`)
}

// Invalid model resources block calibration/motion, but never hide a stop path.
// Writes validate strictly before saving; reads and loads retain the device and its error.
// A read never prepares Kinex Python.
export type ModelUse = "read" | "load" | "write"
export function resolveDeviceModel(device: Device, directory: string, use: ModelUse): Promise<Device> {
  return resolve(device, directory, use !== "read").catch((error: unknown) => {
    if (use === "write") throw error
    modelErrors.set(device, error instanceof Error ? error.message : String(error))
    return device
  })
}
