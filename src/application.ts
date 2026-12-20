import { createKinexSetup, setupContribution, setupLibRoots, setupSkillRoots, setupToolNames } from "@kinex/setup"
import path from "node:path"
import {
  createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices,
  ModelRuntime, SessionManager, resolveCliModel, type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent"
import { paths, sessionDirectory, settings } from "./settings.ts"
import { prepareAuthPath } from "./auth.ts"
import { resolveSession } from "./sessions.ts"
import { DuplexSession } from "./integration/duplex/session.ts"
import { modelJudge, type Judge } from "./integration/duplex/decision.ts"
import { RoboticsOwner } from "./integration/owner.ts"
import { createSubagents } from "./integration/subagent.ts"
import { kinexExtension } from "./integration/extension.ts"
import { createCompactionControl } from "./integration/compaction.ts"
import { defaultExtensionPaths } from "./integration/default-extensions.ts"
import type { Mode } from "./integration/interaction.ts"
import type { KinexRuntime } from "@kinex/core"
import { composeContributions, coreContribution, type KinexContribution } from "@kinex/core/integration"

export interface ApplicationComposition {
  builtinSkillRoots?: readonly string[]
  builtinLibRoots?: readonly string[]
  reservedToolNames?: readonly string[]
  contributions(runtime: KinexRuntime): readonly KinexContribution[]
}

const defaultComposition: ApplicationComposition = {
  builtinSkillRoots: setupSkillRoots, builtinLibRoots: setupLibRoots, reservedToolNames: setupToolNames,
  contributions: runtime => [coreContribution(runtime), setupContribution(createKinexSetup(runtime))],
}

export interface ApplicationOptions {
  cwd: string
  model?: string
  provider?: string
  thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"]
  mode?: Mode
  duplex?: boolean
  duplexModel?: string
  judge?: Judge
  enableRecording?: boolean
  continue?: boolean
  session?: string
  report?: (text: string) => void
  composition?: ApplicationComposition
}

export async function createApplication(options: ApplicationOptions) {
  const cwd = path.resolve(options.cwd)
  const storage = paths()
  if (options.duplexModel && (!options.duplex || options.judge))
    throw new Error("duplexModel requires Duplex mode and cannot be combined with a custom judge")
  if (options.provider && !options.model) throw new Error("--provider requires --model")
  const sessionPath = options.session ? await resolveSession(options.session, cwd) : undefined
  const authPath = await prepareAuthPath(storage.agent, storage.state)
  const { contributions, builtinSkillRoots = [], builtinLibRoots = [], reservedToolNames = [] } = options.composition ?? defaultComposition
  const owner = new RoboticsOwner(options.enableRecording ?? false, options.mode ?? "ask", {
    builtinSkillRoots: [...builtinSkillRoots],
    builtinLibRoots: [...builtinLibRoots],
    reservedToolNames: [...reservedToolNames],
  })
  const modelRuntime = await ModelRuntime.create({
    authPath, modelsPath: path.join(storage.agent, "models.json"),
    modelsStorePath: path.join(storage.state, "models-cache.json"), allowModelNetwork: false,
  })
  owner.subagents = createSubagents({
    modelRuntime, agentDir: storage.agent, file: path.join(storage.config, "subagent.json"),
    directory: () => owner.runtime?.directory ?? cwd, sessionModel: () => owner.model,
    usage: record => owner.appendUsage?.(record),
  })
  const judge = options.duplexModel ? modelJudge(modelRuntime, options.duplexModel,
    record => owner.appendUsage?.(record), options.report) : undefined
  const sessionDir = sessionDirectory(cwd)
  const manager = sessionPath ? SessionManager.open(sessionPath, sessionDir)
    : options.continue ? SessionManager.continueRecent(cwd, sessionDir) : SessionManager.create(cwd, sessionDir)
  try {
    const host = await createAgentSessionRuntime(async ({ cwd: directory, sessionManager, sessionStartEvent }) => {
      const core = await owner.enter(directory)
      const capabilities = composeContributions(contributions(core))
      const duplex = options.duplex ? new DuplexSession(capabilities.tools, core.devices, owner.interaction, judge ?? options.judge) : undefined
      const settingsManager = settings(directory)
      const compaction = await createCompactionControl()
      let submitWorkflow = async (_prompt: string): Promise<void> => { throw new Error("Session is not initialized") }
      let settle = async (): Promise<void> => {}
      const services = await createAgentSessionServices({
        cwd: directory, agentDir: storage.agent, modelRuntime, settingsManager,
        resourceLoaderOptions: {
          additionalExtensionPaths: defaultExtensionPaths(settingsManager),
          noExtensions: false, noSkills: false, noPromptTemplates: false, noThemes: false,
          systemPrompt: "", appendSystemPrompt: [],
          extensionFactories: [{ name: "kinex", factory: kinexExtension(owner, core, capabilities, options.report ?? (() => {}), {
            prompt: prompt => submitWorkflow(prompt), settle: () => settle(), compaction, duplex,
          }), hidden: true }],
        },
      })
      const errors = services.resourceLoader.getExtensions().errors
      if (errors.length) throw new Error(errors.map(error => `${error.path}: ${error.error}`).join("\n"))
      const settingsErrors = settingsManager.drainErrors()
      if (settingsErrors.length) throw new Error(settingsErrors.map(error => String(error.error)).join("\n"))
      const resolved = resolveCliModel({ cliProvider: options.provider, cliModel: options.model, cliThinking: options.thinkingLevel, modelRuntime })
      if (resolved.error) throw new Error(resolved.error)
      if (resolved.warning) console.error(`Kinex: ${resolved.warning}`)
      const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
        model: resolved.model, thinkingLevel: options.thinkingLevel ?? resolved.thinkingLevel })
      compaction.bind(result.session)
      duplex?.bind(result.session, () => {
        // Third-party vetos and rewrites need the complete arguments. The one built-in
        // tool_call hook checks shell and file tools only.
        const extensions = services.resourceLoader.getExtensions().extensions
        return !options.composition && extensions.every(ext => !ext.handlers.has("message_end")) &&
          extensions.reduce((count, ext) => count + (ext.handlers.get("tool_call")?.length ?? 0), 0) === 1
      })
      submitWorkflow = prompt => result.session.sendUserMessage(prompt, { deliverAs: "followUp" })
      settle = async () => { await result.session.abort(); await settingsManager.flush() }
      return { ...result, services, diagnostics: services.diagnostics }
    }, { cwd: manager.getCwd(), agentDir: storage.agent, sessionManager: manager })
    let disposed: Promise<void> | undefined
    return {
      host, owner,
      dispose(): Promise<void> {
        return disposed ??= (async () => {
          try { await host.session.abort(); await host.dispose() }
          finally { judge?.dispose(); await owner.dispose(); await host.services.settingsManager.flush() }
        })()
      },
    }
  } catch (error) { await owner.dispose(); throw error }
}
