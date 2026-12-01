import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { writeJson } from "../../common/layout.ts"
import { alone, current, stopJobs } from "../../common/schedule.ts"
import { recoverSimulators } from "../../common/sim.ts"
import type { CommandContext, CommandResult } from "@kinex/core"
import { drive } from "./drive.ts"
import { trialsDir, versionDir } from "./layout.ts"
import { PARTS, install, versions } from "./library.ts"
import { STRATEGY } from "./names.ts"
import { renderStatus, scan } from "./records.ts"
import { loadRun } from "./run.ts"
import { jobFolders, live } from "./scheduler.ts"
import { drivePlan } from "./plan.ts"
import PLAN from "./plan.txt"

export const usage = "<what to practise> | status [run] | install <version> [run] | start --plan <file> | continue [run] | stop"
const output = (text: string): CommandResult => ({ kind: "output", text })

export async function execute(args: string, directory: string, kinex: string, context: CommandContext): Promise<CommandResult> {
  const [first, ...rest] = args.trim().split(/\s+/).filter(Boolean)
  switch (first) {
    case "start": {
      const [flag, file] = rest
      if (flag !== "--plan" || !file || rest.length !== 2) throw new Error(`Usage: /${STRATEGY} start --plan <file>`)
      return { kind: "background", run: ({ signal, launchAgent }) => drivePlan(file, directory, kinex, signal, undefined, launchAgent) }
    }
    case "continue":
      if (rest.length > 1) throw new Error(`Usage: /${STRATEGY} continue [run]`)
      return { kind: "background", run: async ({ signal, launchAgent }) => drive(await loadRun(kinex, rest[0]), signal, launchAgent) }
    case "status": {
      if (rest.length > 1) throw new Error(`Usage: /${STRATEGY} status [run]`)
      const { root, config } = await loadRun(kinex, rest[0])
      const running = await live(root)
      return output(renderStatus(root, config, await scan(root), id => running.has(id)))
    }
    case "install": {
      const [version, name] = rest
      if (!version || rest.length > 2) throw new Error(`Usage: /${STRATEGY} install <version> [run]`)
      const run = await loadRun(kinex, name)
      const known = await versions(run.root)
      if (!known.includes(version)) throw new Error(`No library version ${version} in ${run.root}; versions: ${known.join(", ")}`)
      const installed = await install(versionDir(run.root, version), directory)
      return output(`Installed ${version} of ${run.root}: ${PARTS.map(part => `${part} ${installed[part].join(", ") || "none"}`).join("; ")}`)
    }
    case "stop": {
      if (rest.length) throw new Error(`Usage: /${STRATEGY} stop`)
      const planned = current()
      const cancelled = context.cancelBackground?.()
      const run = planned ? await loadRun(kinex, planned.root) : cancelled ? undefined : await loadRun(kinex).catch(() => undefined)
      if (!run) return output(cancelled ? `Cancelled ${STRATEGY}.` : `No ${STRATEGY} run is scheduled in this Kinex.`)
      const { root, config } = run
      const stopped = await alone(root, async () => {
        await writeJson(path.join(root, "stopped.json"), true)
        const jobs = await stopJobs(jobFolders(root))
        await recoverSimulators(trialsDir(root), config.command, true)
        return jobs
      })
      return output(`Stopped the ${STRATEGY} run ${root}${stopped.length ? `: ${stopped.join(", ")} ended and count as abandoned` : ""}. Resume with /${STRATEGY} continue.`)
    }
    default: {
      if (!first) throw new Error(`Usage: /${STRATEGY} ${usage}`)
      if (current()) throw new Error(`A ${STRATEGY} run is already scheduled; /${STRATEGY} stop ends it`)
      const relative = existsSync(path.join(directory, "plan.json")) ? `plans/${randomUUID()}/plan.json` : "plan.json"
      const file = path.join(directory, relative)
      return { kind: "workflow", prompt: PLAN.trim().replaceAll("$FILE", relative).replaceAll("$REQUEST", () => args.trim()),
        afterWrite: { file, run: ({ signal, approve, launchAgent }) => drivePlan(file, directory, kinex, signal, approve, launchAgent) } }
    }
  }
}
