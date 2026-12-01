import { createHash } from "node:crypto"
import { cp, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { PARTS } from "./library.ts"

// What a worker kept beyond what it was given (kinex-sim's export and the library),
// for the principal: its new and changed files under learned/, listed in learned.md.
const FOLDERS = [...PARTS, "memos"]
const SKIPPED = new Set(["__pycache__", ".venv", "node_modules", ".git"])

/** The files of the workspace's Kinex folders, by path, with a hash of each. */
export async function snapshot(workspace: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  for (const folder of FOLDERS) {
    const root = path.join(workspace, ".kinex", folder)
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
      const file = path.join(entry.parentPath, entry.name)
      if (!entry.isFile() || entry.name.endsWith(".pyc") || path.relative(root, file).split(path.sep).some(part => SKIPPED.has(part))) continue
      files[path.relative(workspace, file)] = createHash("sha256").update(await readFile(file)).digest("hex")
    }
  }
  return files
}

export async function keep(workspace: string, shipped: Record<string, string>, record: string): Promise<void> {
  const lines: string[] = []
  for (const [file, hash] of Object.entries(await snapshot(workspace))) {
    if (shipped[file] === hash) continue
    await cp(path.join(workspace, file), path.join(record, "learned", file))
    lines.push(`- ${file}: ${shipped[file] ? "changed from what it was given" : "new"}`)
  }
  await writeFile(path.join(record, "learned.md"), ["# What the worker kept beyond what it was given", "",
    ...lines.length ? [...lines, "", "The final copies are under learned/."] : ["Nothing."]].join("\n") + "\n")
}
