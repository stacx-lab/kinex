import { Type, Unsafe } from "typebox"
import { images } from "./client.mjs"
import { toolRenderers } from "./ui/render.ts"

const choices = Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }))
const questions = Type.Array(
  Type.Object({
    header: Type.String(),
    question: Type.String(),
    options: choices,
    multiple: Type.Optional(Type.Boolean()),
  }),
)

export function registerTools(pi, catalog, request, view) {
  const registered = new Map()
  const hostTools = ["read", "write", "edit", "bash", "ls", "grep", "find", "question"]
  let active = new Set()

  // Pi retains registered definitions. Remove deleted tools from the active set
  // and guard their executors even if the host later reactivates an old name.
  function reserved() {
    const other = pi.getAllTools().map((t) => t.name).filter((name) => !registered.has(name))
    return new Set([...hostTools, ...other])
  }

  function syncCustom(definitions) {
    const foreign = reserved()
    const next = new Set()
    const added = []
    for (const tool of definitions) {
      if (foreign.has(tool.name)) continue
      next.add(tool.name)
      if (!active.has(tool.name)) added.push(tool.name)
      register(tool, true)
    }
    const removed = new Set([...active].filter((name) => !next.has(name)))
    active = next
    if (added.length || removed.size) {
      const keep = pi.getActiveTools().filter((name) => !removed.has(name))
      pi.setActiveTools([...new Set([...keep, ...added])])
    }
  }
  for (const tool of catalog.tools) {
    if (!catalog.custom.includes(tool.name)) register(tool, false)
  }
  function register(tool, custom) {
    const { name, description, inputSchema } = tool
    const fingerprint = JSON.stringify(tool)
    if (registered.get(name) === fingerprint) return
    pi.registerTool({
      name,
      label: name,
      description,
      parameters: Unsafe(inputSchema),
      executionMode: "sequential",
      ...toolRenderers(name),
      async execute(_id, args, signal, _update, ctx) {
        if (custom && !active.has(name)) throw new Error("Tool is no longer available: " + name)
        const abort = AbortSignal.any([signal, ctx.signal, view.signal].filter(Boolean))
        try {
          const result = await request("tool", { name, args }, abort, ctx)
          return {
            content: [{ type: "text", text: result.text }, ...(await images(result.files, abort))],
            details: { kinex: { isError: result.isError } },
          }
        } catch (error) {
          if (error.denied || error.cancelled) ctx.abort()
          throw error
        }
      },
    })
    registered.set(name, fingerprint)
  }
  pi.on("tool_result", (event) => {
    if (registered.has(event.toolName) && event.details?.kinex) return { isError: event.details.kinex.isError }
  })
  pi.registerTool({
    name: "question",
    label: "Question",
    description: "Ask the user for missing facts or choices.",
    parameters: Type.Object({ questions }),
    executionMode: "sequential",
    ...toolRenderers("question"),
    async execute(_id, { questions }, signal, _update, ctx) {
      const answers = {}
      for (const q of questions) {
        const labels = q.options.map((o) => o.label + (o.description ? " — " + o.description : ""))
        let answer
        if (view.mode === "yolo" || !ctx.hasUI) answer = view.mode === "yolo" ? catalog.yolo : catalog.unattended
        else if (q.multiple || !labels.length)
          answer = await ctx.ui.input(q.header + ": " + q.question + "\n" + labels.join("\n"), undefined, {
            signal,
          })
        else {
          const value = await ctx.ui.select(q.question, [...labels, "Write an answer"], { signal })
          answer =
            value === "Write an answer"
              ? await ctx.ui.input(q.question, undefined, { signal })
              : q.options[labels.indexOf(value)]?.label
        }
        if (answer === undefined) {
          ctx.abort()
          throw new Error("Question cancelled")
        }
        answers[q.question] = answer
      }
      return { content: [{ type: "text", text: JSON.stringify(answers) }], details: { answers } }
    },
  })
  return { reserved, syncCustom }
}
