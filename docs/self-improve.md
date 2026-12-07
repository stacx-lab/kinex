# Self-improvement

Kinex practises simulated tasks with a self-improvement strategy, each a command
of its own:

- `/code-as-skill` practises tasks in rounds and distills its attempts into a
  library that installs as ordinary Kinex content: skills, `kinex.lib` modules,
  programs and a short brief, so that later workers, and tasks never practised,
  start from what earlier ones learned. A library adds nothing Kinex cannot
  already discover.
- `/code-as-policy` practises one task over a few seeds until one program does
  it by itself, and returns that program.

Success counts show whether what a run made helps; they are not benchmark
results. The [self-improve README](../packages/self-improve/README.md) has the
commands, a run's files and its settings; this page keeps the contracts.

## Planning

Describe the tasks, training seeds, test seeds, maximum parallel tasks, trials per task per round,
new tasks per round, maximum rounds and distiller conversation policy. Kinex resolves the task IDs
with the simulator catalog, asks for missing choices and writes a workspace plan.json. Review the
file when prompted. Approval runs the driver with that plan.
See the [plan format and commands](../packages/self-improve/README.md).

## Practice, distillation and backtesting

Each round unlocks the next tasks in plan order and includes every previously unlocked task
that has yet to pass backtesting. At most `parallel` tasks run at once. Within a task the worker
tries up to `trialsPerWave` episodes in sequence. Each judged practice attempt advances that task's
training seed cyclically. Each starts a fresh conversation and inherits the preceding attempt's
kept files within the same round. Practice success ends the row and queues the task for backtesting.
A trial launches a stepped, early-stopping episode on its own ROS domain. The simulator judges it.

After practice finishes, the distiller receives the practice records and a copy of the current
library. It can delegate analysis inside its sandbox. With `distillerSessions: "continue"` it
continues the latest normally completed distillation conversation. With `"fresh"` it starts anew.
An accepted library is published as a new immutable version. The driver retries interrupted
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
Use `drive [run]` to continue from disk, or `stop` to also stop the jobs.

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

## code-as-policy

A run makes one program, `.kinex/programs/policy.py`, which `exec` runs by file
with no arguments from the start of a fresh episode. A candidate `C<n>` is such a
program with the `lib/`, `skills/` and `memos/` beside it, copied whole from what a
worker left and never edited; `C0` is what the workspace the run was planned in
already keeps. A worker that leaves the program and its code as they were makes
none, and a candidate whose program is missing or does not compile is kept and
never run.

The plan names one task, the seeds every program is run on, held-out seeds, the
rounds, the workers a round and the jobs at a time; a seed that is both is not
held out. The driver runs two kinds of job, each in a fresh episode in a sandbox:

- A practice is one worker, a headless Kinex with the round's base candidate
  installed, on one of the plan's seeds, taken in turn over slots and rounds. Its
  prompt is the task description `kinex-sim describe` gives, how programs are
  ranked, and that the episode cannot be started again; how the base did is in
  `.kinex/memos/evaluations.md`, with every collision's time and pair of bodies
  where the simulator records them.
- An evaluation is a headless Kinex sent one direct command,
  `/exec --timeout <evaluateTimeoutS> .kinex/programs/policy.py`; it calls no model.
  Its episode is judged by the simulator alone: its verdict, its reward and
  whatever else its episode record holds, kept as `measures`.

A round is its practices, then every new candidate's program on every seed. Every
candidate that can be run is run on every seed before the next round's workers
start from the best. An episode is passed when the task is done and the
simulator's `collisions` measure is 0 (a simulator that counts none leaves success
to decide); programs are ranked by passes, then successes, the simulator's
reward, fewer collisions and the mean world time of the successful episodes.
After the last round the best program is run on the held-out seeds, which chose
nothing. A practice or an evaluation that did not run is started again up to
twice; a round none of whose practices ran ends the run.

The run is kept under `.kinex/self-improve/code-as-policy/runs/<run>/`:
`candidates/`, `rounds/` (each round's base and each worker's seed),
`practices/`, `evaluations/` and `drive.log`. `install` copies the best
candidate, or the one named, into the workspace, replacing what has the same name.

## Isolation and boundaries

Children run without permission prompts, and only in a sandbox built from an
empty root, bubblewrap's or where that cannot run a Docker container's, with its
own process, IPC and mount namespaces and no capabilities. A host where neither
can start one has its plans refused; there is no way to run a child without one.
A child can write only its workspace, its transcript and Kinex's agent folder
(credentials refresh there; settings and the commands a run's jobs are started
with stay read-only); one that starts sub-agents, a distiller, writes its record
instead of its transcript, because pi-subagents keeps what its sub-agents leave
beside its session file, and its sub-agents run in its sandbox. A child reads only
the system, Node, Kinex, the shared Python environment and Kinex's configuration.
The workspace the run belongs to, kinex-sim's command, files and processes, other
jobs, what the run has made and every verdict have no name inside, so a worker
can neither stop its simulator nor change its outcome: `kinex-sim launch`,
`setup`, `stop` and `judge` all run outside, in the job's own process. A
distiller's workspace has a Kinex folder of its own, so Kinex never takes the one
above it. A child shares the host's network, which DDS to a worker's simulator
and the model's API need, so other ROS domains and the internet stay reachable.
Its `/dev/shm` is its own, so DDS reaches the simulator over UDP. A child does not
take this process's `ROS_HOME` or `ROS_LOG_DIR`, which name host folders it does
not have: ROS keeps its logs in `~/.ros`, in the sandbox's own home.

The package reaches simulators only through the kinex-sim command, core only
through package exports. Standalone bundles pi-subagents for distiller delegation. Standalone composes the package by default and ships it
inside its archive, so its dependencies are peers; see
[installation and releases](distribution.md#releases-and-validation).

[Design index](README.md)
