import { execFileSync } from "node:child_process"
import { constants } from "node:fs"
import { mkdtemp, open, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import type { EventBus } from "@earendil-works/pi-coding-agent"

type SpawnReply =
  | { success: true; data: { details: { asyncId: string; timeoutMs: number } } }
  | { success: false; error: { message: string } }
interface Completion {
  runId: string
  success: boolean
  summary: string
  results?: { externalProcess?: { exitCode: number | null } }[]
}

function next<T>(bus: EventBus, event: string) {
  return new Promise<T>(resolve => {
    const off = bus.on(event, value => { off(); resolve(value as T) })
  })
}

async function run(directory: string, deadline: number, args: string[]) {
  process.env.PI_CODING_AGENT_DIR = directory
  process.env.PI_SUBAGENTS_TEMP_ROOT = path.join(directory, "runs")
  process.env.PI_SUBAGENT_MAX_DEPTH = "1"
  const { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent")
  const { default: subagents } = await import("pi-subagents")
  const { registerAgentViaEvents } = await import("pi-subagents/agents")
  const bus = createEventBus()
  const settingsManager = SettingsManager.inMemory()
  const loader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, eventBus: bus, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [{ name: "pi-subagents", factory: pi => subagents({ ...pi,
      sendMessage: message => pi.sendMessage(message, { triggerTurn: false }),
    }) }] })
  await loader.reload()
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false })
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, resourceLoader: loader,
    settingsManager, modelRuntime, sessionManager: SessionManager.create(directory, directory) })
  // Stream Kinex output to the existing log, including before a timeout, past Pi’s bounded output tail.
  const fifo = path.join(directory, "output")
  execFileSync("mkfifo", [fifo])
  const writer = await open(fifo, constants.O_RDWR)
  const reader = await open(fifo, constants.O_RDONLY)
  const output = pipeline(reader.createReadStream(), process.stdout, { end: false })
  let runId: string | undefined
  let stopping = false
  const stop = () => {
    stopping = true
    if (runId) bus.emit("subagents:rpc:v1:request", { version: 1, requestId: crypto.randomUUID(), method: "stop", params: { id: runId } })
  }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  try {
    await session.bindExtensions({ mode: "print" })
    const agent = "kinex-worker"
    registerAgentViaEvents({ pi: { events: bus }, name: agent, definition: {
      description: "Run one Kinex trial", systemPrompt: "Execute the assigned trial.",
      runner: { type: "external-cli", command: "/bin/sh",
        args: ["-c", 'cd "$1" || exit 1; out=$2; shift 2; export PI_SUBAGENT_MAX_DEPTH=0; exec "$@" </dev/null >"$out" 2>&1', agent, process.cwd(), fifo, process.execPath, process.argv[1]!, ...args] },
    } })
    const requestId = crypto.randomUUID()
    const reply = next<SpawnReply>(bus, `subagents:rpc:v1:reply:${requestId}`)
    const completed = next<Completion>(bus, "subagent:async-complete")
    bus.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "spawn",
      params: { agent, task: "Run the trial.", cwd: directory, timeoutMs: Math.max(1, deadline - Date.now()) } })
    const launched = await reply
    if (!launched.success) throw new Error(launched.error.message)
    const { asyncId, timeoutMs } = launched.data.details
    runId = asyncId
    if (stopping) stop()
    console.error(`Pi worker ${asyncId} (timeoutMs=${timeoutMs})`)
    const result = await completed
    if (result.runId !== asyncId) throw new Error(`Unexpected Pi completion for ${result.runId}`)
    if (!result.success) console.error(result.summary)
    return result.success ? 0 : result.results?.[0]?.externalProcess?.exitCode || 1
  } finally {
    process.off("SIGTERM", stop)
    process.off("SIGINT", stop)
    await writer.close()
    await output
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })
    session.dispose()
  }
}

const directory = await mkdtemp(path.join(os.tmpdir(), "kinex-pi-worker-"))
try { process.exitCode = await run(directory, Number(process.argv[3]), process.argv.slice(4)) }
catch (error) { console.error(error); process.exitCode = 1 }
finally { await rm(directory, { recursive: true, force: true }) }
