import { Text } from "@earendil-works/pi-tui"
import { registerCommands } from "./commands.mjs"
import { registerTools } from "./tools.mjs"
import { footerIndicator } from "./ui/footer.ts"
import { formatElapsed, sessionTime, sessionTimeEntry } from "./session/session-time.ts"

// All access decisions live in Python. This is the Pi dialog for one pending request.
const dialog = (ctx, signal) => async (permission, subject) => {
  if (!ctx.hasUI) return false
  if (permission === "unregister") return ctx.ui.confirm("Unregister device", subject, { signal })
  const selected = await ctx.ui.select(
    "Kinex: " + permission + "\n" + JSON.stringify(subject),
    ["Allow once", "Allow for this session", "Deny"],
    { signal, blockedKind: "permission" },
  )
  return selected === "Allow for this session" ? "session" : selected === "Allow once"
}

export function integration(owner, client) {
  return async (pi) => {
    const request = (op, fields, signal, ctx) => client.request(op, fields, signal, ctx && dialog(ctx, signal))
    const catalog = await request("catalog", { reload: client.registered })
    client.registered = true
    let full = true
    let blocked
    const lifetime = new AbortController()
    const time = sessionTime((milliseconds) => pi.appendEntry(sessionTimeEntry, { milliseconds }))
    const footer = footerIndicator(() => formatElapsed(time.milliseconds))
    const view = { mode: catalog.mode, devices: catalog.devices, signal: lifetime.signal, show }
    const record = (state) => footer.recording(state?.status === "recording" ? state.id : undefined)
    let status
    function show(ctx, next = status) {
      if (view.signal.aborted || !next) return
      status = next
      view.devices = next.devices
      if (!ctx.hasUI) return
      ctx.ui.setStatus("kinex", "Kinex · " + status.loaded + "/" + view.devices.length + " devices · " + view.mode)
      record(status.recording)
    }
    const { reserved, syncCustom } = registerTools(pi, catalog, request, view)
    registerCommands(pi, owner, catalog, request, view)
    const notify = (ctx, message) => (ctx.hasUI ? ctx.ui.notify(message, "error") : console.error(message))
    const refresh = async (ctx, reset = false) => {
      try {
        const state = await request("context", { full: reset || full, reserved: [...reserved()] }, lifetime.signal)
        if (view.signal.aborted) return
        if (state.error) throw new Error(state.error)
        if (state.custom) syncCustom(state.custom)
        if (full) for (const warning of state.warnings) notify(ctx, warning)
        show(ctx, state)
        if (owner.failure === blocked) owner.failure = undefined
        blocked = undefined
        full = false
        if (state.content) return { customType: "kinex-context", display: false, content: state.content }
      } catch (error) {
        if (view.signal.aborted) return
        full = true
        owner.failure = blocked = error
        ctx.abort()
        notify(ctx, "Kinex context: " + error.message)
        throw error
      }
    }
    pi.on("session_start", async (_, ctx) => {
      const foreign = reserved()
      for (const name of catalog.custom) {
        if (foreign.has(name)) notify(ctx, "Kinex tool conflicts with Pi: " + name)
      }
      syncCustom(catalog.tools.filter((tool) => catalog.custom.includes(tool.name)))
      time.restore(ctx.sessionManager.getEntries())
      if (ctx.hasUI) {
        ctx.ui.setHeader((_tui, theme) => new Text(theme.fg("accent", "Kinex") + " · robotics coding agent", 1, 1))
        footer.bind(ctx)
        client.onRecording = (state) => {
          if (view.signal.aborted) return
          if (status) status.recording = state
          record(state)
          if (state.summary) ctx.ui.notify(state.summary, "warning")
          for (const [name, error] of Object.entries(state.capture_errors || {})) notify(ctx, name + ": " + error)
        }
        // The initial warmup may take seconds. Never block the prompt or /stop on it.
        show(ctx, await request("status"))
      }
    })
    pi.on("session_shutdown", async () => {
      lifetime.abort()
      time.stop()
      footer.clear()
    })
    pi.on("session_tree", () => {
      full = true
    })
    pi.on("before_agent_start", async (event, ctx) => {
      const message = await refresh(ctx)
      event.systemPromptOptions.sections.kinex = catalog.instructions
      return { message }
    })
    pi.on("turn_end", async (event, ctx) => {
      if (ctx.signal?.aborted || !event.toolResults?.length) return
      const message = await refresh(ctx)
      if (message && !ctx.signal?.aborted) pi.sendMessage(message, { triggerTurn: false })
    })
    // Keep Pi's native compaction. Only refresh live facts at the committed boundary.
    pi.on("session_before_compact", (event) => {
      if (event.reason !== "manual") time.startCompaction()
      footer.refresh(time.active)
    })
    const endCompact = () => {
      time.endCompaction()
      footer.refresh(time.active)
    }
    pi.on("session_compact_failed", endCompact)
    pi.on("session_compact", async (_, ctx) => {
      try {
        const message = await refresh(ctx, true)
        if (message) {
          owner.session.sessionManager.appendCustomMessageEntry(message.customType, message.content, false)
          owner.session.refreshContext()
        }
      } finally {
        endCompact()
      }
    })
    pi.on("context", (_, ctx) => {
      if (blocked) ctx.abort()
    })
    pi.on("agent_start", () => {
      time.start()
      footer.refresh(time.active)
    })
    pi.on("ui_prompt_start", () => {
      time.pause()
      footer.refresh(time.active)
    })
    pi.on("ui_prompt_end", () => {
      time.resume()
      footer.refresh(time.active)
    })
    pi.on("agent_settled", () => {
      time.stop()
      footer.refresh(false)
    })
    pi.on("tool_call", async (event, ctx) => {
      if (blocked && event.toolName !== "device_stop")
        return { block: true, terminate: true, reason: blocked.message }
      const name = { bash: "shell", write: "write", edit: "edit" }[event.toolName]
      if (!name) return
      try {
        await request("permission", { name, args: event.input }, ctx.signal, ctx)
      } catch (error) {
        ctx.abort()
        return { block: true, terminate: true, reason: error.message }
      }
    })
  }
}
