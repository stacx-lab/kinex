import { randomUUID as shortID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { createHash } from "node:crypto"
import { SettingsManager, VERSION } from "@earendil-works/pi-coding-agent"
import { lockSync } from "proper-lockfile"

export function paths() {
  const config = process.env.KINEX_CONFIG_DIR ?? path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "kinex")
  const data = process.env.KINEX_DATA_DIR ?? path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "kinex")
  return { config, data, agent: process.env.PI_CODING_AGENT_DIR ?? path.join(config, "agent"), state: path.join(data, "agent") }
}

export function sessionDirectory(cwd: string): string {
  return path.join(paths().state, "sessions", createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 24))
}

// Retries a lock another process holds, as Pi does.
function lock(file: string, attempts = 10): () => void {
  try { return lockSync(file, { realpath: false }) }
  catch (error) {
    if (attempts === 1 || !(error instanceof Error && "code" in error && error.code === "ELOCKED")) throw error
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    return lock(file, attempts - 1)
  }
}

export function settings(cwd: string): SettingsManager {
  const global = path.join(paths().agent, "settings.json")
  const project = path.join(cwd, ".kinex", "agent", "settings.json")
  const manager = SettingsManager.fromStorage({
    withLock(scope, update) {
      const file = scope === "global" ? global : project
      const effective = (text: string | undefined) => {
        const parsed: unknown = text ? JSON.parse(text) : {}
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`Settings must be an object: ${file}`)
        for (const key of ["extensions", "packages", "skills", "prompts", "themes"]) {
          const value: unknown = Reflect.get(parsed, key)
          if (value !== undefined && !Array.isArray(value)) throw new Error(`${key} must be an array in Kinex agent settings`)
        }
        return JSON.stringify({ ...(scope === "global" ? {
          defaultTools: ["read", "write", "edit", "bash", "grep", "find", "ls"],
          quietStartup: true, lastChangelogVersion: VERSION, enableAnalytics: false,
        } : {}), ...parsed })
      }
      const read = () => existsSync(file) ? readFileSync(file, "utf8") : undefined
      // Writes are renames, so reading takes no lock. Nor may it create .kinex in a nested
      // directory, which would shadow an ancestor's robotics workspace.
      if (update(effective(read())) === undefined) return
      mkdirSync(path.dirname(file), { recursive: true })
      const unlock = lock(file)
      try {
        const current = read()
        const next = update(effective(current))
        if (next === undefined || next === current) return
        const temporary = `${file}.${shortID()}.tmp`
        writeFileSync(temporary, next, { mode: 0o600 })
        renameSync(temporary, file)
      } finally { unlock() }
    },
  }, { projectTrusted: true })
  return manager
}
