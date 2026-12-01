import path from "node:path"
import { fileURLToPath } from "node:url"
import { PythonSettings } from "@kinex/core/config/config"
import { loadRawConfig } from "@kinex/core/config/loader"
import { pythonEnvironment, pythonRuntime } from "@kinex/core/python/environment"
import { createScope, inScope } from "@kinex/core/scope"
import { readJson } from "@kinex/core/util/filesystem"
import { deepMerge } from "@kinex/core/util/json"
import { which } from "@kinex/core/util/process"

// `kinex code-as-skill` is the Python program beside this file's source: this process becomes
// it, and it runs its children's Kinex with this Node. Only core's own part stays here.
const CAMPAIGN = fileURLToPath(new URL("../../src/code-as-skill/campaign.py", import.meta.url))

export async function runCampaignCommand(args: string[]): Promise<boolean> {
  const [command, action, workspace] = args
  if (command !== "code-as-skill") return false
  if (action === "prepare-python" && workspace && args.length === 3) {
    await preparePython(path.resolve(workspace))
    return true
  }
  const python = await which("python3")
  if (!python) throw new Error("kinex code-as-skill runs on Python 3: install python3")
  return process.execve!(python, [python, CAMPAIGN, ...args.slice(1)], { ...process.env, KINEX_NODE: process.execPath })
}

// A trial has the Kinex Python its workspace links to built before its worker starts, which
// sees it read-only. The settings are the ones the worker reads in its sandbox: the global
// configuration's and its own workspace's, not those of the campaign's workspace above it on the host.
async function preparePython(workspace: string): Promise<void> {
  // From the filesystem's root, discovery finds only the global configuration.
  const global = await loadRawConfig(path.parse(workspace).root)
  const own = await readJson<Record<string, unknown>>(path.join(workspace, ".kinex", "kinex.json")) ?? {}
  const settings = { python: PythonSettings.parse(deepMerge(global, own)["python"] ?? {}) }
  // A stopped trial ends the build with it.
  const stopping = new AbortController()
  process.once("SIGTERM", () => stopping.abort(new Error("The trial was stopped")))
  await inScope(createScope({ settings }), async () => {
    const environment = await pythonEnvironment(workspace)
    if (environment.distro && !environment.present) await pythonRuntime(workspace, undefined, stopping.signal)
  })
}
