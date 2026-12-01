import { mkdir, readdir, rename, writeFile } from "node:fs/promises"
import path from "node:path"

// The driver and its jobs share state only through files: a JSON file is either
// absent or complete, and a folder is reserved by creating it.
export { exists, readJson } from "@kinex/core/util/filesystem"

export async function entries(directory: string): Promise<string[]> {
  return (await readdir(directory).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  })).sort()
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n")
  await rename(temporary, file)
}

/** A session killed at its deadline can end in a half-written line: such a line is skipped, not fatal. */
export function parseLine(line: string): unknown {
  try { return JSON.parse(line) } catch { return undefined }
}

/** Reserves `<prefix><n>` in `directory` by creating it, so two openers never share an id. */
export async function reserve(directory: string, prefix: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  for (let next = (await entries(directory)).length + 1; ; next++) {
    const id = `${prefix}${String(next).padStart(4, "0")}`
    const made = await mkdir(path.join(directory, id)).then(() => true, (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return false
      throw error
    })
    if (made) return id
  }
}

export const running = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (error) { return error instanceof Error && "code" in error && error.code === "EPERM" }
}
