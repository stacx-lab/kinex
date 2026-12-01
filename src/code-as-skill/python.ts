import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import { PythonSettings } from "@kinex/core/config/config"
import { loadRawConfig } from "@kinex/core/config/loader"
import { pythonEnvironment, pythonRuntime } from "@kinex/core/python/environment"
import { createScope, inScope } from "@kinex/core/scope"
import { deepMerge } from "@kinex/core/util/json"
import { lock } from "proper-lockfile"
import { readJson } from "./files.ts"

// Kinex keeps its Python at <workspace>/.kinex/python and builds it on first use,
// minutes and gigabytes for ROS. A campaign's workspaces share one, linked into each.
export async function sharePython(python: string, workspace: string) {
  await mkdir(python, { recursive: true })
  await symlink(python, path.join(workspace, ".kinex", "python"))
}

// The Python settings a worker reads in its sandbox: the global configuration's and
// its own workspace's. On the host the campaign folder lies above the
// worker's, and its settings are not the worker's, so they are left out here too.
export async function trialPython(workspace: string) {
  // From the filesystem's root, discovery finds only the global configuration.
  const global = await loadRawConfig(path.parse(workspace).root)
  const own = await readJson<Record<string, unknown>>(path.join(workspace, ".kinex", "kinex.json")) ?? {}
  return PythonSettings.parse(deepMerge(global, own)["python"] ?? {})
}

// kinex-sim's workspaces use a ROS provider, whose build is not safe to run twice at
// once in one folder and is read-only in a worker's sandbox: a job builds it before
// its worker starts, taking turns with the other jobs.
export async function preparePython(python: string, workspace: string, signal?: AbortSignal): Promise<unknown> {
  const settings = { python: await trialPython(workspace) }
  const release = await lock(python, { realpath: false, retries: { forever: true, maxTimeout: 2000 } })
  try {
    return await inScope(createScope({ settings }), async () => {
      const environment = await pythonEnvironment(workspace)
      if (environment.distro && !environment.present) await pythonRuntime(workspace, undefined, signal)
    })
  } finally { await release() }
}
