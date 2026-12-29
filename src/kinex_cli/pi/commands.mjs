import { images } from "./client.mjs"
import { commandProgress } from "./ui/progress.ts"
import { commandRow } from "./ui/render.ts"

const heading = ({ name, args }) => "User ran /" + [name, args].filter(Boolean).join(" ") + ":\n"

export function registerCommands(pi, owner, catalog, request, view) {
  pi.registerCommand("mode", {
    description: "Set Kinex permissions: ask, auto, yolo",
    async handler(args, ctx) {
      const selected =
        args.trim() || (ctx.hasUI ? await ctx.ui.select("Kinex mode", ["ask", "auto", "yolo"]) : view.mode)
      if (selected) view.mode = await request("mode", { name: selected })
      view.show(ctx)
    },
  })
  pi.registerMessageRenderer("kinex", (message, options, theme) => {
    if (!message.details || typeof message.content !== "string") return
    const { name, args, ...result } = message.details
    return commandRow(
      { name, args, result: { ...result, text: message.content.slice(heading({ name, args }).length) } },
      theme,
      options,
    )
  })
  for (const [name, description] of Object.entries(catalog.commands)) {
    pi.registerCommand(name, {
      description,
      getArgumentCompletions(prefix) {
        if (!["load", "unload", "ping", "unregister", "stop"].includes(name)) return null
        const names = ["load", "unload", "ping"].includes(name) ? [...view.devices, "all"] : view.devices
        return names.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }))
      },
      async handler(raw, ctx) {
        const args = raw.trim()
        if (name === "stop" && !args) ctx.abort()
        const progress = commandProgress(ctx, name, args, (c) =>
          !view.signal.aborted && c.hasUI ? c.ui : undefined,
        )
        const signal = name === "stop" ? undefined : progress.signal
        const start = performance.now()
        let data,
          attached = []
        try {
          data = await request("command", { name, args }, signal, ctx)
          if (data.prompt) {
            await owner.session.sendUserMessage(data.prompt, { deliverAs: "followUp" })
            return
          }
          attached = await images(data.files, signal)
        } catch (error) {
          data = { text: error.message, isError: true }
        } finally {
          progress.end()
        }
        if (view.signal.aborted) return
        const details = {
          name,
          args,
          images: attached,
          isError: data.isError,
          durationMs: performance.now() - start,
        }
        pi.sendMessage(
          { customType: "kinex", content: heading(details) + data.text, details, display: true },
          { triggerTurn: false },
        )
        if (!ctx.hasUI) owner.report(data.text)
        if (data.isError) owner.failure = new Error(data.text)
        if (["load", "unload", "unregister", "record"].includes(name)) {
          view.show(ctx, await request("status"))
        }
      },
    })
  }
}
