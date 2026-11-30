import type { CommandResult, Def } from "@kinex/core"

export interface JobCall {
  root: string
  task?: string
  signal: AbortSignal
  /** Ends the job this many seconds (and an hour's slack) from now; called once the job is admitted. */
  within(seconds: number): void
}

/** A kind of job a strategy runs in a detached process: what main.ts does for it. */
export interface JobKind {
  /** What the job is called in what it says, such as "trial". */
  what: string
  /** Does the job and returns the line the session is told. A job it does not have to do throws Refused. */
  run(call: JobCall): Promise<string>
}

export interface Strategy {
  /** Its command, its folder under .kinex/self-improve/, and the prefix of its job agents. */
  name: string
  description: string
  /** What its command takes, for completion and its usage line. */
  arguments: string
  /** Every tool it may give a session, which the host reserves. */
  toolNames: readonly string[]
  /** The tools of its child in `role`, or without one of the user's session while it plans or schedules one of its runs. */
  tools(role?: string): Def[]
  /** `/<name> <request>`: the prompt the session plans a run with. The user approves the plan before anything exists. */
  plan(request: string, directory: string, kinex: string): Extract<CommandResult, { kind: "workflow" }>
  /** `/<name> status`: what the user reads of a run. */
  status(root: string): Promise<string>
  /** The folders its runs keep their jobs in, which `/<name> stop` ends. */
  jobFolders(root: string): string[]
  /** Its jobs by kind, as main.ts runs them. */
  jobs: Record<string, JobKind>
  /**
   * Its own subcommands beside status and stop: each takes the words after its name and returns what the user
   * reads. `signal` aborts when the command is interrupted.
   */
  subcommands?: Record<string, (words: string[], workspace: { directory: string; kinex: string; signal?: AbortSignal }) => Promise<string | Extract<CommandResult, { kind: "background" }>>>
  /** More completions after its command, given the workspace's newest run of it. */
  choices?(root: string | undefined): Promise<string[]>
  /** Context sections of every session in the workspace `directory`, such as an installed brief; an empty one is a removed one. */
  context?(directory: string): Promise<Record<string, string>>
}
