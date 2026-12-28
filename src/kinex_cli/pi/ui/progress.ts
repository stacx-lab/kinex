import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Loader, matchesKey } from "@earendil-works/pi-tui"
import { commandRow } from "./render.ts"

/**
 * The UI of a ctx's session while that session lasts, and undefined once it is over or where there is none.
 * Pi rejects every use of a ctx after its session is replaced or reloaded, while a command goes on in the
 * runtime: whatever may run later than the handler that received the ctx reaches the UI through this.
 */
export type SessionUI = (ctx: ExtensionContext) => ExtensionContext["ui"] | undefined

/**
 * A user command while it runs: its pending row above the editor, and Escape to cancel it.
 * During an agent run Escape already ends the run, and the command with it.
 */
export function commandProgress(ctx: ExtensionContext, name: string, args: string, ui: SessionUI) {
  const cancel = new AbortController()
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, cancel.signal]) : cancel.signal
  if (!ctx.hasUI) return { signal, cancelled: () => false, end() {} }
  const started = Date.now()
  const hint = ctx.signal ? "" : " · esc to cancel"
  // A command that answers at once would only flash its row.
  const shown = setTimeout(() => ui(ctx)?.setWidget("kinex-command", (tui, theme) => {
    const label = () => `${Math.floor((Date.now() - started) / 1000)} s${hint}`
    const loader = new Loader(tui, text => theme.fg("accent", text), text => theme.fg("muted", text), label())
    loader.setPaddingX(0)
    const tick = setInterval(() => loader.setMessage(label()), 1000)
    return Object.assign(commandRow({ name, args }, theme, { expanded: false, outputPad: 1, status: loader }), {
      dispose() { clearInterval(tick); loader.stop() },
    })
  }), 150)
  const release = ctx.signal ? undefined : ctx.ui.onTerminalInput(data => {
    if (!matchesKey(data, "escape")) return undefined
    cancel.abort(new Error("Cancelled by the user"))
    return { consume: true }
  })
  return {
    signal,
    cancelled: () => cancel.signal.aborted,
    end() { clearTimeout(shown); release?.(); ui(ctx)?.setWidget("kinex-command", undefined) },
  }
}
