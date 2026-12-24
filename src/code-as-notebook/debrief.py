"""A debrief: after an episode the same agent, going on in that episode's conversation,
is told the official result and may edit the notebook. It works in a directory of its own
that holds the notebook as the previous debrief left it and the history of every episode so
far, with no simulator and no device. What it leaves, where the gate lets it, is the next
version. The episode's own record is not touched, so a debrief that failed starts over."""
import csv
import json
import shutil
import time
from pathlib import Path
from string import Template

from amp import gate_text, result_text, sha_of
from episode import prepare_python, share_python
from jobs import copy, finish_job, jobs_in, raise_if_stopped, sessions, write_json
from notebook import FOLDER, gate, install, names_of, publish, read
from sandbox import sandbox_of
from session import model_error, run_session
from sim import list_tasks
from store import payload

MESSAGE = Template(Path(__file__).with_name("debrief.txt").read_text().strip())
# How often the agent is told what keeps its notebook from being saved, before the notebook stays as it was.
REPAIRS = 3
FIELDS = ("episode", "instruction", "notebook", "success", "end_reason", "steps_used", "turns", "cost_usd", "wall_s", "result")


def key(trial):
    """An episode's name in the history, which says its place and not its task."""
    return f"e{trial.input['place']:03d}"


def outcome(trial):
    """What the history says of an episode: the official result, how it ended and what it took."""
    episode = trial.result["episodes"][-1]
    end = ("success" if episode["success"] else "step budget exhausted" if episode.get("reason") == "timeout"
           else "wall time ran out" if episode.get("timeout") else "task not completed")
    return dict(zip(FIELDS, (key(trial), trial.result["instruction"], trial.input["base"], episode["success"], end, episode.get("steps"),
                             trial.result["turns"], round(trial.result["usage"]["cost"], 2), episode["wallS"],
                             result_text(episode["success"], end, episode.get("steps")))))


def write_history(folder, trials):
    """Every episode so far: its transcript, the images its agent was shown and its outcome, with one row each in outcomes.csv."""
    outcomes = [outcome(trial) for trial in trials]
    for trial, found in zip(trials, outcomes):
        for name in ("history.md", "history.json", "images"):
            if (trial.dir / "e1" / name).exists():
                copy(trial.dir / "e1" / name, folder / key(trial) / name)
        write_json(folder / key(trial) / "outcome.json", found)
    with open(folder / "outcomes.csv", "w", newline="") as file:
        rows = csv.DictWriter(file, FIELDS)
        rows.writeheader()
        rows.writerows(outcomes)


def take_up(session, record, folder):
    """Copies an episode's conversation to be gone on with in `folder`: Kinex runs a session in the folder its first entry
    names. An entry a session killed at its deadline left half-written stays behind."""
    record.mkdir(parents=True)
    with open(record / "session.jsonl", "w") as file:
        for entry in sessions(session):
            file.write(json.dumps({**entry, "cwd": str(folder)} if entry.get("type") == "session" else entry) + "\n")


def keep_own(session, record):
    """Leaves in the debrief's record what it added to the episode's conversation, so that nothing is counted twice."""
    before = {entry.get("id") for entry in sessions(session)}
    own = [entry for entry in sessions(record / "session.jsonl") if entry.get("id") not in before]
    (record / "session.jsonl").write_text("".join(json.dumps(entry) + "\n" for entry in own))
    return own


def last_words(entries):
    """What the agent said last."""
    said = [block["text"].strip() for entry in entries if (entry.get("message") or {}).get("role") == "assistant"
            for block in entry["message"].get("content") or [] if block.get("type") == "text" and block["text"].strip()]
    return said[-1] if said else ""


def message(campaign, trial, base, empty):
    found, embodiment = outcome(trial), campaign.debrief.embodiment
    version = lambda name: "an empty notebook" if name == "N0" else f"notebook version {name}"
    return MESSAGE.substitute(
        result=found["result"], turns=found["turns"], steps="unknown" if found["steps_used"] is None else found["steps_used"],
        cost=f"${found['cost_usd']:.2f}", wall=found["wall_s"], started=version(trial.input["base"]),
        current="empty" if empty else f"version {base}", size=campaign.policy.maxBytes // 1000,
        embodiment=f"\n{embodiment.strip()}\n" if embodiment else "", episode=key(trial), timeout=campaign.debrief.timeoutS)


def _run(campaign, layout, dir, input):
    trials = {trial.id: trial for trial in jobs_in(layout.trials)}
    trial, base = trials[input["trial"]], layout.notebooks / input["base"]
    session, workspace, record = trial.dir / "e1" / "session.jsonl", dir / "workspace", dir / "record"
    before = sha_of(read(payload(base)))
    given = install(base, workspace)
    (workspace / FOLDER).mkdir(parents=True, exist_ok=True)
    write_history(workspace / "history", [trials[id] for id in input["trials"]])
    # The episode's Python settings and nothing else of its robot: no device is there to be loaded.
    (workspace / ".kinex").mkdir()
    settings = trial.dir / "e1" / "workspace" / ".kinex" / "kinex.json"
    if settings.exists():
        copy(settings, workspace / ".kinex" / "kinex.json")
    share_python(layout.python, workspace)
    prepare_python(layout, workspace)
    benchmarks = {task.split("/")[0] for task in campaign.tasks}
    names = names_of([task for task in list_tasks(campaign.sim.command) if task.split("/")[0] in benchmarks])
    take_up(session, record, workspace)
    sandbox, deadline = sandbox_of(layout.python), time.time() + campaign.debrief.timeoutS

    def turn(prompt):
        ended = run_session(campaign.worker, workspace, record, prompt, deadline, sandbox, layout.python, resume=True)
        if error := model_error(record):
            raise RuntimeError(f"the model call failed: {error}")
        if ended.status == "error":
            raise RuntimeError(f"the debrief exited {ended.code}; see record/output.log")
        return ended.status == "done"

    try:
        prompt = message(campaign, trial, input["base"], not given)
        (record / "prompt.md").write_text(prompt)
        finished = turn(prompt)
        sha, problems = gate(workspace / FOLDER, names, campaign.policy.maxBytes)
        for _ in range(REPAIRS):
            if not finished or not problems:
                break
            finished = turn(gate_text(problems))
            sha, problems = gate(workspace / FOLDER, names, campaign.policy.maxBytes)
    finally:
        own = keep_own(session, record)
        shutil.rmtree(workspace / "history")
    left = {"finished": finished, "summary": last_words(own)}
    if problems:
        return {"outcome": "refused", "problems": problems, **left}
    # A debrief cut short at its deadline leaves the notebook as it stands, as AMP's does at its turn limit.
    if sha == before:
        return {"outcome": "unchanged", **left}
    about = {"origin": dir.name, "parent": input["base"], "place": input["place"], "sha": sha}
    return {"outcome": "changed", "notebook": publish(layout.notebooks, workspace / FOLDER, about), **left}


def debrief_job(campaign, layout, dir, input):
    try:
        result = _run(campaign, layout, dir, input)
    except Exception as error:
        raise_if_stopped()
        result = {"error": str(error)}
    finish_job(dir, result)
    return f"place {input['place']}, from {input['base']}: {told(result)}"


def told(result):
    """A debrief's outcome in a few words."""
    if result.get("error"):
        return f"failed: {result['error']}"
    end = {"changed": f"published {result.get('notebook')}", "unchanged": "left the notebook as it was",
           "refused": f"the gate refused the notebook: {'; '.join(result.get('problems', []))}"}[result["outcome"]]
    return end if result["finished"] else f"{end} (its time ran out)"
