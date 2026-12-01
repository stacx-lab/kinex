import { chmod, cp, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Assets } from "@kinex/core/installation/assets"
import type { Campaign } from "./config.ts"
import { exists } from "./files.ts"
import type { Job } from "./job.ts"
import { episodeDir, recordDir, sessionFile } from "./layout.ts"
import { KINEX } from "./sandbox.ts"
import type { TrialInput, TrialResult } from "./trial.ts"
import PROTOCOL from "./protocol.txt"
import REFERENCE from "./reference.txt"

// What a principal reads: every scored trial's record with an index (runs/), and
// what a worker's world is, with the gate (reference/). Records are copied without
// the raw sessions, which hold every image inline, and without the workspaces.
export type TrialJob = Job<TrialInput, TrialResult>

export const fill = (text: string, values: Record<string, string>) => text.replaceAll(/\[\[(\w+)\]\]/g, (_, name: string) => values[name] ?? "")
export const agentName = (agent: Campaign["worker"]) => `${agent.model}${agent.thinking ? `, thinking ${agent.thinking}` : ""}`
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const outcome = (trial: TrialJob) => `${trial.id}[${trial.result!.success ? "success" : "failure"}]`

export async function writeRuns(campaign: Campaign, runs: string, trials: TrialJob[], fresh: ReadonlySet<string>): Promise<void> {
  for (const trial of trials) {
    await cp(recordDir(trial.dir), path.join(runs, trial.id), { recursive: true })
    for (const { k } of trial.result!.episodes) {
      const episode = episodeDir(trial.dir, k)
      const kept = (source: string) => source !== path.join(episode, "workspace") && source !== sessionFile(episode)
      await cp(episode, path.join(runs, trial.id, `e${k}`), { recursive: true, filter: kept })
    }
  }
  const index = trials.map(({ id, input, result }) => JSON.stringify({
    trial: id, task: input.task, version: input.label, attempt: input.attempt, success: result!.success,
    episodes: result!.episodes.map(({ k, success, reason, cause, steps, wallS, timeout, error }) => ({ k, success, reason, cause, steps, wallS, timeout, error })),
    cost: Number(result!.usage.cost.toFixed(2)), new: fresh.has(id),
  }))
  await writeFile(path.join(runs, "INDEX.jsonl"), index.map(line => line + "\n").join(""))
  const solved = new Set(trials.filter(trial => trial.result!.success).map(trial => trial.input.task))
  const tasks = campaign.tasks.flatMap(task => {
    const own = trials.filter(trial => trial.input.task === task)
    // The goal's first line: the whole instruction, with headings of its own, is in each episode's prompt.md.
    const goal = own.findLast(trial => trial.result!.instruction)?.result!.instruction?.split("\n")[0] ?? "(no trial yet)"
    const versions = [...new Set(own.map(trial => trial.input.label))].map(version => {
      const shipped = own.filter(trial => trial.input.label === version)
      return `- ${version}: ${shipped.filter(trial => trial.result!.success).length}/${shipped.length} ${shipped.map(outcome).join(" ")}`
    })
    return [`## ${task} [${solved.has(task) ? "solved" : "UNSOLVED"}]`, `goal: ${goal}`, ...versions, ""]
  })
  await writeFile(path.join(runs, "TASKS.md"), [`# Tasks: ${solved.size}/${campaign.tasks.length} solved`, "", ...tasks].join("\n"))
  await writeFile(path.join(runs, "PROTOCOL.md"), fill(PROTOCOL, {
    EPISODES: String(campaign.episodes.perTrial), SEEDS: String(campaign.episodes.seeds.length),
    WORKER: agentName(campaign.worker), TIMEOUT: String(campaign.worker.timeoutS),
  }))
}

/** Kinex's reference, the `kinex` Python package, the robot workspace a worker starts in, the task ids and the gate. */
export async function writeReference(directory: string, trials: TrialJob[], tasks: readonly string[], python: string): Promise<void> {
  const source = (file: string) => path.basename(file) !== "__pycache__"
  await mkdir(directory, { recursive: true })
  await cp(fileURLToPath(new URL("../README.md", import.meta.resolve("@kinex/core"))), path.join(directory, "kinex-core.md"))
  await cp(Assets.python("kinex"), path.join(directory, "python-kinex"), { recursive: true, filter: source })
  const rig = trials.map(trial => path.join(episodeDir(trial.dir, 1), "workspace", ".kinex")).at(-1)
  if (rig && await exists(path.join(rig, "devices"))) {
    for (const part of ["workspace.yaml", "devices"]) await cp(path.join(rig, part), path.join(directory, "workspace", part), { recursive: true, filter: source })
  }
  await writeFile(path.join(directory, "tasks.json"), JSON.stringify(tasks, null, 2) + "\n")
  const gate = `${quote(process.execPath)} ${quote(KINEX)} code-as-skill check library --tasks reference/tasks.json --python ${quote(python)}`
  await writeFile(path.join(directory, "check"), `#!/bin/sh\ncd "$(dirname "$0")/.." && exec ${gate}\n`)
  await chmod(path.join(directory, "check"), 0o755)
  await writeFile(path.join(directory, "INDEX.md"), REFERENCE)
}
