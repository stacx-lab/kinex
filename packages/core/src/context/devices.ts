import { ProfileStore } from "../device/profile/store.ts"
import { pythonEnvironment } from "../python/environment.ts"
import { pythonLaunch } from "../python/launch.ts"
import { spawnProcess } from "../util/process.ts"

type Fields = Record<string, string>
interface Interface { interface: Record<string, Fields>; types: Record<string, Fields> }

// Free-form operations carry JSON objects their descriptions define; their ROS envelope says nothing.
const FREE = new Set(["custom_interfaces/srv/Json", "custom_interfaces/action/Json"])
// The exec tool describes kinex.world. Its backing services stay in the profile for introspection.
const WORLD_SERVICES = new Map([
  ["now", "custom_interfaces/srv/Now"],
  ["wait", "custom_interfaces/srv/Wait"],
  ["stop", "std_srvs/srv/Trigger"],
])
// Each type's interface, or why it has none, for as long as Kinex Python stays as it was prepared.
const resolved = new Map<string, Interface | { error: string }>()

/** The interfaces of types that Kinex Python resolves (kinex.common.interfaces), and why others are missing.
 * Kinex Python is never prepared for them. */
async function interfaces(cwd: string, types: string[]) {
  const environment = await pythonEnvironment(cwd)
  if (!environment.present) return { found: new Map<string, Interface>(), problems: ["Kinex Python is not prepared"] }
  const key = (type: string) => `${environment.executable}\n${environment.receipt}\n${type}`
  const missing = types.filter(type => !resolved.has(key(type)))
  const problems: string[] = []
  if (missing.length) try {
    const launch = await pythonLaunch(cwd, "node")
    const proc = spawnProcess([...launch.command, "-m", "kinex.common.interfaces"], { cwd, env: launch.env, signal: AbortSignal.timeout(60_000) })
    proc.stdin.write(JSON.stringify(missing))
    proc.stdin.end()
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    if (code !== 0) throw new Error(stderr.trim().split("\n").at(-1) || `exit code ${code}`)
    for (const [type, value] of Object.entries(JSON.parse(stdout) as Record<string, Interface | { error: string }>))
      resolved.set(key(type), value)
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error))
  }
  const found = new Map<string, Interface>()
  const failed = new Map<string, string[]>()  // the types each reason leaves without an interface
  for (const type of types) {
    const value = resolved.get(key(type))
    if (value && "error" in value) failed.set(value.error, [...failed.get(value.error) ?? [], type])
    else if (value) found.set(type, value)
  }
  problems.push(...[...failed].map(([reason, names]) => `${reason} (${names.join(", ")})`))
  return { found, problems }
}

const fields = (value: Fields) => `{${Object.entries(value).map(([name, type]) => `${name}: ${type}`).join(", ")}}`

/** Every device with its model-facing operations and their typed interfaces. */
export async function devicesContext(cwd: string) {
  // An invalid profile is the devices' problem to state, not the context's to fail on.
  const listed = await ProfileStore.listDevices(cwd, "describe").then(devices => ({ devices }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
  if ("error" in listed) return `devices unavailable: ${listed.error}`
  const devices = listed.devices.map(({ name, description, type, operations }) => ({
    name, description,
    operations: Object.entries(operations).filter(([key, op]) => type !== "world" || WORLD_SERVICES.get(key) !== op.type),
  }))
  if (!devices.length) return ""
  const types = [...new Set(devices.flatMap(device => device.operations.map(([, op]) => op.type)))].filter(type => !FREE.has(type))
  const { found, problems } = types.length ? await interfaces(cwd, types) : { found: new Map<string, Interface>(), problems: [] }
  const nested = new Map<string, Fields>()
  const lines = devices.flatMap(device => [`${device.name}: ${device.description}`, ...device.operations.flatMap(([name, op]) => {
    const parts = found.get(op.type)
    for (const [type, value] of Object.entries(parts?.types ?? {})) nested.set(type, value)
    return [`  ${name} (${op.transport} ${op.direction}, ${op.type}): ${op.description}`,
      ...parts ? [`    ${Object.entries(parts.interface).map(([part, value]) => `${part} ${fields(value)}`).join("; ")}`] : []]
  })])
  return ["<devices>", ...lines, ...nested.size ? ["types:", ...[...nested].map(([type, value]) => `  ${type} ${fields(value)}`)] : [],
    ...problems.length ? [`interfaces unavailable: ${problems.join("; ")}`] : [], "</devices>"].join("\n")
}
