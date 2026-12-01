import { readFile } from "node:fs/promises"
import { z } from "zod"

// campaign.json: what a campaign practises and its budgets. The loop's own
// policy is rsi's H13 and is not configured.
const count = z.number().int().positive()
const agent = { model: z.string().min(1), thinking: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional() }

export const Campaign = z.strictObject({
  /** kinex-sim task ids, all on one robot. */
  tasks: z.array(z.string().min(1)).min(1),
  /** A trial is up to `perTrial` episodes of a task; episode k starts from seeds[k], cyclically. */
  episodes: z.strictObject({ perTrial: count.default(3), seeds: z.array(z.number().int()).min(1).default([0]) }).prefault({}),
  worker: z.strictObject({ ...agent, timeoutS: count.default(3600) }),
  principal: z.strictObject({ ...agent, hours: z.number().positive().default(2.5), helpers: count.default(8) }),
  sim: z.strictObject({
    /** How kinex-sim is run: `NAME=value` words, then the program. */
    command: z.string().default("kinex-sim"),
    /** More `kinex-sim launch` options, one word each. */
    launch: z.array(z.string()).default([]),
    /** CUDA devices the simulators share; default: every GPU nvidia-smi lists. */
    gpus: z.array(z.string()).optional(),
    /** Seconds between trial starts: Isaac Sim's start is long and contended. */
    rampS: z.number().nonnegative().default(45),
  }).prefault({}),
  /** Trials at once; default: one per GPU, or one. */
  capacity: count.optional(),
  policy: z.strictObject({
    maxAttempts: count.default(1),
    /** Sizes of the first batches of tasks, in the order of `tasks` unless the principal orders them; the rest open after them. */
    batches: z.array(count).optional(),
    cycleS: z.number().positive().default(30),
    /** Episodes run by scored trials, evaluation included, after which no trial starts. */
    maxEpisodes: count.optional(),
    maxVersions: count.optional(),
    deadline: z.iso.datetime().optional(),
  }).prefault({}),
  /** Each version is also scored once on these tasks with its global library: what generalizes. */
  evaluation: z.strictObject({ tasks: z.array(z.string()).min(1), seeds: z.array(z.number().int()).min(1).optional() }).optional(),
})
export type Campaign = z.infer<typeof Campaign>

export async function loadCampaign(file: string): Promise<Campaign> {
  const parsed = Campaign.safeParse(JSON.parse(await readFile(file, "utf8")))
  if (!parsed.success) throw new Error(`${file}:\n${z.prettifyError(parsed.error)}`)
  return parsed.data
}
