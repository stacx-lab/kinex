import { createKinexSetup, setupContribution, setupLibRoots, setupSkillRoots, setupToolNames } from "@kinex/setup"
import { currentRole } from "@kinex/self-improve/common/roles"
import { distillFileTools } from "./integration/distillation.ts"
import { selfImproveContribution, selfImproveToolNames } from "@kinex/self-improve"
import path from "node:path"
import {
  createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices,
  ModelRuntime, SessionManager, resolveCliModel, type AgentSession, type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent"
import { paths, sessionDirectory, settings } from "./settings.ts"
import { prepareAuthPath } from "./auth.ts"
import { resolveSession } from "./sessions.ts"
import { RoboticsOwner } from "./integration/owner.ts"
import { createSubagents } from "./integration/subagent.ts"
import { kinexExtension } from "./integration/extension.ts"
import { createCompactionControl } from "./integration/compaction.ts"
import { childSubagents, defaultExtensions, driverSubagents } from "./integration/default-extensions.ts"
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
  builtinSkillRoots: setupSkillRoots, builtinLibRoots: setupLibRoots, reservedToolNames: [...setupToolNames, ...selfImproveToolNames],
  contributions: runtime => [coreContribution(runtime), setupContribution(createKinexSetup(runtime)), selfImproveContribution(runtime)],
}

export interface ApplicationOptions {
  cwd: string
  model?: string
  provider?: string
  thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"]
  mode?: Mode
  interactive?: boolean
  enableRecording?: boolean
  continue?: boolean
  session?: string
  report?: (text: string) => void
  composition?: ApplicationComposition
}

export async function createApplication(options: ApplicationOptions) {
  const cwd = path.resolve(options.cwd)
  const storage = paths()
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
  const delegate = process.env.KINEX_SUBAGENTS === "on" || process.env.PI_SUBAGENT_CHILD === "1"
  owner.subagents = createSubagents({
    modelRuntime, agentDir: storage.agent,
    directory: () => owner.runtime?.directory ?? cwd, sessionModel: () => owner.model,
  })
  const sessionDir = sessionDirectory(cwd)
  const manager = sessionPath ? SessionManager.open(sessionPath, sessionDir)
    : options.continue ? SessionManager.continueRecent(cwd, sessionDir) : SessionManager.create(cwd, sessionDir)
  try {
    const host = await createAgentSessionRuntime(async ({ cwd: directory, sessionManager, sessionStartEvent }) => {
      const core = await owner.enter(directory)
      const capabilities = composeContributions(contributions(core))
      const settingsManager = settings(directory)
      const compaction = await createCompactionControl()
      let transcript = sessionManager
      const manager = new Proxy(sessionManager, {
        get(home, key) {
          // Pi routes native background completions by the foreground session file and ID.
          const target = key === "getSessionFile" || key === "getSessionId" ? home : transcript
          const value = Reflect.get(target, key)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
      let currentSession: AgentSession
      let submitWorkflow = async (_prompt: string): Promise<void> => { throw new Error("Session is not initialized") }
      let settle = async (): Promise<void> => {}
      const bundled = defaultExtensions(settingsManager)
      const services = await createAgentSessionServices({
        cwd: directory, agentDir: storage.agent, modelRuntime, settingsManager,
        resourceLoaderOptions: {
          additionalExtensionPaths: bundled.filter(extension => extension.name !== "pi-subagents").map(extension => extension.path),
          noExtensions: false, noSkills: false, noPromptTemplates: false, noThemes: false,
          systemPrompt: "", appendSystemPrompt: [],
          extensionFactories: [{ name: "kinex", factory: kinexExtension(owner, core, capabilities, options.report ?? (() => {}), {
            current: () => currentSession,
            transcript: file => { transcript = file ? SessionManager.open(file) : sessionManager; currentSession.refreshContext() },
            prompt: prompt => submitWorkflow(prompt), settle: () => settle(), compaction,
          }), hidden: true },
          ...((delegate || options.interactive) && bundled.some(extension => extension.name === "pi-subagents") ? [{ name: "pi-subagents", factory: delegate ? childSubagents : driverSubagents }] : [])],
        },
      })
      const errors = services.resourceLoader.getExtensions().errors
      if (errors.length) throw new Error(errors.map(error => `${error.path}: ${error.error}`).join("\n"))
      const settingsErrors = settingsManager.drainErrors()
      if (settingsErrors.length) throw new Error(settingsErrors.map(error => String(error.error)).join("\n"))
      const resolved = resolveCliModel({ cliProvider: options.provider, cliModel: options.model, cliThinking: options.thinkingLevel, modelRuntime })
      if (resolved.error) throw new Error(resolved.error)
      if (resolved.warning) console.error(`Kinex: ${resolved.warning}`)
      const result = await createAgentSessionFromServices({ services, sessionManager: manager, sessionStartEvent,
        tools: currentRole()?.name === "helper" ? distillFileTools : undefined,
        model: resolved.model, thinkingLevel: options.thinkingLevel ?? resolved.thinkingLevel })
      currentSession = result.session
      compaction.bind(result.session)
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
          finally { await owner.dispose(); await host.services.settingsManager.flush() }
        })()
      },
    }
  } catch (error) { await owner.dispose(); throw error }
}
