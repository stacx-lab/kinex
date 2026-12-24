# Continual practice with one notebook: `kinex code-as-notebook`

`kinex code-as-notebook run campaign.json` learns many simulated tasks one after
another, one episode each. After each episode the same agent, going on in that
episode's conversation, is told the official result and may edit one notebook:
a folder of notes, code and data that every later episode starts with. It is the
continual practice of AMP1+ ([paper](https://arxiv.org/abs/2611.09892),
[code](https://github.com/apple-aiml-research/ml-amp), `amp practice continual`)
with Kinex as the agent and kinex-sim as the benchmark, made to compare its way
of learning with [`kinex code-as-skill`](code-as-skill.md).

```
kinex code-as-notebook run campaign.json   the driver
 ├─ trial t0003     one task, one episode, with the newest notebook
 └─ debrief d0003   the same agent and conversation, no robot: edits the notebook
```

It is a campaign as code-as-skill is, and shares that command's implementation
(`src/campaign/`): the driver and its lock, jobs that outlive it, the sandbox and
[what it does not isolate](code-as-skill.md#isolation), the simulator seam, and the
retry of a job that left no verdict. `src/code-as-notebook/` holds only what this
campaign alone does. AMP's rules and prompts are in files of their own, `amp.py`,
`pointer.txt` and `debrief.txt`. No other Kinex session gains a tool, command or
context from it.

| Command | Effect |
| --- | --- |
| `kinex code-as-notebook run <campaign.json>` | Run the campaign until it ends; run it again to continue it. |
| `kinex code-as-notebook status` | Every place with its episode and debrief, the newest notebook, and the cost. |
| `kinex code-as-notebook stop [--jobs]` | Stop the driver; with `--jobs`, its trial or debrief too. |
| `kinex code-as-notebook install N<n>` | Put a version into the workspace as `workspace/`, and print the line that points to it. |

## campaign.json

A campaign belongs to the Kinex workspace it runs in, as a code-as-skill campaign
does, and `run` keeps a copy of the `campaign.json` it was given. Only `tasks` and
`worker.model` are required.

| Field | Default | Meaning |
| --- | --- | --- |
| `tasks` | | kinex-sim task ids, all on one robot; fixed once the campaign has started |
| `episodes.seeds` | `[0]` | starting states, for every task or as `{task: [...]}`: pass k practises a task on its k-th, cyclically |
| `worker.model`, `.thinking`, `.timeoutS` | 3600 s | the agent of the episodes and of their debriefs, and the wall time of an episode |
| `debrief.timeoutS` | 3600 s | the wall time of a debrief |
| `debrief.embodiment` | none | what every task of the benchmark shares, as each debrief is told it |
| `sim.command`, `.launch`, `.gpus`, `.rampS` | as code-as-skill | how kinex-sim is run, and on which GPUs |
| `capacity` | one per GPU | episodes at once, which only a round of more than one place uses |
| `policy.seed` | 20261027 | the seed of the order |
| `policy.epochs` | 1 | passes over the tasks; raise it and run again to go on |
| `policy.roundSize` | 1 | places practised at once from one notebook |
| `policy.maxBytes` | 120000 | the largest notebook |
| `policy.cycleS` | 30 | seconds between the loop's cycles |

```json
{"tasks": ["robodojo/stack-bowls", "robodojo/push-t", "robodojo/make-toast"],
 "worker": {"model": "anthropic/claude-opus-5-5", "thinking": "xhigh"},
 "debrief": {"embodiment": "Every task of this benchmark runs on the same robot: the same two ARX X5 arms with their grippers, at the same table, with the same cameras and the same tools. The tasks, their objects and their scenes differ."},
 "sim": {"launch": ["--config", "basic"], "gpus": ["2"]}}
```

## The loop

A **place** is one task of one pass. Each pass takes the tasks in a random order of
its own, drawn from `policy.seed`. For each place:

1. **The episode.** A fresh episode with a fresh conversation. Its prompt is an
   evaluation's (`src/campaign/evaluation.txt`), followed, once the notebook holds
   anything, by the line that points to it. The notebook is in `./workspace`;
   changes made to it during an episode are not kept.
2. **The debrief.** The simulator stops, and the episode's conversation goes on in
   a new directory with `workspace/`, the notebook as the last debrief left it, and
   `history/`, every episode so far under its place's name: transcripts, images,
   results and what each took. When the agent ends its reply the notebook is checked:
   regular files only, at most `policy.maxBytes`, and no benchmark task's name. A
   notebook that fails is refused with the reason, three times at most. One that
   changed is the next version, `N<n>`; a debrief its deadline cuts short leaves the
   notebook as it stands.

The next place starts from that version, so places cannot run at once. With
`policy.roundSize` above 1, the places of a round practise at once from the round's
notebook, and their debriefs then run one after another.

An episode that leaves no verdict, and a debrief that fails, are tried again as a
code-as-skill trial is: after a minute, then two, twice at most in one run of the
driver. An episode that never leaves one ends the campaign as stalled, and running it
again tries it afresh; after a debrief that keeps failing, the notebook stays as it
was and the campaign goes on.

## What differs from AMP

The order, the one episode and one debrief per place, the size limit, the name check,
the debrief's message and the line that points to the notebook are AMP's, at commit
`d887c5f`. These differ:

- **The agent, its tools, the simulator and the prompt of an episode** are Kinex's,
  as in the runs it is compared with.
- **The debrief's paragraph on tools** describes Kinex's, how a program imports the
  notebook's code, and that what is saved in `.kinex/` is not kept, since Kinex tells
  its agent to save reusable code there. The pointer's last two sentences say the same.
- **A debrief ends with the agent's reply**, not a `done` call, and is limited by wall
  time, not by 100 turns and $20.
- **A result** does not state the step budget, which kinex-sim's verdict lacks, and
  says so when the wall time ran out.
- **One episode a place.** AMP runs a RoboDojo generalization task in its standard and
  its random variant and debriefs the two together.
- **In a round of several places**, one that leaves no verdict is waited for; AMP goes on
  and practises it later.
- **Checkpoints are not evaluated**: every version is kept, and any can be.

## Evaluating a notebook

A campaign does not evaluate its versions. An evaluation episode needs what a trial
gets: the version's `payload/` as `workspace/` in the agent's directory, and the line
in `src/code-as-notebook/pointer.txt` at the end of its prompt. `install` does the
first and prints the second.

## The campaign's files

Everything is in the workspace's `.kinex/code-as-notebook/`:
- `campaign.json` (as the last `run` started) and `state.json` (each pass's order,
  the rounds with the notebook each started from, and the places whose debrief was
  given up);
- `driver.log` and `driver.pid`, which the running driver holds locked;
- `notebooks/N<n>/`, each with its manifest and `payload/`;
- `trials/t<n>/`, each with its one episode in `e1/`;
- `debriefs/d<n>/`, each with `workspace/` and `record/` (the message, what the
  debrief added to the conversation, output); its copy of the history is removed when
  it ends;
- the shared `python/`.
