import { openRun, openRunAt } from "../../common/run.ts"
import { current } from "../../common/schedule.ts"
import type { Strategy } from "../../common/strategy.ts"
import { writeAgents } from "./agents.ts"
import { drive, driveLog } from "./drive.ts"
import { jobs } from "./jobs.ts"
import { versionDir } from "./layout.ts"
import { PARTS, install, installedBrief, versions } from "./library.ts"
import { NEXT, STRATEGY } from "./names.ts"
import { renderStatus, scan } from "./records.ts"
import type { Config } from "./run.ts"
import { describe, jobFolders, live } from "./scheduler.ts"
import { runFromPlanFile, toolNames, tools } from "./tools.ts"
import PLAN from "./plan.txt"

// code-as-skill: practise many tasks in rounds, a wave of trials and then one
// distillation that turns their records into the next version of a library of
// skills and kinex.lib code, so that later workers, and tasks never practised,
// start from what earlier ones learned. A version is installed into a workspace
// like any skills and code.
export const codeAsSkill: Strategy = {
  name: STRATEGY,
  description: "Practise simulated tasks and distill a library of skills and code",
  arguments: "<what to practise> | status [run] | install <version> [run] | resume [run] | drive [run] | drive --plan <file> | stop",
  next: NEXT,
  toolNames,
  tools,
  plan: request => PLAN.trim().replaceAll("$REQUEST", () => request),
  async resume(root) {
    const run = await openRunAt<Config>(root)
    await writeAgents(root)
    return `The ${STRATEGY} run ${root} (${run.config.selection}) is scheduled in this Kinex again. Call ${NEXT} and do what it says: it gives the calls of the subagent tool that start the next sub-agents. Do not attempt the tasks yourself.`
  },
  async status(root) {
    const status = await scan(root)
    const running = await live(root)
    return renderStatus(root, status, id => running.has(id))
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
    // Scheduled by code until the run ends, with no model in the loop: a run of this workspace by name (its newest
    // by default), or a new one from a plan file the user wrote, which the command approves. Its jobs are started
    // as a session's sub-agents would start them, and they outlive this Kinex; drive again continues the run.
    async drive(words, { directory, kinex, signal }) {
      const usage = `Usage: /${STRATEGY} drive [run] | drive --plan <file>`
      const [first, second, ...more] = words
      if (more.length || (first === "--plan" ? !second : second !== undefined)) throw new Error(usage)
      const scheduled = current()
      if (scheduled?.root) throw new Error(`The ${scheduled.strategy} run ${scheduled.root} is already scheduled in this Kinex; /${scheduled.strategy} stop ends it`)
      const made = first === "--plan" ? await runFromPlanFile(second!, directory, kinex) : undefined
      const run = made?.run ?? await openRun<Config>(kinex, STRATEGY, first)
      // Kinex goes on with a command it was interrupted in, and a drive lasts as long as its run: it stops at an
      // interrupt or SIGTERM itself, starting nothing more, and its jobs finish as when Kinex quits.
      const stop = new AbortController()
      const interrupted = () => stop.abort(new Error(`The drive of ${run.root} was stopped; its jobs go on, and /${STRATEGY} drive continues the run`))
      process.once("SIGINT", interrupted)
      process.once("SIGTERM", interrupted)
      signal?.addEventListener("abort", interrupted, { once: true })
      try {
        const ended = await drive(run, stop.signal)
        return `${made ? `${made.plan}\n\n` : ""}${await describe(run, ended)}\nWhat each job's process printed: ${driveLog(run.root)}.`
      } finally {
        process.off("SIGINT", interrupted)
        process.off("SIGTERM", interrupted)
        signal?.removeEventListener("abort", interrupted)
      }
    },
  },
  choices: async root => root ? ["drive", ...(await versions(root)).map(version => `install ${version}`)] : [],
  // An installed library's brief is a context section of every session in that
  // workspace, not an instruction: the host sends it before the first request,
  // again only when it changes and after compaction, and the stable prompt stays
  // the same when a library is installed or its brief is edited.
  context: async directory => ({ brief: await installedBrief(directory) }),
}
