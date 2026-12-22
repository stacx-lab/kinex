import { overlayCommand } from "../python/ros-environment.ts"
import path from "node:path"
import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { z } from "zod"
import { scoped } from "../scope.ts"
import { abortable } from "../util/abort.ts"
import { serialize } from "../util/serialize.ts"
import { spawnProcess } from "../util/process.ts"
import { shortID } from "../util/id.ts"
import { NamedError } from "../util/error.ts"
import { readLine } from "../util/lines.ts"
import { pythonLaunch } from "../python/launch.ts"
import { ProfileStore } from "./profile/store.ts"
import { serveProcess, terminate, type ServeProcess } from "./serve-process.ts"
import type { Device } from "./profile/schema.ts"
import { urdfSpec } from "./profile/urdf.ts"
import type { DeviceReading } from "./reading.ts"

type Pending = ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
type Message = Record<string, unknown>
interface Host extends ServeProcess {
  pending: Map<string, Pending>
  definition: string
  ready: boolean
}
/** What serves a running program: the calls it makes of the host, and the text it prints. */
export interface Program {
  call(request: Message): Promise<Message>
  output?: (text: string) => void
}
// A ROS domain's Python runtime: the devices loaded into it, each by its definition, the
// program it runs and its interpreter.
interface Runtime extends Host {
  devices: Map<string, string>
  program?: Program
  executable: string
}
interface DeviceHost extends Host { device: Device }
const hosts = scoped(() => new Map<string, DeviceHost>())
const runtimes = scoped(() => new Map<string, Runtime>())
const transitions = scoped(() => new Map<string, Promise<void>>())

function resolvedOperations(device: Device) {
  const endpoint = (value: string) => value.startsWith("/") ? value : path.posix.join("/", device.runtime?.namespace ?? "", value)
  return Object.fromEntries(Object.entries(device.operations).map(([name, operation]) => [name, { ...operation, endpoint: endpoint(operation.endpoint) }]))
}

export async function rosLaunch(cwd: string, device: Device, signal?: AbortSignal) {
  if (!device.runtime) throw new NamedError("RosRuntimeError", "missing ROS runtime")
  const directory = await ProfileStore.deviceDir(cwd, device.name)
  const runtime = await pythonLaunch(cwd, "node", device.runtime.interpreter ? path.resolve(directory, device.runtime.interpreter) : undefined, signal)
  const overlays = [...runtime.overlays, ...device.runtime.overlays.map(file => path.resolve(directory, file))]
  return {
    ...runtime,
    command: overlayCommand(runtime.executable, overlays),
    env: { ...runtime.env, ROS_DOMAIN_ID: String(device.runtime.domain_id) },
    directory,
  }
}

async function definition(directory: string, device: Device) {
  const { meta, loaded, ...facts } = device
  const hash = createHash("sha256").update(JSON.stringify(facts))
  for (const node of device.runtime?.nodes ?? []) hash.update(await readFile(path.resolve(directory, node.entry)))
  const spec = urdfSpec(device)
  if (spec) hash.update(await readFile(path.resolve(directory, spec.path)))
  return hash.digest("hex")
}

async function receive(host: Host & { program?: Program }) {
  try {
    for (;;) {
      const line = await readLine(host.source, Date.now() + 2_147_483_647)
      if (line === undefined) throw new Error(`ROS host exited: ${host.stderr.tail}`)
      const result = z.record(z.string(), z.unknown()).parse(JSON.parse(line))
      if ("output" in result) { host.program?.output?.(String(result.output)); continue }
      if ("call" in result) {
        // Answered when it settles, so a slow call, such as a subagent, holds back no other.
        const answer = host.program?.call(result) ?? Promise.resolve({ ok: false, error: "no program is running" })
        void answer.catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
          .then(response => host.proc.stdin.write(JSON.stringify({ ...response, id: result.id }) + "\n"))
        continue
      }
      const id = z.string().parse(result.id)
      const pending = host.pending.get(id)
      if (!pending) continue // Cancelled requests may complete after their caller.
      host.pending.delete(id)
      if (result.ok === false) pending.reject(new NamedError("RosOperationError", String(result.error)))
      else pending.resolve(z.record(z.string(), z.unknown()).parse(result.data ?? {}))
    }
  } catch (error) {
    host.ready = false
    for (const pending of host.pending.values()) pending.reject(error)
    host.pending.clear()
  }
}

async function request(host: Host, action: string, args: Record<string, unknown>, signal?: AbortSignal, timeout = 30_000) {
  signal?.throwIfAborted()
  const id = shortID()
  const pending = Promise.withResolvers<Record<string, unknown>>()
  host.pending.set(id, pending)
  const cancel = () => {
    host.proc.stdin.write(JSON.stringify({ id: shortID(), cancel: id }) + "\n")
    pending.reject(signal?.reason ?? new NamedError("RosTimeout", `ROS ${action} timed out`))
  }
  const timer = setTimeout(cancel, timeout)
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    host.proc.stdin.write(JSON.stringify({ id, action, args }) + "\n")
    await host.proc.stdin.flush()
    return await pending.promise
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", cancel)
    host.pending.delete(id)
  }
}

// A world keeps its domain's time on the ROS clock topic, which is not one of its operations.
const CLOCK = { description: "", transport: "topic", direction: "output", endpoint: "/clock", type: "rosgraph_msgs/msg/Clock",
  qos: { depth: 1, reliability: "reliable", durability: "transient_local" } }

/** The domain's clock, if one of the devices is a world there. */
function worldClock(devices: Device[], domain: number) {
  const worlds = devices.filter(value => value.type === "world" && (value.runtime?.domain_id ?? 0) === domain)
  if (worlds.length > 1) throw new NamedError("RosClockError", "one world is required per ROS domain")
  return worlds.length ? CLOCK : undefined
}

/** The devices this runtime has started, as they were loaded: no profile is read. */
export function hostedDevices() {
  return [...hosts().values()].map(host => host.device)
}

/** Those of the devices whose nodes are up, by their definitions. */
async function readyDevices(cwd: string, devices: Device[]) {
  const ready: Array<{ device: Device; definition: string }> = []
  for (const device of devices) {
    if (!device.loaded || !device.runtime) continue
    const host = await readyHost(cwd, device)
    if (host) ready.push({ device, definition: host.definition })
  }
  return ready
}

/** The ROS domain the ready devices share, the default without any. */
function sharedDomain(ready: Array<{ device: Device }>) {
  const domains = new Set(ready.map(({ device }) => device.runtime?.domain_id ?? 0))
  if (domains.size > 1) throw new NamedError("RosDomainError", "one invocation requires a shared ROS domain")
  return [...domains][0] ?? 0
}

// The lane in which a workspace's runtimes, kept by domain, start and change.
async function runtimeLane(cwd: string) {
  return `${await ProfileStore.workspaceDir(cwd)}:runtime`
}

/**
 * A domain's runtime, by default the ready devices' shared one, holding exactly the domain's ready
 * devices. It starts on first use and stays up between programs; one that has died, or whose world
 * clock changed, is replaced.
 */
async function runtime(cwd: string, signal?: AbortSignal, only?: number, start = true) {
  const lane = await runtimeLane(cwd)
  return serialize(transitions(), lane, async () => {
    const devices = await ProfileStore.listDevices(cwd, "describe")
    const up = await readyDevices(cwd, devices)
    const domain = only ?? sharedDomain(up)
    const key = `${lane}:${domain}`
    const clock = worldClock(devices, domain)
    const fingerprint = JSON.stringify(clock ?? null)
    let host = runtimes().get(key)
    if (host && (!host.ready || host.proc.exitCode !== null || host.definition !== fingerprint)) {
      await terminate(host)
      runtimes().delete(key)
      host = undefined
    }
    if (!host) {
      if (!start) return undefined
      const launch = await pythonLaunch(cwd, "exec", undefined, signal)
      signal?.throwIfAborted()
      const proc = spawnProcess([...launch.command, "-u", "-m", "kinex.host.runtime"], { cwd, env: launch.env, group: true })
      const created: Runtime = { ...serveProcess(proc, text => created.program?.output?.(text)), definition: fingerprint, ready: true,
        pending: new Map(), devices: new Map(), executable: launch.executable }
      host = created
      // A program may leave children holding output pipes open after its runtime exits.
      void proc.exit.then(() => proc.kill("SIGKILL")).catch(() => {})
      proc.stdin.write(JSON.stringify({ ros: { domain_id: domain, clock } }) + "\n")
      runtimes().set(key, host)
      void receive(host)
    }
    const ready = up.filter(({ device }) => (device.runtime?.domain_id ?? 0) === domain)
    for (const name of [...host.devices.keys()].filter(name => !ready.some(({ device }) => device.name === name))) {
      await request(host, "unload", { device: name }, signal)
      host.devices.delete(name)
    }
    for (const { device, definition } of ready.filter(({ device, definition }) => host.devices.get(device.name) !== definition)) {
      await request(host, "load", { profile: { ...device, operations: resolvedOperations(device) } }, signal)
      host.devices.set(device.name, definition)
    }
    return host
  })
}

/**
 * The device has no live host: its domain's runtime, if one is up, drops the device and forgets the
 * frames its last host published. TF reaches the runtime apart from these announcements, so the
 * runtime keeps whatever arrives and learns a host's life here, before one starts and after one ends,
 * whether or not the device ever became ready.
 */
async function forget(cwd: string, device: Device, signal?: AbortSignal) {
  const lane = await runtimeLane(cwd)
  await serialize(transitions(), lane, async () => {
    const host = runtimes().get(`${lane}:${device.runtime?.domain_id ?? 0}`)
    if (!host?.ready || host.proc.exitCode !== null) return
    host.devices.delete(device.name)
    // A runtime that ends before it answers has nothing left to forget.
    await request(host, "unload", { device: device.name }, signal).catch((error: unknown) => { if (host.ready) throw error })
  })
}

/**
 * Run a program in the runtime of the ready devices' domain, which runs one at a time: what its
 * finish returned or the error that ended it, with the interpreter that ran it. Aborting cancels
 * the program, which stops what it commanded; one that does not end in a second ends with its runtime.
 */
export async function rosExec(cwd: string, program: Message, serve: Program, signal: AbortSignal) {
  const started = Promise.withResolvers<void>()
  const run = serialize(transitions(), `${await ProfileStore.workspaceDir(cwd)}:program`, async () => {
    signal.throwIfAborted()
    // Taken in the lane: the program ahead may have ended the runtime it ran in.
    const host = await runtime(cwd, signal)
    signal.throwIfAborted()
    if (!host?.ready) throw new NamedError("RosRuntimeError", "the Python runtime did not start")
    started.resolve()
    const id = shortID()
    const pending = Promise.withResolvers<Message>()
    const cancel = () => {
      host.proc.stdin.write(JSON.stringify({ cancel: id }) + "\n")
      const timer = setTimeout(() => void terminate(host), 1000)
      void pending.promise.catch(() => {}).finally(() => clearTimeout(timer))
    }
    host.pending.set(id, pending)
    host.program = serve
    signal.addEventListener("abort", cancel, { once: true })
    try {
      host.proc.stdin.write(JSON.stringify({ id, action: "exec", args: program }) + "\n")
      const reply = await pending.promise.catch(async (error: unknown) => {
        // The runtime is gone. A program may end it itself, as os._exit does: its exit code is then its outcome.
        const code = await Promise.race([host.proc.exit, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 1000))])
        if (signal.aborted || code === undefined) throw error
        return code === 0 ? { return: null, files: [] } : { error: `script exited with code ${code}` }
      })
      return { reply, executable: host.executable }
    } finally {
      signal.removeEventListener("abort", cancel)
      host.pending.delete(id)
      host.program = undefined
    }
  })
  // Aborting releases a program that has not started; one that has is waited for until it ends.
  await abortable(Promise.race([started.promise, run]), signal)
  return run
}

async function readyHost(cwd: string, device: Device) {
  const directory = await ProfileStore.deviceDir(cwd, device.name)
  const host = hosts().get(directory)
  if (host?.ready && host.proc.exitCode === null && host.definition === await definition(directory, device)) return host
}

export async function rosReady(cwd: string, device: Device) {
  return !!await readyHost(cwd, device)
}

export async function rosDispatch(cwd: string, device: Device, action: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DeviceReading> {
  const directory = await ProfileStore.deviceDir(cwd, device.name)
  const run = () => dispatch(cwd, device, action, args, signal)
  // Lifecycle actions hold the device's lane; other actions only wait for it.
  return action === "load" || action === "unload" ? serialize(transitions(), directory, run)
    : (transitions().get(directory) ?? Promise.resolve()).then(run)
}

async function dispatch(cwd: string, device: Device, action: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DeviceReading> {
  if (action === "load") await ProfileStore.validateFrames(cwd, device.name)
  const directory = await ProfileStore.deviceDir(cwd, device.name)
  let host = hosts().get(directory)
  const domain = device.runtime?.domain_id ?? 0
  if (action === "unload") {
    if (host) {
      try { if (host.proc.exitCode === null) await request(host, "unload", {}) }
      finally { await terminate(host, true); hosts().delete(directory) }
    }
    await forget(cwd, device)
    return { deviceID: device.name, data: { unloaded: true } }
  }
  if (action === "status" && (!host || host.proc.exitCode !== null))
    return { deviceID: device.name, data: { ready: false } }
  if (action === "load") {
    const fingerprint = await definition(directory, device)
    if (host && host.definition !== fingerprint)
      throw new NamedError("RosDefinitionChanged", "unload before changing node definitions")
    if (!host || host.proc.exitCode !== null) {
      if (host) await terminate(host)
      const launch = await rosLaunch(cwd, device, signal)
      signal?.throwIfAborted()
      await forget(cwd, device, signal)
      host = { ...serveProcess(spawnProcess([...launch.command, "-u", "-m", "kinex.host.device"], {
        cwd: directory, env: launch.env, group: true,
      })), device, definition: fingerprint, ready: false, pending: new Map() }
      hosts().set(directory, host)
      void receive(host)
    }
    const clock = worldClock(await ProfileStore.listDevices(cwd, "describe"), domain)
    try {
      if (host.proc.pid === undefined) await host.proc.exited // Rejects with why it did not start.
      await request(host, "load", { profile: { ...device, operations: resolvedOperations(device) }, clock }, signal, (device.runtime?.ready_timeout_s ?? 30) * 1000)
      host.ready = true
    } catch (error) {
      await terminate(host)
      hosts().delete(directory)
      await forget(cwd, device)
      throw error
    }
    // The device joins its domain's runtime, which programs attach to. A domain with a world clock
    // starts it now, so the first program finds it up; without one Kinex Python stays untouched until a program runs.
    await runtime(cwd, signal, domain, clock !== undefined)
    return { deviceID: device.name, data: { ready: true } }
  }
  if (!host?.ready || (action !== "stop" && host.definition !== await definition(directory, device)))
    throw new NamedError("DeviceInactiveError", `${device.name} requires explicit load or unload/validate/reload`)
  const data = await request(host, action, args, signal,
    (device.operations[action]?.timeout_s ?? 30) * 1000)
  const { file, ...fields } = data
  return { deviceID: device.name, data: fields,
    ...(typeof file === "string" ? { filePath: file } : {}) }
}

export async function rosCatalog(cwd: string) {
  const devices = await ProfileStore.listDevices(cwd, "describe")
  const ready = await readyDevices(cwd, devices)
  const domain_id = sharedDomain(ready)
  return { domain_id, clock: worldClock(devices, domain_id),
    catalog: Object.fromEntries(ready.flatMap(({ device }) => Object.entries(resolvedOperations(device)).map(([name, op]) => [`${device.name}.${name}`, op]))) }
}

// One process at a time, the program runtimes last. Deleting a participant while a discovery callback runs in it
// never returns in the Python environment Kinex prepares, and a process leaving together with others hears of their
// departures then. A ready device host has deleted its participant when it answers its unload, so the next goes
// while it exits; any other process has left once it has exited.
export async function closeRos() {
  const errors: unknown[] = []
  const exits: Array<Promise<void>> = []
  for (const host of hosts().values()) {
    if (!host.ready) { await terminate(host, true); continue }
    await request(host, "unload", {}).catch((error: unknown) => { errors.push(error) })
    exits.push(terminate(host, true))
  }
  for (const host of runtimes().values()) await terminate(host, true)
  await Promise.all(exits)
  hosts().clear()
  runtimes().clear()
  if (errors.length) throw new AggregateError(errors, "ROS disposal failed")
}
