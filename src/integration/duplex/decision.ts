import { randomUUID } from "node:crypto"
import { cleanupSessionResources, type ImageContent, type TextContent } from "@earendil-works/pi-ai"
import { resolveCliModel, type ModelRuntime, type UsageRecord } from "@earendil-works/pi-coding-agent"
import CAMERA_PROMPT from "./camera-judge.txt"
import FORMAT from "./judge-format.txt"
import CHANGE from "./change.txt"
import EFFECT from "./effect.txt"
import USER_PROMPT from "./user-judge.txt"

const visualPrompt = [CHANGE, EFFECT, CAMERA_PROMPT].map(s => s.trim()).join("\n")

// Codes stay fixed when a decision is unavailable.
const choices = [
  { code: "0", value: "CONTINUE", description: "The plan remains valid. Continue all active work." },
  { code: "1", value: "INTERRUPT_GENERATION", description: "Stop writing and replan. All submitted complete statements, including queued actions, remain valid and should finish." },
  { code: "2", value: "INTERRUPT_EXEC", description: "A running or queued action is invalid. Interrupt Python, discard pending actions and stop any ongoing generation." },
] as const

export type Decision = typeof choices[number]["value"]
type Frames = Record<string, string>
export interface Snapshot {
  task: string
  source: string
  /** First and last line of the running top-level block */
  block?: [number, number]
  generating: boolean
  executing: boolean
  user?: string
  previous?: Frames
  current?: Frames
}
export type Judge = (snapshot: Snapshot, signal: AbortSignal) => Promise<Decision | undefined>

// An unresolved user correction takes precedence. A missed camera sample can wait for the next tick.
export function fallback(snapshot: Snapshot): Decision | undefined {
  if (snapshot.user === undefined) return undefined
  return snapshot.executing ? "INTERRUPT_EXEC" : "INTERRUPT_GENERATION"
}

function cameraContext({ task, source, block, executing }: Snapshot) {
  const goal = task.length > 500 ? task.slice(0, 320) + " ... " + task.slice(-180) : task
  const start = Math.max((block?.[0] ?? 1) - 1, 0)
  const pending = source.split("\n", start + 24).slice(start).join("\n").slice(0, 1450)
  const phase = executing ? "Active and pending Python" : "Generating a plan. No active execution. Draft Python"
  return `Task: ${goal}\n${phase}:\n${pending}`
}

function question({ previous, current, ...state }: Snapshot) {
  const visual = state.user === undefined
  const content: (TextContent | ImageContent)[] = [
    { type: "text", text: visual ? cameraContext(state) : JSON.stringify(state) },
  ]
  function image(label: string, data: string) {
    content.push({ type: "text", text: label }, { type: "image", mimeType: "image/jpeg", data })
  }

  if (visual) {
    // Compare only matching views. A first sample seeds the camera.
    for (const [name, before] of Object.entries(previous ?? {})) {
      const after = current?.[name]
      if (!after) continue
      image("BEFORE " + name, before)
      image("AFTER " + name, after)
    }
    if (content.length === 1) return
  } else {
    for (const [name, data] of Object.entries(previous ?? {})) image("Previous " + name, data)
    for (const [name, data] of Object.entries(current ?? {})) image("Current " + name, data)
  }
  const available = choices.filter(({ value }) => value === "CONTINUE" ||
    (value === "INTERRUPT_EXEC" ? state.executing : state.generating))
  return { visual, available, content }
}

/** A single completion using Pi's provider and credentials, without an agent session or tools. */
export function modelJudge(runtime: ModelRuntime, reference: string, usage: (record: UsageRecord) => void,
  report?: (message: string) => void) {
  const { model, error } = resolveCliModel({ cliModel: reference, modelRuntime: runtime })
  if (!model) throw new Error(error ?? `Unknown Duplex model ${reference}`)
  if (!model.input.includes("image")) throw new Error(`Duplex model ${reference} must support images`)
  if (!runtime.hasConfiguredAuth(model.provider)) throw new Error(`No credentials configured for ${model.provider}`)
  const sessionId = randomUUID()
  let warned = false
  const judge: Judge = async (snapshot, signal) => {
    const input = question(snapshot)
    if (!input) return "CONTINUE"
    const { visual, available, content } = input
    const labels = available.map(c => `${c.code} ${c.value} — ${c.description}`)
    const systemPrompt = [FORMAT.trim(), visual ? visualPrompt : USER_PROMPT.trim(), ...labels].join("\n")
    const reply = await runtime.completeSimple(model, {
      systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }],
    }, { signal, sessionId, maxRetries: 0, maxTokens: 128 })
    if (signal.aborted) return fallback(snapshot)
    usage({ kind: "duplex", provider: model.provider, model: model.id, usage: reply.usage })
    const text = reply.content.filter(c => c.type === "text").map(c => c.text).join("").trim()
    const choice = reply.stopReason === "stop" && available.find(c => c.code === text)
    if (!choice) {
      if (!warned) report?.(`Duplex model ${reference} failed. ${reply.errorMessage ?? "Expected one available decision."}`)
      warned = true
      return fallback(snapshot)
    }
    warned = false
    return choice.value
  }
  return Object.assign(judge, { dispose: () => cleanupSessionResources(sessionId) })
}

// Ask about a change and its effect on the remaining program in the same request.
const effects = [
  { value: "invalid", decision: "INTERRUPT_EXEC", description: "A running or queued action relies on a condition that no longer holds." },
  { value: "handled", decision: "CONTINUE", description: "The remaining code accounts for the change before it matters." },
  { value: "unrelated", decision: "CONTINUE", description: "No unexpected change affects the remaining work." },
  { value: "replan", decision: "INTERRUPT_GENERATION", description: "The plan being generated must change. Any submitted actions remain valid." },
] as const

type Answer = { type: string; name: string; choice?: string; confidence?: number; probability?: number }

export const luna: Judge = async (snapshot, signal) => {
  const input = question(snapshot)
  if (!input) return "CONTINUE"
  const key = process.env.OPENAI_API_KEY
  if (!key) return fallback(snapshot)
  const { visual, available, content } = input
  const impacts = visual ? effects.filter(effect => available.some(c => c.value === effect.decision)) : undefined
  const choice = {
    type: "choice", name: visual ? "effect" : "interruption",
    instructions: visual ? EFFECT.trim() : USER_PROMPT.trim(),
    choices: (impacts ?? available).map(({ value, description }) => ({ value, description })),
  }
  const questions = visual ? [{ type: "predicate", name: "change", instructions: CHANGE.trim() }, choice] : [choice]
  const response = await fetch("https://api.openai.com/v1/decisions", {
    method: "POST", signal,
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6-luna",
      input: [{ role: "user", content: content.map(c => c.type === "text"
        ? { type: "input_text", text: c.text }
        : { type: "input_image", image_url: "data:image/jpeg;base64," + c.data }) }],
      questions,
    }),
  })
  if (!response.ok) return fallback(snapshot)
  const data = await response.json() as { answers?: Answer[] } | null
  const answers = data?.answers
  if (!Array.isArray(answers)) return fallback(snapshot)
  if (impacts) {
    const probability = answers.find(a => a?.type === "predicate" && a.name === "change")?.probability
    const effect = answers.find(a => a?.type === "choice" && a.name === "effect")?.choice
    const option = impacts.find(o => o.value === effect)
    if (!option || probability === undefined || !Number.isFinite(probability) || probability < 0 || probability > 1) return
    return probability >= 0.75 ? option.decision : "CONTINUE"
  }
  const answer = answers[0]
  if (answer?.type !== "choice" || answer.name !== "interruption" ||
    answer.confidence === undefined || !Number.isFinite(answer.confidence) || answer.confidence < 0.8) return fallback(snapshot)
  return available.find(option => option.value === answer.choice)?.value ?? fallback(snapshot)
}
