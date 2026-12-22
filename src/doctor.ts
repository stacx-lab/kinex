import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs, promisify } from "node:util"
import { ModelRuntime, resolveCliModel } from "@earendil-works/pi-coding-agent"
import { createKinexRuntime, type KinexRuntime } from "@kinex/core"
import { ProfileStore } from "@kinex/core/device/profile/store"
import { ConfigPaths } from "@kinex/core/config/paths"
import { exists } from "@kinex/core/util/filesystem"
import { which } from "@kinex/core/util/process"
import { paths, settings } from "./settings.ts"
import { subagentSettings } from "./integration/subagent.ts"

export interface Check { name: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string }

const run = promisify(execFile)
const ok = (name: string, detail: string): Check => ({ name, status: "ok", detail })
const warn = (name: string, detail: string, fix?: string): Check => ({ name, status: "warn", detail, fix })
const fail = (name: string, detail: string, fix?: string): Check => ({ name, status: "fail", detail, fix })
const manifest = async (url: string | URL): Promise<{ version: string; engines?: { node?: string } }> =>
  JSON.parse(await readFile(new URL("../package.json", url), "utf8"))
const older = (version: string, minimum: string) => version.localeCompare(minimum, undefined, { numeric: true }) < 0

async function kinex(): Promise<Check> {
  const [own, core, setup] = await Promise.all([manifest(import.meta.url), manifest(import.meta.resolve("@kinex/core")), manifest(import.meta.resolve("@kinex/setup"))])
  const detail = `${own.version} (core ${core.version}, setup ${setup.version}), Node ${process.versions.node}`
  const engine = own.engines?.node ?? ""
  if (older(process.versions.node, engine.replace(/^>=/, ""))) return fail("kinex", detail, `Install Node ${engine}.`)
  if (core.version !== own.version || setup.version !== own.version) return warn("kinex", detail, "Reinstall Kinex with kinex update so its packages match.")
  return ok("kinex", detail)
}

async function workspace(cwd: string): Promise<Check> {
  const dir = await ConfigPaths.projectDir(cwd)
  const files = await ConfigPaths.files(cwd)
  const config = files.length ? `; config ${files.join(", ")}` : ""
  if (!(await exists(dir))) return warn("workspace", `no .kinex in ${cwd} or above${config}`, `Start Kinex in your robot workspace; it creates ${dir} on first use.`)
  return ok("workspace", `${dir}${path.dirname(dir) === cwd ? "" : `, found above ${cwd}`}${config}`)
}

async function python(runtime: KinexRuntime): Promise<Check[]> {
  const env = await runtime.python.status()
  const label = `${env.provider}, ${env.project}`
  const tool = env.distro ? "pixi" : "uv"
  const checks: Check[] = []
  const shell = process.env.ROS_DISTRO
  if (env.distro && shell && shell !== env.distro) checks.push(warn("ros", `this shell sources ROS ${shell}; Kinex Python uses ${env.distro}`,
    `If your robot or simulator runs ${shell}, set {"python": {"provider": "ros-${shell}"}} in .kinex/kinex.json.`))
  if (!(await which(tool))) return [fail("python", `${label}: ${tool} is not on PATH`, env.distro
    ? `Install Pixi (https://pixi.sh), or set {"python": {"provider": "uv"}} in .kinex/kinex.json for Python without ROS.`
    : "Install uv (https://docs.astral.sh/uv/)."), ...checks]
  if (!(await exists(env.executable))) return [warn("python", `${label}: not built`, "The first program builds it, which takes minutes."), ...checks]
  if (env.distro && !env.present) {
    const receipt: { distro?: string } | undefined = await readFile(path.join(env.project, "ros-ready.json"), "utf8").then(JSON.parse, () => undefined)
    const reason = !receipt ? "its last build did not finish" : receipt.distro !== env.distro ? `built for ROS ${receipt.distro}`
      : "custom_interfaces or the configured interfaces changed since it was built"
    return [warn("python", `${label}: ${reason}`, "The next program rebuilds it, which takes minutes."), ...checks]
  }
  if (!env.distro && await run(tool, ["sync", "--project", env.project, "--check", "--offline"], { env: env.env }).then(() => false, () => true))
    return [warn("python", `${label}: out of sync with its dependencies`, `Run uv sync --project ${env.project}.`), ...checks]
  return [ok("python", `${label}: ready${env.distro ? ", custom_interfaces current" : ""}`), ...checks]
}

async function devices(runtime: KinexRuntime): Promise<Check> {
  const profiles = await runtime.operation(() => ProfileStore.listDevices(runtime.directory, "describe"))
  return ok("devices", profiles.map(device => `${device.name} (${device.type}${device.loaded ? ", loaded" : ""})`).join(", ") || "none registered")
}

async function models(cwd: string): Promise<Check[]> {
  const storage = paths()
  const models = await ModelRuntime.create({
    authPath: path.join(storage.state, "auth.json"), modelsPath: path.join(storage.agent, "models.json"),
    modelsStorePath: path.join(storage.state, "models-cache.json"), allowModelNetwork: false,
  })
  const error = models.getError()
  if (error) return [fail("model", error, `Correct ${path.join(storage.agent, "models.json")}.`)]
  const login = "Start kinex and sign in with /login, or set the provider's API key."
  const choose = "Choose one with /subagent <provider/model>."
  const manager = settings(cwd)
  const [provider, id] = [manager.getDefaultProvider(), manager.getDefaultModel()]
  const known = provider && id ? models.getModel(provider, id) : undefined
  const available = models.getAvailableSnapshot().length
  const fallback = `Kinex picks one of the ${available} models with credentials`
  const model = known && models.hasConfiguredAuth(known.provider) ? ok("model", `${provider}/${id}`)
    : !available ? fail("model", "no model has credentials", login)
    : !provider || !id ? ok("model", `no default; ${fallback}`)
    : warn("model", `${provider}/${id} ${known ? "has no credentials" : "is not a known model"}; ${fallback}`, known ? login : "Choose one with /model.")
  const chosen = (await subagentSettings(path.join(storage.config, "subagent.json"))).model
  if (!chosen) return [model, ok("subagent", "the session's model")]
  const resolved = resolveCliModel({ cliModel: chosen, modelRuntime: models }).model
  return [model, !resolved ? fail("subagent", `${chosen} is not a known model`, choose)
    : models.hasConfiguredAuth(resolved.provider) ? ok("subagent", `${resolved.provider}/${resolved.id}`)
    : fail("subagent", `${resolved.provider}/${resolved.id} has no credentials`, login)]
}

async function simulation(): Promise<Check[]> {
  const sim = await which("kinex-sim")
  if (!sim) return [warn("kinex-sim", "not on PATH; needed only for simulators and campaigns", "Install it from https://github.com/stacx-lab/kinex-sim.")]
  const gpus = await run("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"]).then(({ stdout }) => stdout.trim().split("\n").filter(Boolean), () => [])
  const probe = fileURLToPath(new URL("../src/campaign/sandbox.py", import.meta.url))
  const sandbox = await run("python3", [probe], { timeout: 15000, env: { ...process.env, KINEX_NODE: process.execPath } })
    .then(({ stdout }) => ok("sandbox", stdout.trim()), error => warn("sandbox", error.stderr?.trim() || error.message))
  return [ok("kinex-sim", sim),
    gpus.length ? ok("gpu", Object.entries(Object.groupBy(gpus, name => name)).map(([name, all]) => `${all!.length} × ${name}`).join(", ")) : warn("gpu", "nvidia-smi lists no GPU", "Simulators that render need an NVIDIA GPU and its driver."),
    sandbox]
}

/** Why Kinex would not run in `cwd`, without changing the workspace: it never builds Python, starts devices or calls a model. */
export async function doctor(cwd: string): Promise<Check[]> {
  const runtime = createKinexRuntime({ directory: cwd })
  const guard = (name: string, check: () => Promise<Check | Check[]>, fix?: string) =>
    check().catch((error: unknown) => fail(name, error instanceof Error ? error.message : String(error), fix))
  try {
    return (await Promise.all([guard("kinex", kinex), guard("workspace", () => workspace(runtime.directory)),
      guard("python", () => python(runtime)), guard("devices", () => devices(runtime), "Correct that device's .kinex/devices/<name>/profile.yaml, or remove it with /unregister."),
      guard("model", () => models(runtime.directory)), guard("kinex-sim", simulation)])).flat()
  } finally { await runtime.dispose() }
}

export async function runDoctorCommand(args: string[], cwd = process.cwd()): Promise<boolean> {
  if (args[0] !== "doctor") return false
  const { values } = parseArgs({ args: args.slice(1), strict: true, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } })
  if (values.help) {
    console.log("Usage: kinex doctor [--json]\n\nChecks why Kinex would not run in this workspace, without changing it:\nit never builds Python, starts devices or calls a model. Exits 1 when a check fails.")
    return true
  }
  const checks = await doctor(cwd)
  const width = Math.max(...checks.map(check => check.name.length))
  console.log(values.json ? JSON.stringify(checks, null, 2) : checks.map(check =>
    `${check.status.padEnd(4)}  ${check.name.padEnd(width)}  ${check.detail}${check.fix ? `\n${" ".repeat(width + 8)}${check.fix}` : ""}`).join("\n"))
  if (checks.some(check => check.status === "fail")) process.exitCode = 1
  return true
}
