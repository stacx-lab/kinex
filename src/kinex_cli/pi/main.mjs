import { initTheme, InteractiveMode, runPrintMode } from "@earendil-works/pi-coding-agent"
import { createApplication } from "./application.mjs"
import { selectSession } from "./session/sessions.ts"

async function main() {
  const options = JSON.parse(process.env.KINEX_STANDALONE)
  delete process.env.KINEX_STANDALONE
  options.cwd = process.cwd()
  options.report = (answer) =>
    console.log(options.mode === "json" ? JSON.stringify({ type: "kinex_result", answer }) : answer)
  if (options.resume) {
    options.session = await selectSession(options.cwd)
    if (!options.session) return
  }
  const message = process.argv[2] || undefined
  const app = await createApplication(options)
  const shutdown = () => {
    void app.host.session.abort()
  }
  process.on("SIGINT", shutdown)
  try {
    if (options.export) {
      initTheme(app.host.services.settingsManager.getTheme(), false)
      await app.host.session.bindExtensions({ mode: "print" })
      console.log(await app.host.session.exportToHtml(message))
    } else if (options.print) {
      process.exitCode = await runPrintMode(app.host, { mode: options.mode, initialMessage: message })
      if (app.owner.failure) throw app.owner.failure
    } else {
      await new InteractiveMode(app.host, { initialMessage: message }).run()
    }
  } finally {
    process.off("SIGINT", shutdown)
    await app.dispose()
  }
}
try {
  await main()
} catch (error) {
  console.error("Kinex:", error.message)
  process.exitCode = 1
}
