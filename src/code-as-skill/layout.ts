import path from "node:path"

// A campaign keeps everything in the folder of its campaign.json:
//   state.json  driver.log  driver.pid (its one driver)  curve.jsonl
//   libraries/V<n>/   published versions, never edited
//   trials/t<n>/      input.json claim.json result.json job.log, e<k>/ per episode, record/
//   principals/p<n>/  input.json claim.json result.json job.log, workspace/, record/
//   python/           the Kinex Python environment every child shares
export function campaignLayout(directory: string) {
  const dir = path.resolve(directory)
  const at = (name: string) => path.join(dir, name)
  return {
    dir, config: at("campaign.json"), state: at("state.json"), log: at("driver.log"), curve: at("curve.jsonl"), pid: at("driver.pid"),
    libraries: at("libraries"), trials: at("trials"), principals: at("principals"), python: at("python"),
  }
}
export type CampaignLayout = ReturnType<typeof campaignLayout>

export const inputFile = (job: string) => path.join(job, "input.json")
export const claimFile = (job: string) => path.join(job, "claim.json")
export const resultFile = (job: string) => path.join(job, "result.json")
export const jobLog = (job: string) => path.join(job, "job.log")
export const simulatorFile = (job: string) => path.join(job, "simulator.json")
export const recordDir = (job: string) => path.join(job, "record")
export const workspaceDir = (job: string) => path.join(job, "workspace")
export const episodeDir = (trial: string, k: number) => path.join(trial, `e${k}`)
export const promptFile = (record: string) => path.join(record, "prompt.md")
export const sessionFile = (record: string) => path.join(record, "session.jsonl")
export const outputFile = (record: string) => path.join(record, "output.log")
