# Self-improvement: `kinex code-as-policy`

Set `worker.host` to select the agent that improves the program. Evaluation
runs the saved program directly without a model. See
[campaign environments](distribution.md#campaign-environments).

`kinex code-as-policy run campaign.json` practises one simulated task over the
episodes of a few seeds until one program does it by itself:
`.kinex/programs/policy.py`, which `exec` runs from the start of a fresh episode.
The driver starts sandboxed trials with `kinex run --auto` and evaluations
with `kinex exec`.

```
kinex code-as-policy run campaign.json   the driver
 ├─ trial t0003        one worker improving the round's base program in one episode
 └─ evaluation e0007   one program run by itself in one episode of one seed; no model
```

It is a campaign as [`kinex code-as-skill`](code-as-skill.md) is, and shares
that command's implementation (`src/campaign/`): the driver and its lock, jobs
that outlive it, the sandbox and [what it does not isolate](code-as-skill.md#isolation),
the simulator seam with its leases, capacity, ramp and GPUs, and the retry of a
job that left no verdict. `src/code-as-policy/` holds only what this campaign
alone does: its rounds, its two jobs, its programs and how they are ranked, and
its worker's prompt. No other Kinex session gains a tool, command or context
from it.

| Command | Effect |
| --- | --- |
| `kinex code-as-policy run <campaign.json>` | Run the campaign until it ends; run it again to continue it. |
| `kinex code-as-policy status` | The programs in rank with their episodes, the trials, and the cost. |
| `kinex code-as-policy stop [--jobs]` | Stop the driver; with `--jobs`, its trials and evaluations too. |
| `kinex code-as-policy install P<n>` | Install a program into the workspace, as a worker starts from it. |

## campaign.json

A campaign belongs to the Kinex workspace it runs in, as a code-as-skill
campaign does, and `run` keeps a copy of the `campaign.json` it was given. Only
`task` and `worker.model` are required.

| Field | Default | Meaning |
| --- | --- | --- |
| `task` | | the one kinex-sim task id |
| `episodes.seeds` | `[0, 1, 2]` | every program is run by itself on each; a round's workers practise on them in turn |
| `episodes.holdout` | `[]` | seeds no worker practises on and no program is chosen by: the best program is run on them at the end. A seed that is also in `seeds` is not held out |
| `worker.host` | `pi` | `pi`, `codex`, `claude` or `antigravity` |
| `worker.model`, `.thinking`, `.timeoutS` | 3600 s | the workers' model and wall time per trial |
| `program.timeoutS` | 1800 | the wall time a program has when it is run by itself |
| `sim.command`, `.launch`, `.gpus`, `.rampS` | as code-as-skill | how kinex-sim is run, and on which GPUs |
| `capacity` | one per GPU | episodes at once, trials and evaluations together |
| `policy.rounds` | 2 | rounds |
| `policy.workers` | 2 | trials a round |
| `policy.cycleS` | 30 | seconds between the loop's cycles |

```json
{"task": "robodojo/stack-bowls",
 "worker": {"model": "openai-codex/gpt-6.2-astra", "thinking": "high", "timeoutS": 2400},
 "episodes": {"seeds": [0, 1, 2], "holdout": [7, 8]}, "sim": {"gpus": ["2", "3"]},
 "policy": {"rounds": 3, "workers": 2}}
```

## Programs

A program is a version `P<n>`: what one worker left, kept whole. Its `payload/`
holds `programs/` with `policy.py`, the `kinex.lib` modules in `lib/`, and
`skills/` and `memos/`, in Kinex's own folder names. `P0` is what the campaign's
workspace kept in those folders when the campaign began: its program, if it has
one, or nothing. Workers copy and check programs in parallel, then take turns
assigning a version number and renaming the complete folder into place.
A published version never changes. Each version after `P0` names the program its worker started from and the trial
that made it. A version without `programs/policy.py`, or whose Python does not
compile, says so in its manifest and is never run.

## The loop

Each cycle reads the campaign's files, decides and starts jobs, at most
`capacity` at once, one start every `sim.rampS` seconds, each simulator on the
least occupied GPU.

- **A round** is `policy.workers` trials. Each is one worker in one fresh
  episode, with the round's base program installed and a note of how that
  program did (`.kinex/memos/evaluations.md`: every seed's verdict, with each
  collision's time and pair of bodies). If the worker leaves a program or
  `lib/` code that is not the base's, what it leaves is the next version.
- **Every program that can be run is run by itself on every seed**, as soon as
  it exists: an evaluation installs it in a fresh workspace of a fresh episode
  and sends the child Kinex `kinex exec --timeout <program.timeoutS>
  .kinex/programs/policy.py`. No model is called, and the simulator's verdict is
  the result.
- **The next round** opens once the round's trials have ended and every program
  has been run. Its base is the best program so far, or the newest while none
  has been run.
- **After the last round** the best program is run on the held-out seeds, and
  the campaign ends.

Programs are ranked by what the simulator said of their episodes, each seed by
its latest judged one: the episodes they pass (the task done without a
collision, where the simulator counts collisions), then those they succeed in,
then the simulator's mean reward, then fewer collisions, and last the mean world
time of the successful episodes. Of two equal programs the earlier one is the
better.

A job that leaves no verdict is not counted, and is tried again as a
code-as-skill trial is: after a minute, then two, twice at most in one run of
the driver. A round none of whose trials left a verdict ends the campaign as
stalled; running it again retries.

## Installing a program

`kinex code-as-policy install P<n>` copies the program's `payload/` into the
workspace's `.kinex/`: `programs/`, `lib/`, `skills/` and `memos/`. Files of the
same name are replaced. Run it with `kinex exec .kinex/programs/policy.py`, or
`kinex exec --timeout 1800 .kinex/programs/policy.py` from a shell.
`status` names the best program.

## The campaign's files

Everything is in the workspace's `.kinex/code-as-policy/`:
- `campaign.json` (as the last `run` started) and `state.json` (the rounds, each
  with its base and its workers' seeds);
- `driver.log` and `driver.pid`, which the running driver holds locked;
- `programs/P<n>/`, `trials/t<n>/`, `evaluations/e<n>/`, each job with its one
  episode in `e1/` (workspace, prompt, session, output, verdict and transcript);
- the shared `python/`.
