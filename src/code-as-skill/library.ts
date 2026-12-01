import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { z } from "zod"
import { libRoots } from "@kinex/core/lib/catalog"
import { parseFrontmatter } from "@kinex/core/skill/index"
import { which } from "@kinex/core/util/process"
import { entries, exists, parseLine, readJson, writeJson } from "./files.ts"

// A library is what a worker gets beyond plain Kinex. payload/ ships in Kinex's own
// folder names, so installing it is a copy; memory/ is the principal's (its notes,
// rows, cards and schedule.json) and never ships. A version V<n> is never edited.
//   payload/{skills,lib,programs,tools}/   installed into the worker's .kinex/
//   payload/brief.md                       appended to every worker's prompt
//   payload/tasks/<task>/                  that task's own part: brief.md, and skills/, lib/, programs/ over the global ones
export const payloadDir = (library: string) => path.join(library, "payload")
export const memoryDir = (library: string) => path.join(library, "memory")
export const taskDir = (library: string, task: string) => path.join(payloadDir(library), "tasks", ...task.split("/"))
export const PARTS = ["skills", "lib", "programs", "tools"] as const
/** memory/schedule.json: `next` orders the first trials of tasks not yet opened; `hold` skips tasks this version adds nothing for. */
const Schedule = z.strictObject({ next: z.array(z.string()).default([]), hold: z.array(z.string()).default([]) })
export const schedule = async (library: string) => Schedule.parse(await readJson(path.join(memoryDir(library), "schedule.json")) ?? {})
const CACHE = "__pycache__"
const notCache = (source: string) => path.basename(source) !== CACHE

export async function versions(libraries: string): Promise<string[]> {
  return (await entries(libraries)).filter(name => /^V\d+$/.test(name)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
}

/** Publishes `source` (empty when absent) as the next version, by renaming a complete staging folder. */
export async function publish(libraries: string, source: string | undefined, origin: string): Promise<string> {
  const last = (await versions(libraries)).at(-1)
  const version = `V${last ? Number(last.slice(1)) + 1 : 0}`
  await mkdir(libraries, { recursive: true })
  const staging = await mkdtemp(path.join(libraries, `.${version}-`))
  try {
    for (const part of PARTS) await mkdir(path.join(payloadDir(staging), part), { recursive: true })
    await mkdir(memoryDir(staging))
    if (source) for (const part of [payloadDir, memoryDir]) if (await exists(part(source))) await cp(part(source), part(staging), { recursive: true, filter: notCache })
    await writeJson(path.join(staging, "manifest.json"), { version, origin, createdAt: new Date().toISOString() })
    await rename(staging, path.join(libraries, version))
    return version
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

/** Installs a version into a worker's workspace, the task's own part over the global one; returns the brief. */
export async function install(library: string, workspace: string, task?: string): Promise<string> {
  const own = task && taskDir(library, task)
  for (const root of [payloadDir(library), ...own ? [own] : []]) for (const part of PARTS) {
    for (const name of (await entries(path.join(root, part))).filter(notCache)) {
      await cp(path.join(root, part, name), path.join(workspace, ".kinex", part, name), { recursive: true, filter: notCache })
    }
  }
  const brief = (root: string) => readFile(path.join(root, "brief.md"), "utf8").then(text => text.trim(), () => "")
  return [await brief(payloadDir(library)), own ? await brief(own) : ""].filter(Boolean).join("\n\n")
}

// Prints what each file defines; nothing is imported or run. A star import leaves a module's names unknown.
const DEFINED = `
import ast, json, sys
out = {}
for file in sys.argv[1:]:
    try:
        tree = ast.parse(open(file, encoding="utf-8").read(), file)
    except SyntaxError as error:
        out[file] = {"error": "line %s: %s" % (error.lineno, error.msg)}
        continue
    names, star = set(), False
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names.add(node.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            star = star or (isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names))
            names.update((alias.asname or alias.name).split(".")[0] for alias in node.names)
    out[file] = {"names": sorted(names), "star": star}
print(json.dumps(out))
`
interface Defined { error?: string; names?: string[]; star?: boolean }
const files = async (directory: string) => (await readdir(directory, { recursive: true }).catch(() => [])).filter(file => !file.split(path.sep).includes(CACHE)).sort()
// What names a file rather than a function: kitchen.py, kitchen.md.
const SUFFIXES = new Set(["py", "md", "json", "jsonl", "txt", "yaml", "yml", "csv", "log", "png", "jpg", "sh"])

// rsi's gate on code: Python compiles, and no skill or brief names what its lib/ module does not define.
async function code(payload: string, python?: string): Promise<string[]> {
  const sources = (await files(payload)).filter(file => file.endsWith(".py"))
  const own = python ? [".pixi/envs/default/bin/python3", ".venv/bin/python3"].map(bin => path.join(python, bin)) : []
  const interpreter = (await Promise.all(own.map(async bin => await exists(bin) ? bin : undefined))).find(Boolean) ?? await which("python3")
  if (!sources.length || !interpreter) return []
  const { stdout } = await promisify(execFile)(interpreter, ["-I", "-c", DEFINED, ...sources], { cwd: payload, maxBuffer: 64 * 1024 * 1024 })
  const parsed = JSON.parse(stdout) as Record<string, Defined>
  const problems = sources.filter(file => parsed[file]?.error).map(file => `payload/${file}: does not compile: ${parsed[file]!.error}`)
  const texts = (await files(payload)).filter(file => ["SKILL.md", "brief.md"].includes(path.basename(file)))
  for (const entry of await entries(path.join(payload, "lib"))) {
    const module = entry.replace(/\.py$/, "")
    const own = sources.filter(file => file === path.join("lib", entry) || file.startsWith(path.join("lib", entry) + path.sep))
    if (module.startsWith("_") || !own.length || own.some(file => parsed[file]?.error || parsed[file]?.star)) continue
    const defined = new Set(own.flatMap(file => parsed[file]?.names ?? []))
    const inner = new Set(own.flatMap(file => file.replace(/\.py$/, "").split(path.sep).slice(2)))
    const mention = new RegExp(`(?<![\\w./-])(?:kinex\\.lib\\.|lib\\.)?${module}((?:\\.[A-Za-z_]\\w*)+)`, "g")
    for (const file of texts) {
      const missing = new Set<string>()
      for (const [, chain = ""] of (await readFile(path.join(payload, file), "utf8")).matchAll(mention)) {
        const name = chain.slice(1).split(".").find(part => !inner.has(part))
        if (name && !defined.has(name) && !SUFFIXES.has(name)) missing.add(name)
      }
      for (const name of [...missing].sort()) problems.push(`payload/${file}: names ${module}.${name}, which payload/lib/${entry} does not define`)
    }
  }
  return problems
}

async function oversized(file: string, lines: number): Promise<string[]> {
  const text = (await readFile(file, "utf8").catch(() => "")).trim()
  const count = text ? text.split("\n").length : 0
  return count > lines ? [`${file}: ${count} lines, at most ${lines}`] : []
}

/**
 * The gate: what would keep a library from loading as Kinex content, replace Kinex's own, or cost every trial that
 * ships it. No problems means it may ship. `python` is the workers' environment; `tasks` the campaign's task ids.
 */
export async function check(library: string, { python, tasks }: { python?: string; tasks?: readonly string[] } = {}): Promise<string[]> {
  const payload = payloadDir(library)
  if (!(await exists(payload))) return [`${library}: no payload/`]
  const relative = (file: string) => path.relative(library, file)
  const problems: string[] = []
  // A worker sees the global payload with at most one task's part over it: each part is checked as installed.
  const owned = (await files(path.join(payload, "tasks"))).map(file => file.split(path.sep))
    .flatMap(parts => { const at = parts.findIndex(part => part === "brief.md" || (PARTS as readonly string[]).includes(part)); return at > 0 ? [parts.slice(0, at).join("/")] : [] })
  const module = (name: string) => name.replace(/\.py$/, "")
  const roots = (await libRoots(library)).filter(root => root.origin === "builtin")
  const builtin = new Set((await Promise.all(roots.map(root => entries(root.directory)))).flat().map(module))
  for (const task of [undefined, ...new Set(owned)]) {
    const root = task ? taskDir(library, task) : payload
    const label = (...parts: string[]) => relative(path.join(root, ...parts))
    if (task && tasks && !tasks.includes(task)) problems.push(`${label()}: ${task} is not a task of this campaign`)
    // Skill names are unique within a part; a task's skill may replace a global one of the same name.
    const skills = new Set<string>()
    for (const file of (await files(path.join(root, "skills"))).filter(file => path.basename(file) === "SKILL.md")) {
      const { meta } = parseFrontmatter(await readFile(path.join(root, "skills", file), "utf8"))
      if (!meta["name"] || !meta["description"]) problems.push(`${label("skills", file)}: frontmatter needs name and description`)
      else if (skills.has(meta["name"])) problems.push(`${label("skills", file)}: duplicate skill name "${meta["name"]}"`)
      else skills.add(meta["name"])
    }
    // Kinex loads a tool only from a .ts or .js file directly in tools/.
    for (const name of await entries(path.join(root, "tools"))) {
      if (!/\.(ts|js)$/.test(name) || !(await stat(path.join(root, "tools", name))).isFile()) problems.push(`${label("tools", name)}: tools/ holds only .ts and .js tools; Python belongs in lib/`)
    }
    // A workspace module replaces the builtin kinex.lib module of the same name.
    for (const name of await entries(path.join(root, "lib"))) {
      if (!name.startsWith("_") && builtin.has(module(name))) problems.push(`${label("lib", name)}: replaces the builtin kinex.lib module of that name; rename it`)
    }
    problems.push(...(await oversized(path.join(root, "brief.md"), task ? 10 : 15)).map(relative))
  }
  problems.push(...await code(payload, python))
  // The controller reads the schedule as it is.
  const planned = await readJson(path.join(memoryDir(library), "schedule.json")).then(value => Schedule.safeParse(value ?? {}), () => undefined)
  if (!planned?.success) problems.push(`memory/schedule.json: ${planned ? z.prettifyError(planned.error).replaceAll("\n", " ") : "not JSON"}`)
  for (const task of [...planned?.data?.next ?? [], ...planned?.data?.hold ?? []]) {
    if (tasks && !tasks.includes(task)) problems.push(`memory/schedule.json: ${task} is not a task of this campaign`)
  }
  // The rows are counted by the principal's own code every session: each line must be a JSON object.
  for (const name of (await entries(path.join(memoryDir(library), "rows"))).filter(name => name.endsWith(".jsonl"))) {
    const lines = (await readFile(path.join(memoryDir(library), "rows", name), "utf8")).split("\n")
    const bad = lines.findIndex(line => { const value = line.trim() ? parseLine(line) : {}; return typeof value !== "object" || value === null || Array.isArray(value) })
    if (bad >= 0) problems.push(`memory/rows/${name}:${bad + 1}: not a JSON object`)
  }
  return problems
}
