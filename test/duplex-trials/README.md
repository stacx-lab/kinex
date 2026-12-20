# Duplex trials

End-to-end runs of `libero/libero-spatial-01` in kinex-sim, realtime, comparing
Duplex modes. They are not part of `npm test`: each run launches a simulator and
spends model tokens.

Each trial runs one scenario in one mode. The disturbance fires at a phase of
the task, read from the simulator, so it comes at the same point in every mode:

| Scenario | Disturbance |
|---|---|
| `still` | None. |
| `moved` | The bowl moves to another place while the arm closes in on it (within 10 cm, moving). |
| `hover` | The bowl moves once the arm has stood still near it for 0.4 s with no action running, so the model is usually writing its next step. |
| `steer` | Once the arm has lifted the bowl over the plate (within 6 cm), the user changes the goal: the bowl goes on the wooden cabinet instead. |

| Mode | Duplex |
|---|---|
| `on` | On: the fast loop cuts the reply or interrupts the exec, and the model gets the current frames after it. |
| `off` | Off. |

## Run

Requires a kinex-sim checkout with its environment and LIBERO assets, a built
Kinex (`npm run build`), `ffmpeg` for the report, the main model's API key and
`OPENAI_API_KEY` for the Duplex judge (OpenAI Decisions).

```sh
export KINEX_SIM=/path/to/kinex-sim KINEX_ENV=/path/to/keys.sh
export THINKING=low TURNS=150 LIMIT=1200
export TASK_NOTE="Do not give up after a failed attempt: find out why it failed, adjust and try again until the task is done."
SCENARIOS="moved hover steer" ARMS="on off" REPS=3 PARALLEL=3 \
  test/duplex-trials/batch.sh records/sol-$(date -u +%Y%m%dT%H%MZ) openai/gpt-6.2-sol
```

Trials are named `SCENARIO-MODE`, or `SCENARIO-MODEn` with `REPS` above 1, and
run `PARALLEL` at a time (default all), each on its own ROS domain counting up
from the optional third argument (default 30; kinex-sim takes 0–101). Each
run spends about 0.2M tokens a minute; keep `PARALLEL` under the main model's
rate limit, since a rate-limited run ends early and is left out of medians.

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
python3 progress.py BATCH/*/                   # while running
python3 summary.py BATCH/hover-on1 --turns      # one trial
python3 grasps.py BATCH moved hover steer       # every grasp, held or missed, against the finger axis
python3 build.py BATCH BATCH/report moved hover steer
```

`build.py` writes a page with a table of every trial, timed from the
disturbance (execution stopped, the model's first token after it learned of
the change, the bowl lifted again or over the cabinet, the goal met),
two trials side by side with their videos, and a timeline of the main model,
execution, robot actions, the fast loop and camera updates. `BATCH/report.json` may set
its `title`, a `setup` sentence, per-scenario `notes`, and `compare`:
`{"batch": earlier batch, "heading", "note"}` for a table against an earlier
batch. Keys, the workspace path, the home folder and the account name are
redacted.
