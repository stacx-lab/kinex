"""A reflection: one Kinex session of the campaign's agent that reads collected episodes and
edits a copy of the active release, in a directory of its own with no simulator and no device.
What it leaves is the round's candidate. One the gate refuses gets repair turns in the same
conversation. It is given no held-out episode and no result of one."""
import json
import time
from pathlib import Path
from string import Template

from controller import measured
from episode import prepare_python, share_python
from jobs import copy, finish_job, jobs_in, raise_if_stopped, read_json
from release import FOLDERS, files, gate, proposed, publish
from sandbox import sandbox_of
from session import model_error, run_session
from sim import list_tasks
from store import payload

PROMPT = Template(Path(__file__).with_name("reflection.txt").read_text().strip())
REPAIR = "The candidate cannot be validated yet:\n- {problems}\n\nFix exactly this in library/ and proposal.json, then end your reply."
REPAIRS, PREVIOUS = 2, 3


def write_episodes(folder, trials):
    folder.mkdir(parents=True)
    lines = []
    for trial in trials:
        for name in ("history.md", "history.json", "images"):
            if (trial.dir / "e1" / name).exists():
                copy(trial.dir / "e1" / name, folder / trial.id / name)
        episode, found = trial.result["episodes"][-1], measured(trial)
        lines.append({"id": trial.id, "task": trial.input["task"], "instruction": trial.result["instruction"], "release": trial.input["release"],
                      "success": found["success"], "score": found["score"], "steps": episode.get("steps"),
                      "ended": "the wall time ran out" if episode.get("timeout") else episode.get("reason")})
    (folder / "INDEX.jsonl").write_text("".join(json.dumps(line, ensure_ascii=False) + "\n" for line in lines))


def previous(layout):
    """The last rounds' proposals with what became of them; how their episodes went stays with the validation."""
    rounds = [round for round in (read_json(layout.state) or {"rounds": []})["rounds"] if round.get("candidate")][-PREVIOUS:]
    return [{"round": round["round"], "status": round["outcome"], "proposal": read_json(layout.releases / round["candidate"] / "manifest.json")["proposal"]}
            for round in rounds]


def _run(campaign, layout, dir, input):
    workspace, base = dir / "workspace", layout.releases / input["base"]
    library = workspace / "library"
    trials = {trial.id: trial for trial in jobs_in(layout.trials)}
    write_episodes(workspace / "episodes", [trials[id] for id in input["trials"]])
    for name in FOLDERS:
        copy(payload(base) / name, library / name)
    (workspace / "previous.jsonl").write_text("".join(json.dumps(line, ensure_ascii=False) + "\n" for line in previous(layout)))
    # An episode's Python settings and nothing else of its robot: no device is there to be loaded.
    (workspace / ".kinex").mkdir()
    settings = trials[input["trials"][0]].dir / "e1" / "workspace" / ".kinex" / "kinex.json"
    if settings.exists():
        copy(settings, workspace / ".kinex" / "kinex.json")
    share_python(layout.python, workspace)
    prepare_python(layout, workspace)
    benchmarks = {task.split("/")[0] for task in campaign.tasks}
    tasks = [task for task in list_tasks(campaign.sim.command) if task.split("/")[0] in benchmarks]
    sandbox, deadline = sandbox_of(layout.python), time.time() + campaign.reflection.timeoutS

    def turn(prompt, resume):
        ended = run_session(campaign.worker, workspace, dir / "record", prompt, deadline, sandbox, layout.python, resume)
        if error := model_error(dir / "record"):
            raise RuntimeError(f"the model call failed: {error}")
        # One cut short may have left a half-written library.
        if ended.status != "done":
            raise RuntimeError("the reflection ran past its deadline" if ended.status == "timeout" else f"the reflection exited {ended.code}; see record/output.log")

    turn(PROMPT.substitute(timeout=campaign.reflection.timeoutS), False)
    for repair in range(REPAIRS + 1):
        if files(library) == files(payload(base)):
            return {"outcome": "unchanged"}
        proposal = proposed(workspace / "proposal.json")
        problems = gate(library, proposal, input["trials"], tasks, layout.python)
        if not problems:
            about = {"origin": dir.name, "parent": input["base"], "round": input["round"], "proposal": proposal}
            return {"outcome": "proposed", "release": publish(layout.releases, library, about)}
        if repair < REPAIRS:
            turn(REPAIR.format(problems="\n- ".join(problems)), True)
    return {"outcome": "refused", "problems": problems}


def reflection_job(campaign, layout, dir, input):
    try:
        result = _run(campaign, layout, dir, input)
    except Exception as error:
        raise_if_stopped()
        result = {"error": str(error)}
    finish_job(dir, result)
    return f"round {input['round']}, from {input['base']}: {told(result)}"


def told(result):
    """A reflection's outcome in a few words."""
    if result.get("error"):
        return f"failed: {result['error']}"
    return {"proposed": f"proposed {result.get('release')}", "unchanged": "changed nothing",
            "refused": f"the gate refused its candidate: {'; '.join(result.get('problems', []))}"}[result["outcome"]]
