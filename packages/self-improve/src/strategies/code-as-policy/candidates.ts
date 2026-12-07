import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { cp, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { which } from "@kinex/core/util/process"
import { entries, readJson, writeJson } from "../../common/layout.ts"
import { candidateDir, candidatesDir } from "./layout.ts"
import { PROGRAM } from "./names.ts"

// A candidate is a program with what it needs, as a worker left it: payload/ uses
// Kinex's own folder names, so installing is a copy. A candidate C<n> is never
// edited, and each but the first names the one it was made from.
export const payloadDir = (candidate: string) => path.join(candidate, "payload")
export const programFile = (candidate: string) => path.join(payloadDir(candidate), "programs", PROGRAM)
// The folders of a workspace's Kinex folder a candidate keeps: programs, kinex.lib modules, skills and notes.
export const PARTS = ["programs", "lib", "skills", "memos"] as const
/** The note a workspace is given of how its candidate did, which is the run's and not the candidate's. */
export const EVALUATIONS = "evaluations.md"

export interface Manifest {
  candidate: string
  /** The candidate its worker started from. */
  parent?: string
  /** The practice that made it, and that practice's round. */
  practice?: string
  round?: number
  /** Why its program cannot be run: there is none, or it does not compile. */
  problems?: string[]
  createdAt: string
}

const exists = (target: string) => stat(target).then(() => true, () => false)
const CACHE = "__pycache__"
const number = (candidate: string) => Number(candidate.slice(1))

export async function candidates(root: string): Promise<string[]> {
  return (await entries(candidatesDir(root))).filter(name => /^C\d+$/.test(name)).sort((a, b) => number(a) - number(b))
}

export const manifestOf = (root: string, candidate: string) => readJson<Manifest>(path.join(candidateDir(root, candidate), "manifest.json"))

// Regular files of a payload, relative to it, in a fixed order.
async function files(payload: string): Promise<string[]> {
  return (await readdir(payload, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isFile() && !path.join(entry.parentPath, entry.name).split(path.sep).includes(CACHE))
    .map(entry => path.relative(payload, path.join(entry.parentPath, entry.name))).sort()
}

/** What a payload's program and code are, as one hash: two candidates with the same one run the same. */
export async function identity(payload: string): Promise<string> {
  const hash = createHash("sha256")
  for (const file of await files(payload)) {
    if (!["programs", "lib"].includes(file.split(path.sep)[0] ?? "")) continue
    hash.update(file).update("\0").update(await readFile(path.join(payload, file))).update("\0")
  }
  return hash.digest("hex")
}

// The Python a program is read with: the run's workers' own, which the first job builds, else the host's.
async function python(environment: string | undefined): Promise<string | undefined> {
  for (const bin of [".pixi/envs/default/bin", ".venv/bin"]) if (environment && await exists(path.join(environment, bin, "python3"))) return path.join(environment, bin, "python3")
  return which("python3")
}

/** Why a candidate's program cannot be run: nothing is imported or run to find out. */
export async function problems(candidate: string, environment?: string): Promise<string[]> {
  const program = programFile(candidate)
  if (!(await exists(program))) return [`no program: a candidate's is .kinex/programs/${PROGRAM}`]
  const sources = (await files(payloadDir(candidate))).filter(file => file.endsWith(".py") && ["programs", "lib"].includes(file.split(path.sep)[0] ?? ""))
  const interpreter = await python(environment)
  if (!interpreter) return []
  const script = "import ast, sys\nfor file in sys.argv[1:]:\n    try:\n        ast.parse(open(file, encoding='utf-8').read(), file)\n    except SyntaxError as error:\n        print('%s: line %s: %s' % (file, error.lineno, error.msg))\n"
  const { stdout } = await promisify(execFile)(interpreter, ["-I", "-c", script, ...sources], { cwd: payloadDir(candidate), maxBuffer: 16 * 1024 * 1024 })
  return stdout.trim().split("\n").filter(Boolean).map(line => `does not compile: ${line}`)
}

/**
 * A new candidate from what a workspace's Kinex folder `kinex` keeps, or an empty one where it keeps no such
 * folder. The rename is the publication: a candidate exists whole or not at all.
 */
export async function createCandidate(root: string, kinex: string | undefined, manifest: Omit<Manifest, "candidate" | "createdAt" | "problems">, environment?: string): Promise<Manifest> {
  const candidate = `C${(await candidates(root)).reduce((highest, name) => Math.max(highest, number(name)), -1) + 1}`
  const staging = path.join(candidatesDir(root), `.${candidate}-${process.pid}`)
  await rm(staging, { recursive: true, force: true })
  for (const part of PARTS) {
    await mkdir(path.join(payloadDir(staging), part), { recursive: true })
    const source = kinex && path.join(kinex, part)
    if (source && await exists(source)) await cp(source, path.join(payloadDir(staging), part), { recursive: true,
      filter: from => path.basename(from) !== CACHE && from !== path.join(source, EVALUATIONS) })
  }
  const found = await problems(staging, environment)
  const written: Manifest = { candidate, ...manifest, ...(found.length ? { problems: found } : {}), createdAt: new Date().toISOString() }
  await writeJson(path.join(staging, "manifest.json"), written)
  await rename(staging, candidateDir(root, candidate))
  return written
}

/** Candidate to workspace: each payload folder goes where Kinex discovers it. What is already there by the same name is replaced. */
export async function install(candidate: string, workspace: string): Promise<string[]> {
  const kinex = path.join(workspace, ".kinex")
  for (const part of PARTS) if (await exists(path.join(payloadDir(candidate), part)))
    await cp(path.join(payloadDir(candidate), part), path.join(kinex, part), { recursive: true, force: true })
  return files(payloadDir(candidate))
}
