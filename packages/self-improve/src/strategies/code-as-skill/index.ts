import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { openRun, openRunAt } from "../../common/run.ts"
import type { Strategy } from "../../common/strategy.ts"
import { drive } from "./drive.ts"
import { jobs } from "./jobs.ts"
import { versionDir } from "./layout.ts"
import { PARTS, install, installedBrief, versions } from "./library.ts"
import { CHECK, STRATEGY } from "./names.ts"
import { renderStatus, scan } from "./records.ts"
import type { Config } from "./run.ts"
import { jobFolders, live } from "./scheduler.ts"
import { drivePlan } from "./plan.ts"
import { tools } from "./tools.ts"
import PLAN from "./plan.txt"

// code-as-skill: practise many tasks in rounds, a wave of trials and then one
// distillation that turns their records into the next version of a library of
// skills and kinex.lib code, so that later workers, and tasks never practised,
// start from what earlier ones learned. A version is installed into a workspace
// like any skills and code.
export const codeAsSkill: Strategy = {
  name: STRATEGY,
  description: "Practise simulated tasks and distill a library of skills and code",
  arguments: "<what to practise> | status [run] | install <version> [run] | drive [run] | drive --plan <file> | stop",
  toolNames: [CHECK],
  tools,
  plan(request, directory, kinex) {
    const relative = existsSync(path.join(directory, "plan.json")) ? `plans/${randomUUID()}/plan.json` : "plan.json"
    const file = path.join(directory, relative)
    return { kind: "workflow", prompt: PLAN.trim().replaceAll("$FILE", relative).replaceAll("$REQUEST", () => request),
      afterWrite: { file, run: ({ signal, approve, launchAgent }) => drivePlan(file, directory, kinex, signal, approve, launchAgent) } }
  },
  async status(root) {
    const status = await scan(root)
    const running = await live(root)
    return renderStatus(root, (await openRunAt<Config>(root)).config, status, id => running.has(id))
  },
  jobFolders,
  jobs,
  subcommands: {
    // A run is one of this workspace's by name, or any run by its folder.
    async install([version, name, ...more], { directory, kinex }) {
      if (!version || more.length) throw new Error(`Usage: /${STRATEGY} install <version> [run]`)
      const run = await openRun(kinex, STRATEGY, name)
      // A folder that is not a published version would install as an empty library.
      const known = await versions(run.root)
      if (!known.includes(version)) throw new Error(`No library version ${version} in ${run.root}; versions: ${known.join(", ")}`)
      const installed = await install(versionDir(run.root, version), directory)
      return `Installed ${version} of ${run.root}: ${PARTS.map(part => `${part} ${installed[part].join(", ") || "none"}`).join("; ")}`
    },
    async drive(words, { directory, kinex }) {
      const usage = `Usage: /${STRATEGY} drive [run] | drive --plan <file>`
      const [first, second, ...more] = words
      if (more.length || (first === "--plan" ? !second : second !== undefined)) throw new Error(usage)
      return { kind: "background", run: async ({ signal, launchAgent }) => first === "--plan"
        ? drivePlan(second!, directory, kinex, signal, undefined, launchAgent)
        : drive(await openRun<Config>(kinex, STRATEGY, first), signal, launchAgent) }
    },
  },
  choices: async root => ["drive", ...root ? (await versions(root)).map(version => `install ${version}`) : []],
  // An installed library's brief is a context section of every session in that
  // workspace, not an instruction: the host sends it before the first request,
  // again only when it changes and after compaction, and the stable prompt stays
  // the same when a library is installed or its brief is edited.
  context: async directory => ({ brief: await installedBrief(directory) }),
}
