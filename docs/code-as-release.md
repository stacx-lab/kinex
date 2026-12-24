# Validated releases: `kinex code-as-release`

`kinex code-as-release run campaign.json` practises many simulated tasks in rounds.
Each round one session reads a few of the episodes and may propose a new release of
skills, code and memory rules; the release is kept only if it does no worse than the
active one on held-out scenes. It is the outer loop of
[R²SI](https://github.com/manifoldai-research/R2SI) with Kinex as the agent and
kinex-sim as the benchmark, made to compare its way of learning with
[`kinex code-as-skill`](code-as-skill.md).

```
kinex code-as-release run campaign.json   the driver
 ├─ trial t0007        one task, one episode, with one release
 └─ reflection f0001   the same agent, no robot: edits a copy of the active release
```

It is a campaign as code-as-skill is, and shares that command's implementation
(`src/campaign/`): the driver and its lock, jobs that outlive it, the sandbox and
[what it does not isolate](code-as-skill.md#isolation), the simulator seam, the check of
skills and code, and the retry of a job that left no verdict. `src/code-as-release/`
holds only what this campaign alone does. R²SI's rules and prompt are in files of their
own, `r2si.py` and `reflection.txt`. No other Kinex session gains a tool, command or
context from it.

| Command | Effect |
| --- | --- |
| `kinex code-as-release run <campaign.json>` | Run the campaign until it ends; run it again to continue it. |
| `kinex code-as-release status` | Every round with its episodes, candidate and comparison, the active release, and the cost. |
| `kinex code-as-release stop [--jobs]` | Stop the driver; with `--jobs`, its trials and reflection too. |
| `kinex code-as-release install R<n>` | Install a release's skills and code into the workspace, and print its memory rules. |

## campaign.json

A campaign belongs to the Kinex workspace it runs in, as a code-as-skill campaign
does, and `run` keeps a copy of the `campaign.json` it was given. Only `tasks` and
`worker.model` are required.

| Field | Default | Meaning |
| --- | --- | --- |
| `tasks` | | kinex-sim task ids, all on one robot |
| `groups` | one group | `{name: [tasks]}`, every task in one: a candidate may not get worse on any |
| `episodes.collection` | `[0]` | seeds, for every task or as `{task: [...]}`: round k collects a task on its k-th, cyclically |
| `episodes.validation` | `[1, 2, 3]` | held-out seeds, given the same way, at least three a task: both releases run each task on every one |
| `worker.model`, `.thinking`, `.timeoutS` | 3600 s | the agent of the episodes and of the reflections, and the wall time of an episode |
| `reflection.timeoutS` | 5400 s | the wall time of a reflection |
| `reflection.episodes` | 12 | how many of the newest collected episodes it reads |
| `sim.command`, `.launch`, `.gpus`, `.rampS` | as code-as-skill | how kinex-sim is run, and on which GPUs |
| `capacity` | one per GPU | episodes at once |
| `policy.rounds` | 2 | rounds; raise it and run again to go on |
| `policy.actionRatio` | 1.15 | how many times the active release's steps a candidate may take |
| `policy.cycleS` | 30 | seconds between the loop's cycles |

```json
{"tasks": ["robodojo/stack-bowls", "robodojo/plug-in-charger"],
 "groups": {"generalization": ["robodojo/stack-bowls"], "precision": ["robodojo/plug-in-charger"]},
 "worker": {"model": "anthropic/claude-opus-5-5", "thinking": "high"},
 "sim": {"launch": ["--config", "basic"], "gpus": ["2", "3"]}, "capacity": 2}
```

## The loop

`R0`, the first active release, is empty. A round:

1. **Collects** one episode of each task with the active release.
2. **Reflects.** One session reads the newest collected episodes, of this round and
   earlier ones, with the last three proposals and what became of them, and edits a copy
   of the active release. It writes `proposal.json`: its hypothesis, the episodes it rests
   on, the behavior it expects and the risks. The check refuses content that would not
   load, a skill or memory rule that names a benchmark task or selects one, and a proposal
   that cites no episode it was given; two repair turns follow in the same conversation.
   What passes is the candidate, `R<n>`.
3. **Validates.** The active release and the candidate each run every task on every
   held-out seed, both afresh.
4. **Decides.** In every group, the candidate's mean score and success must be at least
   the active release's, and its mean steps at most `policy.actionRatio` times as many.
   Then it is the active release; otherwise the active one stays.

A reflection that changes nothing, or whose candidate is still refused after its repairs,
ends the round without a validation. No reflection sees a held-out episode or the result
of one.

An episode's prompt is an evaluation's (`src/campaign/evaluation.txt`), followed by the
release's memory rules. Its skills and code are installed as Kinex content. The score is
the simulator's reward, from 0 to 100.

A job that leaves no verdict is tried again as a code-as-skill trial is: after a minute,
then two, twice at most in one run of the driver. A round goes on without a collected
episode that never leaves one, but not without a held-out one: the campaign ends as
stalled, and running it again tries afresh.

## What differs from R²SI

The rounds, the paired validation, the rule that decides, what a learned text may not say,
the twelve episodes and the prompt of the reflection are R²SI's, at commit `acc271c`.
These differ:

- **The agent, its tools and the simulator** are Kinex's, as in the runs it is compared
  with. R²SI's own agent, its two trained policies and its perception models are not used.
- **It starts from an empty release**, not from R²SI's 34 skills.
- **Code** is `kinex.lib` modules, not R²SI's own agent and tool files.
- **A reflection edits files** and may repair what the check refuses; R²SI's returns one
  proposal, and a bad one ends its run. It is limited by wall time.
- **An episode that ran out of wall time counts** as the simulator judged it; R²SI does not
  count it. A held-out episode without a verdict is tried again; R²SI's run fails.
- **A round without a candidate** is not validated.
- **Groups** are the campaign's to name. R²SI's are RoboDojo's own four.
- **Policy training**, which R²SI reserves but does not implement, is left out.

R²SI's check of names ignores how words are joined, so a task named `open-drawer` also
bars the words "open drawer" side by side. The reflection is told, and rewords.

## Evaluating a release

A campaign does not evaluate its releases. An evaluation episode needs what a trial gets:
the release's `payload/skills` and `payload/lib` in `.kinex/`, and its memory rules at the
end of the prompt. `install` does the first and prints the second.

## The campaign's files

Everything is in the workspace's `.kinex/code-as-release/`:
- `campaign.json` (as the last `run` started) and `state.json` (the active release, and
  each round with its candidate, comparison and outcome);
- `driver.log` and `driver.pid`, which the running driver holds locked;
- `releases/R<n>/`, every candidate, each with its proposal in its manifest and `payload/`;
- `trials/t<n>/`, each with its one episode in `e1/`;
- `reflections/f<n>/`, each with `workspace/` (what it read and left) and `record/`;
- the shared `python/`.
