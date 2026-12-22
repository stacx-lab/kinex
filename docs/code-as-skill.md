# Self-improvement: `kinex code-as-skill`

`kinex code-as-skill run campaign.json` practises simulated tasks and distills
what the attempts teach into a library of skills and `kinex.lib` code that later
attempts start from. The command's process is the campaign's loop, rsi's H13
controller in code, with no model in it. It starts two kinds of children, both
stock headless Kinex sessions (`kinex run --yolo`) in a sandbox:

```
kinex code-as-skill run campaign.json   the driver
 ├─ trial t0042       one task, up to N episodes in order, until the first success
 └─ principal p0003   distills the records into the next version
      └─ helpers      pi-subagents `delegate`, loaded by the principal's workspace alone
```

No other Kinex session gains a tool, command or context from it.

[`kinex code-as-policy`](code-as-policy.md) is a campaign of the same kind, for one
task and one program.

The command is a Python program (Python 3.10 or later, standard library only):
`src/campaign/main.py` with its sibling modules, which hold what every
self-improvement campaign does, and `src/code-as-skill/` with what only this one
does, its loop's policy, its jobs, its library and its prompts. `kinex
code-as-skill` becomes the `python3` on `PATH`, and its children run Kinex on the
Node that `kinex` ran on; edits to it need no build. Building the
Kinex Python environment that trials share is core's work, so it stays in Kinex:
before each worker starts, the trial runs `kinex code-as-skill prepare-python
<workspace>`.

| Command | Effect |
| --- | --- |
| `kinex code-as-skill run <campaign.json>` | Run the campaign until it ends; run it again to continue it. |
| `kinex code-as-skill status` | Tasks solved, episodes, cost (what every session recorded, as Pi's `/session` counts it), versions and principals. |
| `kinex code-as-skill stop [--jobs]` | Stop the driver; with `--jobs`, its trials and principal too. |
| `kinex code-as-skill install <version> [--task <id>]` | Install a version into the workspace, as a trial ships it. |
| `kinex code-as-skill check <library> [--tasks <json>] [--python <dir>]` | The gate, as the controller runs it. |

## campaign.json

A campaign belongs to the Kinex workspace it runs in: the nearest folder with a
`.kinex`, as Kinex finds it, else the current one. Every command acts on that
workspace's campaign. `run` keeps a copy of the `campaign.json` it was given, so
running again with an edited one changes the campaign. Only `tasks`,
`worker.model` and `principal.model` are required.

| Field | Default | Meaning |
| --- | --- | --- |
| `tasks` | | kinex-sim task ids or task objects (see Tasks), all on one robot; batches open in this order |
| `library` | none | a published version's folder (another campaign's `libraries/V<n>`) to start from, payload and memory; versions go on from its number |
| `episodes.perTrial` | 3 | episodes a trial runs at most; it stops at its first success |
| `episodes.seeds` | `[0]` | starting states, for every task or as `{task: [...]}`: a task's episodes take them in order, each trial from where its earlier trials stopped, cyclically |
| `worker.model`, `.thinking`, `.timeoutS` | 3600 s | the workers' model and wall time per episode |
| `principal.model`, `.thinking`, `.hours`, `.helpers` | 2.5 h, 8 | the principal's model, session length and helpers at once |
| `principal.notice` | none | text every principal finds in its `NOTICE.md` |
| `sim.command` | `kinex-sim` | how kinex-sim is run: `NAME=value` words, then the program |
| `sim.launch` | `[]` | more `kinex-sim launch` options, one word each |
| `sim.gpus` | what nvidia-smi lists | CUDA devices the simulators share |
| `sim.rampS` | 45 | seconds between trial starts |
| `capacity` | one per GPU | trials at once |
| `policy.maxAttempts` | 1 | trials per task under one version |
| `policy.batches` | all at once | sizes of the first batches of tasks |
| `policy.backtest` | true | a solved task passes only once the next version, global library only, solves it in one episode (see below); false solves a task with its first practice success |
| `policy.maxEpisodes`, `.maxVersions`, `.deadline` | none | budgets: past one, nothing new starts |
| `policy.asynchronous` | omitted | [overlap trials with distillation](#asynchronous-scheduling) with `{}` or a set of thresholds |
| `policy.cycleS` | 30 | seconds between the loop's cycles |

```json
{"tasks": ["robodojo/stack-bowls", "robodojo/stack-blocks"],
 "worker": {"model": "openai-codex/gpt-6.2-astra", "thinking": "high", "timeoutS": 1200},
 "principal": {"model": "openai-codex/gpt-6.2-astra", "thinking": "xhigh", "hours": 2.5},
 "episodes": {"perTrial": 2, "seeds": [0, 1]}, "sim": {"gpus": ["2", "3"]},
 "policy": {"maxEpisodes": 300}}
```

## Tasks

A task is the campaign's unit: it opens in a batch, gets trials, is solved, backtested and counted on its own. A string
is a kinex-sim task id and the task's name; an object `{"name", "sim", "part"}` is a task launching kinex-sim task
`sim`, whose trials install `payload/tasks/<part>/`, shared by every task naming it. Both default to `name`.
`episodes.seeds` takes task names. Two tasks on starting states of their own of one kinex-sim
task, sharing its part:

```json
"tasks": [{"name": "stack-bowls-a", "sim": "robodojo/stack-bowls", "part": "robodojo/stack-bowls"},
          {"name": "stack-bowls-b", "sim": "robodojo/stack-bowls", "part": "robodojo/stack-bowls"}],
"episodes": {"seeds": {"stack-bowls-a": [12, 40, 7], "stack-bowls-b": [5, 61, 18]}}
```

## The loop

The default loop runs in rounds. [Asynchronous scheduling](#asynchronous-scheduling)
changes when trials and principals start.

Each cycle reads the campaign's files, decides and starts jobs. A task is solved
once it passed its backtest (below), or with `policy.backtest` false once any
practice trial of it succeeded. With `policy.batches` first trials open
in batches, in the order of `tasks` unless the principal wrote one in
`memory/schedule.json` (`next`), each batch once the library was distilled since
the last one opened; `hold` skips tasks the version that session wrote adds
nothing for (each session writes its own schedule). Every open, unsolved task
gets `maxAttempts` trials with the newest version, at most `capacity` at once,
one start every `sim.rampS` seconds, each simulator on the least occupied GPU.

A trial that leaves no verdict is not counted: its simulator or sandbox failed,
or its worker's conversation ended on a failed model call, such as a rate limit,
which says nothing of the task. Its task is tried again after a minute, then two,
twice at most in one run of the driver; running the campaign again retries
afresh, so a stop or an outage does not use a task up.

When every open task has reported under the newest version and no practice
trial runs or waits to start, a principal reads every scored trial. If its
session ends normally and its library passes the gate, the library is published
as the next version; a library the gate refuses gets two short repair turns in
the same conversation, and a failed session is retried twice. Past `maxEpisodes`, `maxVersions` or
`deadline` nothing new starts. The campaign ends when nothing runs and nothing
more can start: every task solved, a budget or the deadline reached, or stalled.
Running it again after raising a budget continues it.

With `library`, the first version is that library, under its own name, and the next is numbered on from it.

Unless `policy.backtest` is false, a task a practice trial solved is backtested with the next version: one trial labelled `back-V<n>`, one episode on the task's next starting state, which no trial of it has taken, with the version's global payload alone, as in an evaluation: no task part, so no task skill and no task lib. Its worker's whole prompt is kinex-eval task06's RoboDojo template (`backtest.txt`, a copy of `robodojo-native-instruction.md`) with the task's instruction and detailed instruction: it names no skill, so the worker loads the playbook only if it chooses to, as in that evaluation. Only a task whose backtest succeeded counts as solved; until then it gets no practice trials. A failed backtest reopens the task at once: it gets practice trials with the same version, and a later success is backtested with the version after. A principal waits for the backtests of its round, reads them with the practice trials, and is told the rule. The campaign ends when every task passed its backtest.

## Asynchronous scheduling

Set `policy.asynchronous` to `{}` to let trials continue while one principal distills.
The first principal starts after 10 scored trials and later ones after 20 new trials each.
With batches, 10 extra tasks open while the first principal works. To change these counts,
for example to split a first group of 40 tasks into two groups of 20, use this policy.

```json
{
  "policy": {
    "batches": [20, 80],
    "asynchronous": { "first": 20, "then": 20, "warmup": 20 }
  }
}
```

Here the first 20 tasks open at the start, another 20 when the first principal starts,
80 when it publishes, then the rest at the next publication. Set `warmup` to zero to
skip the extra group. Without `batches` all tasks open together.

Each campaign task name has at most one active trial across all versions, even
when `maxAttempts` exceeds one. Different names sharing a task part can run together.
A failed practice trial waits for a publication that included it before another
attempt. A success likewise waits for inclusion before its backtest. Practice and
backtests share the same slots. Each uses the latest published library at launch
and keeps it until it ends. A failed backtest reopens practice immediately. Without
backtests a practice success still solves the task immediately.

Both practice and backtests count toward the threshold. Each principal takes all
scored history available at launch, including late trials on older versions. Retries
keep that snapshot. The threshold counts trials absent from the last attempted input.
The records marked new are those absent from the published library's evidence.

If no trial runs or can start and no retry delay remains, the principal can distill
a smaller remainder. If only eligible backtests remain, the driver lets them finish
before deciding whether another version is needed. Once all tasks have opened,
the driver releases held tasks if the campaign would otherwise stop and trial
budget remains. At the version cap, eligible trials can still run. A practice
success outside the last publication's input stays unverified.

## Trials

Episode k of a trial is a fresh `kinex-sim launch` (stepped, early-stopping, its
own ROS domain) on its seed, exported into a fresh workspace, with a fresh
conversation that starts once the simulator has begun the episode. The version's
payload is installed as Kinex content (`.kinex/skills` and `.kinex/lib`, the
task's own part over them), and what the previous episode left carries over. The
prompt tells the worker to read the `playbook` skill, then its task's skill (named
as the task id's last part), before it acts, and to save no programs: reusable code
goes in `.kinex/lib/`. A worker ends its reply with a `## For the library` memo. The trial's record holds each episode's transcript and
verdict, the memos, and what the worker kept beyond what it was given.

## Principals

A principal works in its own folder: `runs/` (copies of the records, with
`INDEX.jsonl`, `TASKS.md` and `PROTOCOL.md`), `reference/` (Kinex's reference,
the `kinex` Python package, the robot workspace and `reference/check`, the
gate), `library/` (the newest version: `payload/` ships, `memory/` is the
principal's) and `notes/`. Its prompt is H13's distillation prior with Kinex's
folder names; it is told to leave `runs/` and `reference/` as they are, which are
its own copies.

Its helpers are pi-subagents' `delegate`, started as the `subagent` tool's
description and the `pi-subagents` skill say: the prompt adds only the agent,
how many may run at once and where they write. A headless Kinex waits for them,
and each result comes back to the principal as it finishes. pi-subagents reads
the configuration the campaign writes beside the workspace (`subagent/`) in place
of the user's: no helper's session is shared outside the campaign or runs on
another machine, and one call runs at most `principal.helpers` at once.

## The gate

`kinex code-as-skill check <library>` reads the library without loading or
running it. It reports, for the global payload and each task's part as a worker
would see them: anything but `skills/` and `lib/` (an evaluation installs only
these), a missing `skills/playbook/SKILL.md`, skill frontmatter, names that are
their folders' and unique (a task's skill may replace a global one), a `lib/`
module named like a builtin `kinex.lib` module (setup's included), Python that
does not parse, a skill naming what its `lib/` module does not define, a task part
or schedule entry for a task the campaign lacks
(with `--tasks`), and rows in `memory/rows/` that are not JSON objects.
Versions `V0`, `V1`, … are published by renaming a complete staging folder and
never change.

## Isolation

Children run only in a sandbox built from an empty root: bubblewrap's, or a
Docker container's where bubblewrap cannot run. A child sees the system, Node,
Python, Kinex, the campaign's shared Python environment with the interpreter it
links to (read-only, so a job builds it before its child starts) and Kinex's
configuration, and writes its workspace and record. Its Pi sessions and the
missions pi-subagents keeps for a principal's helpers are its own, empty when it
starts, so no session reads another's. kinex-sim runs outside, in
the trial's own process, so a worker can neither stop its simulator nor change
its verdict; a trial's lease names its running episode, which the driver stops
if the trial dies first.

The sandbox does not isolate everything:

- A child writes Kinex's agent folders, where it refreshes the credentials under
  the lock every Kinex process shares; it can also change the settings,
  extensions and skills there that later sessions load.
- A child inherits the driver's environment, and can read the credentials it
  uses.
- A child shares the host's network, which DDS and the model API need: the
  internet and other trials' ROS domains are reachable.

Start a driver from a shell without secrets you would not give the model.

## Installing a version

`kinex code-as-skill install V<n>` copies the version's `payload/` `skills/` and
`lib/` into the workspace's `.kinex/`, the way a trial receives them. With `--task <id>`, it also copies that task's own part over them;
without it, only the global payload is installed, as in an evaluation. A campaign does not evaluate its versions:
install one this way into a fresh workspace and run the evaluation there. Files of the
same name are replaced, and files that an earlier install left are kept. It names
the skills workers were told to read before acting.

## The campaign's files

Everything is in the workspace's `.kinex/code-as-skill/`:
- `campaign.json` (as the last `run` started) and `state.json`;
- `driver.log`;
- `driver.pid`, which the running driver holds locked;
- `curve.jsonl` (episodes against tasks solved);
- `libraries/V<n>/`, `trials/t<n>/`, `principals/p<n>/`;
- the shared `python/`.

Jobs are detached processes: a stopped driver leaves them running and
adopts them when run again; `stop --jobs` ends them too, and a stopped job leaves
no result. The driver removes the container of a job that was killed.
