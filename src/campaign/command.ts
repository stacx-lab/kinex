import path from "node:path"
import { fileURLToPath } from "node:url"
import { PythonSettings } from "@kinex/core/config/config"
import { loadRawConfig } from "@kinex/core/config/loader"
import { pythonEnvironment, pythonRuntime } from "@kinex/core/python/environment"
import { createScope, inScope } from "@kinex/core/scope"
import { readJson } from "@kinex/core/util/filesystem"
import { deepMerge } from "@kinex/core/util/json"
import { which } from "@kinex/core/util/process"
import { prepareAuthPath } from "../auth.ts"
import { paths } from "../settings.ts"

// A self-improvement campaign's command, `kinex <mode>`, is the Python program beside this
// file's source: this process becomes it, and it runs its children's Kinex with this Node.
// Only core's own part stays here. What each mode practises is in src/<mode>/.
const CAMPAIGN = fileURLToPath(new URL("../../src/campaign/main.py", import.meta.url))
const MODES = ["code-as-skill", "code-as-policy", "code-as-notebook"]

export async function runCampaignCommand(args: string[]): Promise<boolean> {
  const [command, action, workspace] = args
  if (!command || !MODES.includes(command)) return false
  if (action === "prepare-python" && workspace && args.length === 3) {
    await preparePython(path.resolve(workspace))
    return true
  }
  if (action === "prepare-auth" && args.length === 2) {
    const { agent, state } = paths()
    await prepareAuthPath(agent, state, true)
    return true
  }
  const python = await which("python3")
  if (!python) throw new Error(`kinex ${command} runs on Python 3: install python3`)
  return process.execve!(python, [python, CAMPAIGN, ...args], { ...process.env, KINEX_NODE: process.execPath })
}

// A job has the Kinex Python its workspace links to built before its child starts, which
// sees it read-only and so can never build it on first use, whatever provides it. The
// settings are the ones the child reads in its sandbox: the global configuration's and its
// own workspace's, not those of the campaign's workspace above it on the host.
async function preparePython(workspace: string): Promise<void> {
  // From the filesystem's root, discovery finds only the global configuration.
  const global = await loadRawConfig(path.parse(workspace).root)
  const own = await readJson<Record<string, unknown>>(path.join(workspace, ".kinex", "kinex.json")) ?? {}
  const settings = { python: PythonSettings.parse(deepMerge(global, own)["python"] ?? {}) }
  // A stopped job ends the build with it.
  const stopping = new AbortController()
  process.once("SIGTERM", () => stopping.abort(new Error("The job was stopped")))
  await inScope(createScope({ settings }), async () => {
    const environment = await pythonEnvironment(workspace)
    if (!environment.present) await pythonRuntime(workspace, undefined, stopping.signal)
  })
}
