# @kinex/self-improve

Lets Kinex practise simulated robot tasks and learn from its own attempts, with a
self-improvement strategy, each a command of its own:

- `/code-as-skill` keeps what it learned as a library of ordinary Kinex skills,
  `kinex.lib` modules and programs, so that later workers, and tasks never
  practised, start from it. The rest of this page is about it, except where it says
  every strategy.
- `/code-as-policy` is a skeleton so far: it will practise one task over seeds and
  layouts until a program does it, and return that program.

Requires Node >=22.19, an
aligned `@kinex/core` version, a prepared
[kinex-sim](https://github.com/stacx-lab/kinex-sim), as for any simulated work,
the [pi-subagents](https://www.npmjs.com/package/pi-subagents) extension, which
standalone Kinex bundles, and, since workers and distillers run only in a
sandbox, either [bubblewrap](https://github.com/containers/bubblewrap) with
unprivileged user namespaces or Docker.

```text
/code-as-skill ten RoboCasa tasks about doors, three rounds    plan a run with the session, approve it, and it starts
/code-as-skill with the kinex-sim in ~/sim on GPU 1, the target split of RoboCasa, two rounds
                                                               how the simulator is run is part of the request
/code-as-skill robocasa/* six rounds, batches of 10, 20, 40    the request is read by the session, whatever its form
/code-as-skill status [run]                                    no model: jobs, solved tasks per version
/code-as-skill install L2 [run]                                no model: copy L2 into this workspace; another workspace's run by its folder
/code-as-skill resume [run]                                    schedule a run again from what is on disk
/code-as-skill stop                                            no model: end the run's jobs
```

One round is a wave of trials followed by one distillation. The command hands
the request to the session, which plans the run and has the user approve the
plan; after that code decides every step and the session only starts what it
names.

1. **Plan.** The session finds the tasks in kinex-sim's catalog with its own
   `tasks list` and proposes them with `skill_plan`: tasks, rounds, trials at a
   time and batches.
2. **Approval.** `skill_plan` shows the user the plan with how a trial is
   started, ended and judged, and waits. Approving makes the run; from `ask` mode
   it also moves Kinex to `auto`, because trials and distillations go on with
   nobody to approve their steps. `yolo` does not ask. Without a user (`kinex run`)
   a session in `auto` or `yolo` goes on and one in `ask` makes no run.
3. **Run.** `skill_next` reads the run's folder and gives the call that starts
   the next background sub-agents: the wave's trials together, as many at a time
   as the plan allows, or the wave's distillation. Each is a sub-agent of
   pi-subagents, so the conversation stays the user's while they work. When they
   have ended the session is told how, with each trial's verdict and where its
   record is, and calls `skill_next` again.

Or code schedules it, with no model in the loop: `/code-as-skill drive --plan
<file>` makes a run from a plan file (what `skill_plan` takes, as JSON, and
optionally `trialTimeoutS`, `distillTimeoutS` and `helpers`), checked as a plan
is, the command being the approval; `/code-as-skill drive [run]` schedules a run
that exists. It asks the scheduler for each step as `skill_next` does and starts
each job's process itself, detached, the command a sub-agent would run; the
scheduler admits every job as ever. It returns when the run has ended; each job's
line of how it ended goes to the run's `drive.log`. An interrupt or SIGTERM stops
the drive: it starts nothing more, and its jobs finish as when Kinex quits. Stop
it before `/code-as-skill stop`, or it starts the stopped jobs' tasks again.

| Role | Is | Package tools |
| --- | --- | --- |
| Scheduler | Code, `src/strategies/code-as-skill/scheduler.ts`: it decides the next step from the run's folder and admits the jobs that do it | none: it is not a model |
| Session | The user's session, which plans the run and starts the sub-agents of each step | `skill_plan` while it plans, `skill_next` while a run is scheduled |
| Worker | A headless child Kinex, one per trial, in a fresh rig workspace with one library version installed, sandboxed | none |
| Distiller | A headless child Kinex, one per distillation, in a session and a folder of its own, sandboxed | `skill_check` |

A wave gives every open task still unsolved one trial with the newest version;
they run as many at a time as the plan allows. With
batches, tasks open a batch a wave, in the order the last distiller asked for
(`schedule.json`). The wave is distilled before the next one opens. The run ends
when every task is solved, the rounds are done, or a round neither solved a task
nor published a version and no task is left to open. What fails is tried again
first: a trial that did not run (a setup problem, not a task failure) is started
again up to twice and its task then sits the wave out; a candidate that fails the
check gets up to two repair turns of the same distiller session; a distillation
whose session did not end normally is run again up to twice.

A **trial** is one episode of one task: `kinex-sim launch` (stepped, ending where the
simulator's evaluator ends an episode, `--early-stop`), `kinex-sim setup` of the same task and seed into the trial workspace
on the launched ROS domain, the library installed, one worker, then `kinex-sim stop`
and `kinex-sim judge`. The simulator's verdict decides; the worker's report never
counts. With the plan's `trialsPerWave`, a wave gives a task still unsolved up to
that many trials in a row, one after another until one succeeds; each after the
first starts with what the one before it kept beyond the library, in a fresh
conversation and a new episode. With the plan's `seeds`, the trials of a task take them in turn, one a
trial that ran, so that they start from different states; the distiller is told
that they differ, never which seed a trial had. A **distillation** gives the distiller every finished trial's record and the
newest library, and publishes its candidate as the next version when its session
ended normally and `skill_check` finds the candidate loadable, its Python
compiling and its skills naming only what its code defines. The distiller starts
sub-agents of its own with pi-subagents' `subagent` and `bg_wait`: the builtin
`delegate` alone, at the children's thinking level. A distiller continues the
conversation of the latest distillation whose session ended normally, so one
conversation runs through the run; `distillerSessions: "fresh"` starts each anew.
The distill prompts are rsi's distill-general prompts (a goal of general tools
and skills that also serve tasks and states nobody practised, and, with seeds,
nothing in them that holds for one state only; analysis by sub-agents the distiller assigns as it sees fit, not one per task) with the edits this design forces
(one episode per trial, waves, folder names, the check and sub-agents as tools,
task skills instead of task briefs, code as `kinex.lib` modules instead of a
skill's body).

## Jobs

A trial and a distillation are each one job: a process of its own, which opens
the job's folder once the scheduler has admitted it. `skill_next` gives the
call and the session makes it:

```js
// a wave: one workflow, a trial sub-agent for each task
subagent({ workflow: "<run folder>/wave.js", args: { run: "<run folder>", library: "L1", tasks: ["sim/a", "sim/b"] }, globalConcurrencyLimit: 2, async: true })
// its distillation
subagent({ agent: "code-as-skill-distill", task: "run=<run folder>" })
```

pi-subagents runs each command in the background, shows it, stops it on request
and tells the session when the call's sub-agents have ended.

- The call's arguments are what the session may choose: `library` is the version
  the wave's workers are given, the newest unless the session gives another
  published one. The tasks, how often one is tried and how many run at a time are
  the scheduler's: a trial sub-agent is told `run=<run folder> task=<task> library=<version>`
  (a folder with a space or a quote is written as a JSON string)
  and asks to be admitted, so a task that is not to be tried now is refused and a
  trial beyond the plan's number waits for one to end.

- The two agents are files in Kinex's agent folder (`agents/code-as-skill-trial.md`,
  `agents/code-as-skill-distill.md`). Each names this package's command,
  `dist/main.js code-as-skill trial` or `distill`, and nothing of a run: the call says the run, so Kinex processes
  that schedule different runs share the files. The files stay after a run.
- The run's `scheduler.json` keeps the Kinex and the model flags of the session that
  schedules it; the command starts workers and distillers as that Kinex.
- The command ends its job an hour after the run's limit for it (`trialTimeoutS`,
  or `distillTimeoutS` and its repair turns), as it does when it is stopped.
- The command opens its job while it alone holds the run's lock and claims it
  with its process id (`claim.json`), so a task started twice is tried once.
- What it prints is what the session is told: the trial's line as `status` shows
  it and the path of its record. While it works it writes a newline to standard
  error every 30 s: pi-subagents sees of an external command only its output, and
  takes one silent for a minute for a sub-agent that needs attention. Only a
  newline, because the standard error of a command that fails, trimmed, is the
  error the session is told.
- A job is a process of its own, so it goes on when the Kinex that started it
  quits. `/code-as-skill stop` ends the run's jobs from any Kinex.

## Files

A run belongs to the workspace it was planned in and keeps everything under
`.kinex/self-improve/code-as-skill/runs/<run>/` there, as every strategy's runs are
kept under `.kinex/self-improve/<strategy>/runs/`. Beside them,
`.kinex/self-improve/python/` is the Kinex Python environment the workspace's
children share, whichever strategy runs them, and a `.gitignore` keeps both out of
version control. Kinex discovery merges each ancestor's
`.kinex`, but workers and distillers run in a sandbox, where nothing of the
workspace above their own folder has a name. Not `kinex.json`: Kinex reads a
`kinex.json` in every folder above a workspace as configuration.

```text
config.json                 the request, tasks, rounds, parallel, batches, limits, the kinex-sim command
scheduler.json              the Kinex and model flags of the session (or drive) that schedules the run now
drive.log                   what each job a drive started printed: its one line of how it ended
wave.js                     the pi-subagents workflow that starts a wave's trials
waves/w001.json             a wave as it was opened: its library version and tasks
libraries/L0, L1, ...       published versions; never edited, the newest is current
  manifest.json             version, parent, the distillation it came from
  payload/                  what ships: skills/  tools/  lib/  programs/  brief.md
  memory/                   the distiller's notes for later distillations; never ships
trials/t001/
  input.json                wave, task, robot, library version, seed, the trial it follows in a row, limits
  claim.json                the process that does the trial
  workspace/                the rig export with the library installed
  record/                   prompt.md  session.jsonl  output.log  result.json
                            summary.md  history.md  history.json  images/   the transcript, in brief and in full
                            learned.md  learned/    what the worker kept beyond the library
distillations/d001/
  input.json                base version, trial ids, which of them are new, the distillation it continues
  workspace/                records/  reference/  library/ (the candidate)  notes/  schedule.json (the order of new tasks)
                            .pi/settings.json  pi-subagents' settings for its sub-agents: delegate alone
  record/                   prompt.md  session.jsonl (the distiller's own session)  output.log  result.json
                            continued.json  the distillation whose conversation it continues, and how many lines are that one's
                            session/<id>/  the sessions of the sub-agents it started
```

- A job is finished when its `record/result.json` exists. One without a result is
  running in the process that claimed it, or abandoned by a process that is gone. State is read by scanning these folders; no file is shared
  between running jobs.
- `payload/` uses Kinex's folder names, so installing is a copy into
  `.kinex/skills`, `.kinex/tools`, `.kinex/lib` and `.kinex/programs`; a `lib/`
  module named like a builtin `kinex.lib` module never ships. The brief goes to
  `.kinex/self-improve/code-as-skill/brief.md`, and this package's context gives an installed
  brief to every session in that workspace as a context section, so installing
  or editing it leaves the stable prompt unchanged. A published brief has at most
  15 lines and 2,000 characters. A trial workspace
  is prepared by the same copy, so a worker sees a library exactly as a user who
  installed it. Install stops on a name that already exists.
- `session.jsonl` is a Kinex session file, a worker's or a distiller's; `kinex --export` renders it.

## Limits

- One run is scheduled in a Kinex at a time, whichever strategy made it.
  `/code-as-skill stop` ends its jobs: workers and distillers are stopped and their
  simulators closed. Quitting Kinex does not: the jobs in flight finish and leave
  their results, and `resume` schedules the run again. A job left without a result
  is abandoned, its task is simply still unsolved, and its wave starts it again.
- The session schedules the run under its own permission mode, `auto` or `yolo`
  once the plan is approved. It is told of every job that ends, which takes a
  short turn of the conversation.
- Headless, `kinex run --auto "/code-as-skill drive --plan <file>"` schedules a run
  by code and returns when it has ended, however long its jobs take.
- Headless, `kinex run --auto "/code-as-skill ..."` returns when the run has ended;
  it waits half an hour for a job by default (pi-subagents' `timeoutMs`), so a
  long run is better scheduled from the terminal. Interrupted, it waits for its
  jobs; `/code-as-skill stop` from another Kinex ends them.
- Workers and distillers keep network access. The numbers show whether a library helps; they
  are not benchmark results.
- The check guarantees that a library loads and that its code compiles. Whether
  it is better is measured by the next wave: `status` shows successes per task and
  version.
- Trial workspaces link the workspace's shared Kinex Python environment,
  `.kinex/self-improve/python`, which trials prepare one at a time before any
  worker uses it, from the global configuration and the trial's own settings, as
  its worker reads them; workers only read it.
- A worker's instruction is the launched episode's task description, from
  `kinex-sim describe --domain-id N`: the instruction upstream's evaluator gives
  its policy, then any further text the simulator states. A simulator that gives
  none leaves the worker the task's name, which `status` reports. kinex-sim's
  commands do not report an episode's step limit, nor take one: a worker is told the number only after an earlier trial of its task was
  ended at it. Its task list
  does not report splits: the session selects tasks by simulator, robot or id.
- Trials run as many at a time as the plan says, but their workers start `startGapS`
  apart (10 s), whichever workspace their run belongs to: each loads a ROS process
  per device, and workers that load in the same moment run past the devices' ready
  limit. They take turns through a lock in Kinex's data folder.
- `config.json` can be edited while no job of the run is running: `seed` or `seeds`, `trialTimeoutS` (3600),
  `distillTimeoutS` (7200), `startGapS` (10), `rounds`, `parallel`, `batches`, `helpers` (10,
  how many of a distiller's sub-agents run at once), `trialsPerWave` (1), `distillerSessions` (`continue`, or `fresh`), `image`.
- A distiller's sub-agents are pi-subagents' builtin `delegate` alone because its folder's
  pi-subagents settings disable the other builtins. pi-subagents' agent management is
  still offered to it, so a distiller could enable one again in its own folder.
- How kinex-sim is run is part of the plan. The session works it out of the
  request and the user approves the lines with the plan: the command, with the
  environment it needs first as `NAME=value` words
  (`CUDA_VISIBLE_DEVICES=1 /sim/kinex-sim/.venv/bin/kinex-sim`, no quoting), more
  options for every `kinex-sim launch` (`--split target`) and a seed, or seeds that the trials of a task take in turn. The options
  are the same for every trial; `{record}` in one is the trial's own record
  folder, for what trials must not share (`--record {record}/video`). A `--config` given to launch is given to `setup` too. The execution mode,
  the early stop and the ROS domain are the method's and are refused. A request
  that says nothing runs `kinex-sim` on `PATH`. The run keeps them in `config.json` as `command`, `launch` and `seed` or `seeds`.
- Workers and distillers always run in a sandbox: bubblewrap where it can run,
  else a Docker container (`"image"`, default `ubuntu:24.04`, with the host's
  system folders bound over it). There is no way to run them without one: a plan
  is refused where neither can start a child, as Docker cannot where it may not
  read Node's, Kinex's or the configuration's folder, on a home folder its daemon
  has no access to. See [isolation](../../docs/self-improve.md#isolation-and-boundaries).

## Composition

```ts
import { coreContribution, composeContributions } from "@kinex/core/integration"
import { selfImproveContribution, selfImproveToolNames } from "@kinex/self-improve"

const capabilities = composeContributions([coreContribution(runtime), selfImproveContribution(runtime)])
```

Pass `selfImproveToolNames` as reserved tool names. The package asks three
things of its host, and standalone Kinex gives them:

- The pi-subagents extension, whose `subagent` tool starts a job in the
  background and whose notice tells the session when it has ended. Standalone
  keeps it closed until `unattended` is granted, and open from the start in a
  process started with `KINEX_SUBAGENTS=on`, as a distiller's is.
- The permission `unattended`, which a strategy's plan tool (`skill_plan`) asks
  for: the host shows the user the description and lets the session work without
  approvals once they agree.
- An entry point that runs a headless child the way standalone does:
  `src/common/session.ts` starts it with `run --yolo --session <file>`.

## Strategies

`src/common/` is what every strategy is built on, and imports no strategy; each
strategy is `src/strategies/<strategy>/` and imports only `common/` and itself
(`test/architecture.test.mjs` holds both).

| `src/common/` | Gives every strategy |
| --- | --- |
| `strategy.ts` | `Strategy`, what a strategy is to the package: command, tools, plan prompt, `status`, `resume`, job folders, jobs by kind |
| `run.ts`, `layout.ts` | runs under `.kinex/self-improve/<strategy>/runs/`, their common settings, job folders and JSON files |
| `schedule.ts`, `job.ts`, `lock.ts` | the one scheduled run, the run's lock, admission's `Refused`, live and abandoned jobs, stopping them |
| `agents.ts`, `heartbeat.ts` | the pi-subagents agents `<strategy>-<kind>` that run `main.js <strategy> <kind>`, and the job's newlines on standard error |
| `plan.ts` | the permission `unattended`, the kinex-sim command and launch options a plan tool takes, the task-id check |
| `sim.ts`, `episode.ts` | kinex-sim: tasks, launch, setup, describe, stop, judge; worker starts spaced, a verdict over a worker's exit |
| `roles.ts`, `session.ts`, `sandbox.ts`, `python.ts` | a child in its role, run in the sandbox with the workspace's shared Python |
| `transcript.ts` | a worker's transcript as summary.md, history.md, history.json and images/ |

A new strategy is a `Strategy` in `src/strategies/<strategy>/index.ts`, listed in
`src/strategies/index.ts`; the package then gives it its command, tools, job
agents and context sections. `src/strategies/code-as-policy/` is that skeleton,
and says what of `common/` it is to use.

## Development

`npm run test:self-improve` runs the package tests; at the repository root
`test/self-improve.test.mjs` drives runs through the real CLI with a
scripted model and a stand-in kinex-sim, and `test/self-improve-tui.test.mjs`
drives the approval, a run and a stop in a real terminal. Their workers and
distillers run in a real sandbox where one can start here; elsewhere the tests
put a stand-in bubblewrap first on `PATH` (`test/fixtures/sandbox/bwrap`), which
does not isolate. `test/sandbox.test.mjs` checks what a real sandbox hides.
