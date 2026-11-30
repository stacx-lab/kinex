import type { Strategy } from "../../common/strategy.ts"

export const STRATEGY = "code-as-policy"

const NOT_YET = `/${STRATEGY} is not implemented yet`
const notYet = async (): Promise<never> => { throw new Error(NOT_YET) }

export const codeAsPolicy: Strategy = {
  name: STRATEGY,
  description: "Practise one simulated task over seeds and layouts until a program does it (not implemented yet)",
  arguments: "<task to practise> | status [run] | stop",
  toolNames: [],
  tools: () => [],
  plan: () => { throw new Error(NOT_YET) },
  status: notYet,
  jobFolders: () => [],
  jobs: {},
}
