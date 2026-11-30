import { z } from "zod"
import { define, type Def } from "@kinex/core"
import { homeOf, pythonDir, runOf } from "../../common/layout.ts"
import { candidateDir } from "./distill.ts"
import { check } from "./library.ts"
import { CHECK, PUBLISH } from "./names.ts"
import { DISTILLER } from "./roles.ts"

const checkTool = define(CHECK, {
  description: "The gate: loads library/payload the way Kinex would and returns what does not load, a lib module named like a builtin kinex.lib module, Python in lib/ or programs/ that does not compile, a skill or the brief naming something a lib module does not define, a row in memory/rows that is not a JSON object, and a brief.md longer than 15 lines or 2,000 characters. A library with problems is not published.",
  parameters: z.strictObject({}),
  execute: async (_args, ctx) => {
    // A distiller works in its distillation's workspace, inside the run whose trials' Python compiles its code.
    const problems = await check(candidateDir(ctx.directory), pythonDir(homeOf(runOf(ctx.directory))))
    return { title: problems.length ? `${problems.length} problems` : "No problems", output: problems.join("\n") || "No problems: the library may ship.", isError: problems.length > 0 }
  },
})

const publishTool = define(PUBLISH, {
  description: "Submit the finished candidate to the driver for validation and publication.",
  parameters: z.strictObject({}),
  execute: async () => ({ title: "Candidate submitted", output: "Candidate submitted for publication." }),
})

export function tools(role?: string): Def[] {
  return role === DISTILLER.name ? [checkTool, publishTool] : []
}
