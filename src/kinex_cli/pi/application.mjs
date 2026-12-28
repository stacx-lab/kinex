import { existsSync } from "node:fs"
import path from "node:path"
import {
  createAgentSessionRuntime,
  createAgentSessionServices,
  createAgentSessionFromServices,
  ModelRuntime,
  SessionManager,
  resolveCliModel,
} from "@earendil-works/pi-coding-agent"
import { paths, sessionDirectory, settings } from "./session/settings.ts"
import { resolveSession } from "./session/sessions.ts"
import { defaultExtensionPaths } from "./default-extensions.ts"
import { integration } from "./extension.mjs"
import { connect } from "./client.mjs"
import { toolRenderers } from "./ui/render.ts"

// Also used by the evaluation harness. There is only one SDK session per application.
export async function createApplication(options) {
  options = { auto: false, yolo: false, recording: false, allow: [], record: [], evidence: null, ...options }
  const cwd = path.resolve(options.cwd)
  const storage = paths()
  const auth = path.join(storage.agent, "auth.json")
  const authPath =
    process.env.KINEX_AUTH_JSON_PATH ||
    (process.env.PI_CODING_AGENT_DIR || existsSync(auth) ? auth : path.join(storage.state, "auth.json"))
  const sessionDir = sessionDirectory(cwd)
  const reference = options.export || options.session
  const sessionPath =
    reference && !options.export && path.isAbsolute(reference) && reference.endsWith(".jsonl")
      ? reference
      : reference
        ? await resolveSession(reference, cwd)
        : undefined
  const manager = sessionPath
    ? SessionManager.open(sessionPath, sessionDir, options.export ? cwd : undefined)
    : options.cont
      ? SessionManager.continueRecent(cwd, sessionDir)
      : SessionManager.create(cwd, sessionDir)
  const modelRuntime = await ModelRuntime.create({
    authPath,
    modelsPath: path.join(storage.agent, "models.json"),
    modelsStorePath: path.join(storage.state, "models-cache.json"),
    allowModelNetwork: false,
  })
  const owner = { report: options.report || (() => {}) }
  let client
  // One model runtime spans session switches. Only the application retires it.
  const close = () => Promise.all([client?.close(), modelRuntime.dispose()])
  try {
    const host = await createAgentSessionRuntime(
      async ({ cwd: directory, sessionManager, sessionStartEvent }) => {
        const entries = sessionManager.getEntries()
        if (
          !options.export &&
          entries.some((e) => e.message?.role === "toolResult" && e.message.toolName?.startsWith("mcp__kinex__"))
        ) {
          throw new Error("This session used Pi MCP tools. Export it or resume with the original client.")
        }
        if (!options.export && client?.cwd !== directory) {
          await client?.close()
          client = connect(directory, options)
        }
        const settingsManager = settings(directory)
        const factory = options.export
          ? (pi) => {
              const names = new Set(entries.filter((e) => e.message?.details?.kinex).map((e) => e.message.toolName))
              pi.registerToolRenderer((name, next) => (names.has(name) ? toolRenderers(name) : next()))
            }
          : integration(owner, client)
        const services = await createAgentSessionServices({
          cwd: directory,
          agentDir: storage.agent,
          modelRuntime,
          settingsManager,
          resourceLoaderOptions: {
            additionalExtensionPaths: options.export ? [] : defaultExtensionPaths(settingsManager),
            noExtensions: !!options.export,
            noSkills: !!options.export,
            noPromptTemplates: !!options.export,
            systemPrompt: "",
            appendSystemPrompt: [],
            extensionFactories: [{ name: "kinex", factory, hidden: true }],
          },
        })
        const errors = [...services.resourceLoader.getExtensions().errors, ...settingsManager.drainErrors()]
        if (errors.length) throw new Error(errors.map((e) => e.error).join("\n"))
        const resolved = resolveCliModel({
          cliProvider: options.provider,
          cliModel: options.model,
          cliThinking: options.thinking,
          modelRuntime,
        })
        if (resolved.error) throw new Error(resolved.error)
        const result = await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          model: resolved.model,
          thinkingLevel: options.thinking ?? resolved.thinkingLevel,
        })
        owner.session = result.session
        return { ...result, services, diagnostics: services.diagnostics }
      },
      { cwd: manager.getCwd(), agentDir: storage.agent, sessionManager: manager },
    )
    let disposed
    return {
      host,
      owner,
      dispose() {
        return (disposed ??= (async () => {
          try {
            await host.dispose()
          } finally {
            await Promise.all([close(), host.services.settingsManager.flush()])
          }
        })())
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
