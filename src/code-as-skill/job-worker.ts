import path from "node:path"
import { setupLibRoots } from "@kinex/setup"
import { createScope, inScope } from "@kinex/core/scope"
import { loadCampaign } from "./config.ts"
import { readJson } from "./files.ts"
import { campaignLayout, inputFile } from "./layout.ts"
import { principalJob, type PrincipalInput } from "./principal.ts"
import { trialJob, type TrialInput } from "./trial.ts"

// One job's own process, started detached by the driver (job.ts): a trial or a
// principal session in the job folder it is given. Its last line is its outcome.
const dir = path.resolve(process.argv[2]!)
const layout = campaignLayout(path.dirname(path.dirname(dir)))
const campaign = await loadCampaign(layout.config)
const input = (await readJson<TrialInput | PrincipalInput>(inputFile(dir)))!
const stopping = new AbortController()
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stopping.abort(new Error("The job was stopped")))
const work = () => input.kind === "trial" ? trialJob(campaign, layout, dir, input, stopping.signal) : principalJob(campaign, layout, dir, input, stopping.signal)
console.log(await inScope(createScope({ builtinLibRoots: setupLibRoots }), work)
  .catch((error: unknown) => stopping.signal.aborted ? "stopped, without a result" : `failed: ${error instanceof Error ? error.message : String(error)}`))
