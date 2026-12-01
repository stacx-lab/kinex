import type { KinexRuntime } from "@kinex/core"
import { ConfigPaths } from "@kinex/core/config/paths"
import type { KinexContribution } from "@kinex/core/integration"
import { toModelSchema } from "@kinex/core/tool/registry"
import { currentRole } from "./common/roles.ts"
import { execute, usage } from "./strategies/code-as-skill/index.ts"
import { installedBrief, versions } from "./strategies/code-as-skill/library.ts"
import { CHECK, PUBLISH, STRATEGY } from "./strategies/code-as-skill/names.ts"
import { loadRun } from "./strategies/code-as-skill/run.ts"
import { tools } from "./strategies/code-as-skill/tools.ts"

export const selfImproveToolNames = [CHECK, PUBLISH]
const roleTools = () => {
  const role = currentRole()
  return role?.strategy === STRATEGY ? tools(role.name) : []
}

export function selfImproveContribution(runtime: KinexRuntime): KinexContribution {
  let hadBrief = false
  const kinex = () => ConfigPaths.projectDir(runtime.directory)
  return {
    id: "self-improve",
    tools: {
      list: () => runtime.operation(async () => ({ tools: roleTools().map(toModelSchema), problems: [] as string[] })),
      call(name, input, call) {
        const def = roleTools().find(tool => tool.id === name)
        if (!def) throw new Error(`unknown self-improve tool "${name}"`)
        return runtime.tools.execute(def, input, { sessionID: call.sessionID, callID: call.callID, signal: call.abort, ask: call.ask, questions: call.questions })
      },
    },
    context: () => runtime.operation(async () => {
      const brief = await installedBrief(runtime.directory)
      const sections: Record<string, string> = {}
      if (brief || hadBrief) sections.brief = brief
      hadBrief = Boolean(brief)
      return { instructions: "", sections }
    }),
    commands: [{
      name: STRATEGY, description: "Practise simulated tasks and distill a library of skills and code", arguments: usage, kind: "workflow",
      async choices() {
        if (currentRole()) return []
        const run = await loadRun(await kinex()).catch(() => undefined)
        return ["status", "stop", "start --plan", "continue", ...run ? (await versions(run.root)).map(version => `install ${version}`) : []]
      },
      execute: (args, context) => runtime.operation(async () => {
        if (currentRole()) throw new Error(`/${STRATEGY} is not available inside a self-improvement session`)
        return execute(args, runtime.directory, await kinex(), context)
      }, context.signal),
    }, {
      name: "code-as-policy", description: "Practise one simulated task over seeds and layouts (not implemented yet)", arguments: "<task to practise>", kind: "workflow",
      async execute() { throw new Error("/code-as-policy is not implemented yet") },
    }],
  }
}
