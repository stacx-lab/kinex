# Duplex trials

Paired end-to-end runs of `libero/libero-spatial-01` in kinex-sim, realtime, with
Duplex on and off. They are not part of `npm test`: each run launches a
simulator and spends model tokens.

Three scenarios each run twice, once per Duplex setting, at the same time on
separate ROS domains:

| Scenario | What happens once the arm has moved for 1.1 s |
|---|---|
| `still` | Nothing. |
| `moved` | The simulator moves the bowl to another place on the table. |
| `steer` | The user changes the goal: the bowl goes on the wooden cabinet instead. |

## Run

Requires a kinex-sim checkout with its environment and LIBERO assets, a built
Kinex (`npm run build`), `ffmpeg` for the report, the main model's API key and
`OPENAI_API_KEY` for the Duplex judge (OpenAI Decisions).

```sh
export KINEX_SIM=/path/to/kinex-sim KINEX_ENV=/path/to/keys.sh
export THINKING=low TURNS=150 LIMIT=1200
export TASK_NOTE="Do not give up after a failed attempt: find out why it failed, adjust and try again until the task is done."
test/duplex-trials/batch.sh records/sol-$(date -u +%Y%m%dT%H%MZ) openai/gpt-6.2-sol 94
```

`KINEX_PYTHON` may name a prepared Kinex Python environment to link into each
workspace; otherwise Kinex prepares one. `TASK_NOTE` is appended to the task
instruction; steer a trial there, not in Kinex's prompts. `run.sh` runs one
trial and documents every option.

Each trial copies `workspace/` (or the batch's own `workspace/`, if present)
into a fresh workspace: the LIBERO visual devices with the rig's camera
intrinsics and extrinsics. `hook/` instruments the simulator node.

## Read

Each trial directory holds `events.jsonl` (model, cell, block, control and
judge events), `physics.jsonl` (the simulator's state at every step and the
commands it received), `judge.json`, `task.txt`, `scenario.json`, frames and
videos.

```sh
cd test/duplex-trials
python3 progress.py BATCH/*-on BATCH/*-off   # while running
python3 summary.py BATCH/still-on --turns     # one trial
python3 grasps.py BATCH still moved steer     # every grasp, held or missed, against the finger axis
python3 build.py BATCH BATCH/report still moved steer
```

`build.py` writes a page with the paired videos and a timeline of the main
model, execution, robot actions and the fast loop. `BATCH/report.json` may set
its `title`, a `setup` sentence, per-scenario `notes`, and `compare`:
`{"batch": earlier batch, "heading", "note"}` for a table against an earlier
batch. Keys, the workspace path, the home folder and the account name are
redacted.
