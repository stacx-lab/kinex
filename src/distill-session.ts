import { createCodingTools, createReadOnlyTools } from "@earendil-works/pi-coding-agent"
import { json } from "node:stream/consumers"
import { kinex } from "@kinex/self-improve/common/kinex"
import { runSession } from "@kinex/self-improve/common/session"
import type { ForegroundTurn } from "@kinex/self-improve/strategies/code-as-skill/distill"
import { check } from "@kinex/self-improve/strategies/code-as-skill/library"
import { CHECK } from "@kinex/self-improve/strategies/code-as-skill/names"

if (process.argv[2] === "__distill-tool") {
  const { name, args } = await json(process.stdin) as { name: string; args: unknown }
  const cwd = process.cwd()
  if (name === CHECK) {
    const problems = await check("library", process.argv[3])
    if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1 }
    else console.log(JSON.stringify({ content: [{ type: "text", text: "No problems." }], details: {} }))
  } else {
    const tool = [...createCodingTools(cwd), ...createReadOnlyTools(cwd)].find(tool => tool.name === name)
    if (!tool) throw new Error(`Unknown distillation tool: ${name}`)
    console.log(JSON.stringify(await tool.execute("distill", args)))
  }
} else {
  const { workspace, record, deadline, ...confinement } = JSON.parse(process.argv[3]!) as ForegroundTurn
  const abort = new AbortController()
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => abort.abort())
  kinex.piJob = true
  kinex.args = process.argv.slice(5)
  const prompt = `You are a distillation helper. Work from the practice records and shared library in this workspace. Leave your findings in notes/.\n\n${process.argv[4]}`
  const result = await runSession({ strategy: "code-as-skill", name: "helper", subagents: false, first: [] },
    workspace, record, prompt, deadline, { ...confinement, signal: abort.signal })
  process.exitCode = result.status === "done" ? 0 : result.exitCode || 1
}
