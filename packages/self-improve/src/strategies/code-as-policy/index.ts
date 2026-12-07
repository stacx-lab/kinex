import { openRun, openRunAt } from "../../common/run.ts"
import type { Strategy } from "../../common/strategy.ts"
import { candidates, install, manifestOf } from "./candidates.ts"
import { drive } from "./drive.ts"
import { jobs } from "./jobs.ts"
import { candidateDir } from "./layout.ts"
import { PROGRAM, STRATEGY } from "./names.ts"
import { best, renderStatus, runnable, scan } from "./records.ts"
import type { Config } from "./run.ts"
import { jobFolders, live } from "./scheduler.ts"
import { drivePlan, toolNames, tools } from "./tools.ts"
import PLAN from "./plan.txt"

// code-as-policy: practise one task over the episodes of a few seeds, until one
// program does it by itself, and return that program. A round is a few workers,
// each improving the best candidate's program in an episode of its own, then every
// new candidate's program run by itself on every seed of the plan. The simulator
// judges each episode, and its measures rank the programs: the task done, nothing
// pressed on that must not be, then world time. A driver in code runs the rounds.
export const codeAsPolicy: Strategy = {
  name: STRATEGY,
  description: "Practise one simulated task over seeds until one program does it by itself",
  arguments: "<task to practise> | status [run] | install [candidate] [run] | drive [run] | drive --plan <file> | stop",
  toolNames,
  tools,
  plan: request => PLAN.trim().replaceAll("$REQUEST", () => request),
  async status(root) {
    const run = await openRunAt<Config>(root)
    const running = await live(root)
    return renderStatus(root, await scan(root), run.config, id => running.has(id))
  },
  jobFolders,
  jobs,
  subcommands: {
    // The run's best program, or the candidate named; a run is one of this workspace's by name, or any run by its folder.
    async install(words, { directory, kinex }) {
      const [first, ...rest] = words
      const named = first && /^C\d+$/.test(first) ? first : undefined
      const [name, ...more] = named ? rest : words
      if (more.length) throw new Error(`Usage: /${STRATEGY} install [candidate] [run]`)
      const run = await openRun<Config>(kinex, STRATEGY, name)
      const candidate = named ?? best(await scan(run.root), run.config)?.candidate
      if (!candidate) throw new Error(`No program of ${run.root} has been run yet; name a candidate of ${(await candidates(run.root)).join(", ")}`)
      const manifest = await manifestOf(run.root, candidate)
      if (!manifest) throw new Error(`No candidate ${candidate} in ${run.root}; it has ${(await candidates(run.root)).join(", ")}`)
      if (!runnable(manifest)) throw new Error(`${candidate} has no program to install: ${manifest.problems?.join("; ")}`)
      const installed = await install(candidateDir(run.root, candidate), directory)
      return `Installed ${candidate} of ${run.root}: .kinex/programs/${PROGRAM} and ${installed.length - 1} more ${installed.length === 2 ? "file" : "files"}. Run it with /exec .kinex/programs/${PROGRAM}.`
    },
    async drive(words, { directory, kinex, signal }) {
      const usage = `Usage: /${STRATEGY} drive [run] | drive --plan <file>`
      const [first, second, ...more] = words
      if (more.length || (first === "--plan" ? !second : second !== undefined)) throw new Error(usage)
      if (first === "--plan") return drivePlan(second!, directory, kinex, signal)
      return drive(await openRun<Config>(kinex, STRATEGY, first), signal)
    },
  },
  choices: async root => ["drive", ...root ? ["install", ...(await candidates(root)).map(candidate => `install ${candidate}`)] : []],
}
