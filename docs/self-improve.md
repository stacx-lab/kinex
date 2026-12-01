# Self-improvement

Kinex practises simulated tasks with a self-improvement strategy, each a command
of its own:

- `/code-as-skill` practises tasks in rounds and distills its attempts into a
  library that installs as ordinary Kinex content: skills, `kinex.lib` modules,
  programs and a short brief, so that later workers, and tasks never practised,
  start from what earlier ones learned. A library adds nothing Kinex cannot
  already discover.
- `/code-as-policy` is a skeleton so far: it will practise one task over seeds and
  layouts until a program does it, and return that program.

Success counts show whether what a run made helps; they are not benchmark
results. The [self-improve README](../packages/self-improve/README.md) has the
commands, a run's files and its settings; this page keeps the contracts.

## Planning

Describe the tasks, training seeds, test seeds, maximum parallel tasks, trials per task per round,
new tasks per round, maximum rounds and distiller conversation policy. Kinex resolves the task IDs
with the simulator catalog and asks for missing choices together before writing plan.json. This
includes the simulator GPU pool (selected devices or the inherited environment) and the device
configuration (a named `--config` or the simulator default). Review the
file when prompted. Kinex starts the driver when you approve the saved plan. In the TUI the driver
runs in the background. Pi’s native Async agents widget automatically lists each practice worker (`kinex-worker`),
each distillation helper (`kinex-helper`) and each backtest (`kinex-backtest`).
Pi also receives activity updates when new assistant messages or tool results appear in a job’s
session transcript. If Pi observes no activity for its configured
interval it can show “needs attention”. The job continues until it finishes or reaches its deadline.
During practice and backtesting you can keep chatting. During distillation your messages go to the distiller. The final summary appears in the session.
Headless commands wait for the summary before exiting.
See the [plan format and commands](../packages/self-improve/README.md).

## Practice, distillation and backtesting

`newTasksPerRound` unlocks tasks in plan order. A number applies to every round. A list gives
one count per round. The first round after its last entry unlocks all remaining tasks. Each round includes every previously unlocked task
that has yet to pass backtesting. At most `parallel` tasks run at once. Within a task the worker
tries up to `trialsPerTask` episodes in sequence. Each judged practice attempt advances that task's
training seed cyclically. Each starts a fresh conversation and inherits the preceding attempt's
kept files within the same round. Practice success ends the row and queues the task for backtesting.
At admission, each training or test trial reserves the GPU with the fewest live Kinex trials
among the allowed devices. Concurrent runs on the same host sharing the Kinex data directory
count toward that total. Ties follow the pool order. A trial releases its slot after its simulator stops, even if Pi kills the worker.
The trial keeps the simulator run ID until cleanup succeeds. Stopping or continuing a run retries cleanup for abandoned simulators. The trial input and `/code-as-skill status` report the GPU. A single-device mask
pins the run. On a host without a mask or discoverable NVIDIA GPUs, trials use the simulator
environment unchanged.

A trial launches a stepped, early-stopping episode on its own ROS domain. In the TUI, the driver starts each trial through the main Pi session’s
`external-cli` subagent runner. The worker runs Kinex inside the trial sandbox with the trial’s
model settings, loads the devices, and obeys `trialTimeoutS`. The outer Pi timeout includes time
for setup and cleanup. Headless trials launch their worker through a private Pi session inside
the sandbox. Each trial writes its output to `record/output.log` and its conversation to
`record/session.jsonl`. The simulator judges the episode.

After practice finishes, the distiller receives the practice records and a copy of the current
library. In the TUI the main Pi session runs this turn with the distillation transcript and
sandboxed file and shell tools. It starts helpers through `subagent` and joins them with
`bg_wait`. Each helper receives its assignment and the shared distillation workspace. With `distillerSessions: "continue"` it
continues the latest normally completed distillation conversation. With `"fresh"` it starts anew.
`skill_check` previews the candidate’s validation results. `skill_publish` hands it to the
driver once all helpers have finished. The driver validates it, requests repairs if needed,
and publishes a passing candidate as a new immutable version. The TUI then restores the
main chat’s conversation and tools. The driver retries interrupted
distillation and stops if the round cannot publish.

Every task queued for backtesting runs once per test seed with the newly published version.
Each episode starts in a fresh workspace, without files or conversation from practice or other
test episodes. All test seeds must pass in the same round to retire the task. Backtest records
stay out of distillation. A failing task returns to practice next round. The final round includes
distillation and backtesting even if all practice trials succeeded. The run ends after every
planned task has passed or the round limit is reached.

## Run state and lifecycle

The driver uses the workspace's `.kinex/self-improve/code-as-skill/runs/<run>/`.
It snapshots each round's tasks and practice library in `waves/`. Trials record phase, task,
seed, round, library and simulator verdict. The simulator's error cause is retained.
Use `status` to inspect progress. An interrupted driver leaves detached jobs to finish.
Use `continue [run]` to continue from disk, or `stop` to also stop the jobs.

### Libraries

Versions `L0`, `L1`, … are published by renaming a complete staging folder and
are never edited; the newest is current. `payload/` ships and uses Kinex's folder
names (`skills/`, `tools/`, `lib/`, `programs/`, `brief.md`); `memory/` is the
distiller's and never ships. Code ships as `kinex.lib` modules in `lib/`, and
whole-task programs in `programs/`. A candidate publishes only when its session
ended normally and the check passes. The check guarantees that the library loads
and leaves Kinex's own intact: skill frontmatter and unique names, only `.ts` and
`.js` files in `tools/`, no `lib/` module named like a builtin `kinex.lib` module,
core's or one a composed package adds (it would replace that module for every
worker), and a brief of at most 15 lines and 2,000 characters. As rsi's gate
does, it also reads the code without running it: every Python file in `lib/` and
`programs/` compiles, a skill or the brief names nothing in a `lib/` module that
the module does not define, and every line of `memory/rows/*.jsonl` is a JSON
object. Whether a library is better is measured by the next wave.

`/code-as-skill install <version>` copies each payload folder into the
workspace's folder of the same name under `.kinex` and the brief to
`.kinex/self-improve/code-as-skill/brief.md`, replacing an installed brief. It
stops before copying when a name already exists. Trial workspaces are prepared
by the same copy, so a worker sees a library exactly as a user who installed it.
An installed brief is a context section of every session in that workspace;
installing or editing it never changes the stable prompt.

## Isolation and boundaries

Children run without permission prompts, and only in a sandbox built from an
empty root, bubblewrap's or where that cannot run a Docker container's, with its
own process, IPC and mount namespaces and no capabilities. A host where neither
can start one has its plans refused; there is no way to run a child without one.
A child can write only its workspace, its transcript and Kinex's agent folder
(credentials refresh there; settings and the commands a run's jobs are started
with stay read-only). A headless distiller also writes its record directory for
Pi’s helper artifacts. Foreground distillation tools mount the distillation workspace.
Each direct helper writes its own transcript under the round’s record directory. A child reads only
the system, Node, Kinex, the shared Python environment and Kinex's configuration.
The workspace the run belongs to, kinex-sim's command, files and processes, other
jobs, what the run has made and every verdict have no name inside, so a worker
can neither stop its simulator nor change its outcome: `kinex-sim launch`,
`setup`, `stop` and `judge` all run outside the sandbox. A
distiller's workspace has a Kinex folder of its own, so Kinex never takes the one
above it. A child shares the host's network, which DDS to a worker's simulator
and the model's API need, so other ROS domains and the internet stay reachable.
Its `/dev/shm` is its own, so DDS reaches the simulator over UDP. A child does not
take this process's `ROS_HOME` or `ROS_LOG_DIR`, which name host folders it does
not have: ROS keeps its logs in `~/.ros`, in the sandbox's own home.

The package reaches simulators only through the kinex-sim command, core only
through package exports. Standalone bundles pi-subagents for worker sessions and distiller delegation. Standalone composes the package by default and ships it
inside its archive, so its dependencies are peers; see
[installation and releases](distribution.md#releases-and-validation).

[Design index](README.md)
