"""A principal: one Kinex session that turns the campaign's trial records into the next
version, in a workspace of its own. It runs no trials. Its helpers are pi-subagents'
`delegate`, which only its workspace loads. A library the gate refuses gets short repair
turns in the same conversation.

What it reads: every scored trial's record with an index (runs/), and what a worker's
world is, with the gate (reference/). Records are copied without the raw sessions, which
hold every image inline, and without the workspaces."""
import json
import re
import shlex
import time
from pathlib import Path

from controller import standing
from jobs import CAMPAIGN, copy, finish_job, jobs_in, now, raise_if_stopped, read_json, write_json
from library import NOT_CACHE, check, memory, publish
from sandbox import PYTHON, package, sandbox_of
from session import run_session

FRAME, NOTICE, PROTOCOL, REFERENCE, REPAIR, RULES = (Path(__file__).with_name(f"{name}.txt").read_text()
                                                     for name in ("frame", "notice", "protocol", "reference", "repair", "rules"))
BACKTEST = ("\nBacktests. A task counts only once it passes its backtest (runs/PROTOCOL.md): after a trial first solves it, the next "
            "version runs it once, in one episode, from a fresh workspace, on a starting state no trial has seen, with the global "
            "skills and lib alone, without its task part (no task skill, no task lib), and with the evaluation's prompt: the task's "
            "instruction and the evaluation's own guidance, nothing about the library, so no word to read the playbook or any "
            "skill; the worker sees each skill's name and description and loads one when it decides to. A failed backtest makes "
            "it a target again. "
            "So whatever a solved task relies on must be in the global skills and lib of the version you write, as general "
            "capability: a global skill that is one task's skill under another name is not general.\n")
REPAIRS, REPAIR_S = 2, 30 * 60
# The session is told its deadline and ends itself; it is ended this much later.
GRACE_S = 10 * 60
EPISODE = ("k", "success", "reason", "cause", "steps", "wallS", "timeout", "error")


def fill(text, values):
    return re.sub(r"\[\[(\w+)\]\]", lambda match: values.get(match[1], ""), text)


def agent_name(agent):
    return agent.model + (f", thinking {agent.thinking}" if agent.thinking else "")


def write_runs(campaign, runs, trials, fresh):
    runs.mkdir(parents=True, exist_ok=True)
    for trial in trials:
        copy(trial.dir / "record", runs / trial.id)
        for episode in trial.result["episodes"]:
            source = trial.dir / f"e{episode['k']}"
            copy(source, runs / trial.id / source.name, lambda folder, names: ["workspace", "session.jsonl"] if folder == str(source) else [])
    index = [{"trial": trial.id, "task": trial.input["task"], "version": trial.input["label"], "attempt": trial.input["attempt"],
              "success": trial.result["success"], "episodes": [{key: episode[key] for key in EPISODE if key in episode} for episode in trial.result["episodes"]],
              "cost": round(trial.result["usage"]["cost"], 2), "new": trial.id in fresh} for trial in trials]
    (runs / "INDEX.jsonl").write_text("".join(json.dumps(line, ensure_ascii=False) + "\n" for line in index))
    checked = campaign.policy.backtest
    if checked:
        tags = {task: "passed its backtest" if stood == "passed" else "solved, backtest due" for task, (stood, _) in standing(trials).items()}
    else:
        tags = {trial.input["task"]: "solved" for trial in trials if trial.result["success"]}
    counted = [task for task, tag in tags.items() if tag != "solved, backtest due"]
    lines = [f"# Tasks: {len(counted)}/{len(campaign.tasks)} {'passed their backtest' if checked else 'solved'}", ""]
    for task in campaign.tasks:
        own = [trial for trial in trials if trial.input["task"] == task]
        # The goal's first line: the whole instruction, with headings of its own, is in each episode's prompt.md.
        goal = next((trial.result["instruction"].split("\n")[0] for trial in reversed(own) if trial.result.get("instruction")), "(no trial yet)")
        lines += [f"## {task}{_part(campaign, task)} [{tags.get(task, 'UNSOLVED')}]", f"goal: {goal}"]
        for version in dict.fromkeys(trial.input["label"] for trial in own):
            shipped = [trial for trial in own if trial.input["label"] == version]
            outcomes = " ".join(f"{trial.id}[{'success' if trial.result['success'] else 'failure'}]" for trial in shipped)
            lines.append(f"- {version}: {sum(trial.result['success'] for trial in shipped)}/{len(shipped)} {outcomes}")
        lines.append("")
    (runs / "TASKS.md").write_text("\n".join(lines))
    seeds = campaign.episodes.seeds
    single = all(len(own) == 1 for own in (seeds.values() if isinstance(seeds, dict) else [seeds]))
    trials = (f"A trial is up to {campaign.episodes.perTrial} episodes of one task, in order, with one library version, ending at its "
              f"first success. Every episode of a task starts from {'the same' if single else 'a different'} starting state.")
    solved = ("A task is solved once one of its trials succeeded, and passes once its backtest succeeded: the next version "
              "distilled after that success tries it once (INDEX.jsonl `version` back-V<n>), one episode from a fresh workspace on a "
              "starting state no trial of the task has seen, with the global payload alone, no task part, and with the evaluation's "
              "prompt, which names no skill (e<k>/prompt.md). A failed backtest makes the "
              "task a target again at once, with practice trials of that version, and a later success is backtested with the version "
              "after. Only tasks that passed their backtest count." if campaign.policy.backtest else "A task is solved once any of its trials succeeded.")
    (runs / "PROTOCOL.md").write_text(fill(PROTOCOL, {"TRIALS": trials, "SOLVED": solved, "WORKER": agent_name(campaign.worker),
                                                      "TIMEOUT": str(campaign.worker.timeoutS)}))


def _part(campaign, task):
    """A task's part where it is not named as the task."""
    part = campaign.definitions[task].part
    return f" (part {part})" if part != task else ""


def write_reference(folder, trials, tasks, python):
    """Kinex's reference, the `kinex` Python package, the robot workspace a worker starts in, the tasks and the gate."""
    folder.mkdir(parents=True, exist_ok=True)
    core = package("@kinex/core")
    copy(core / "README.md", folder / "kinex-core.md")
    copy(core / "assets/python/kinex", folder / "python-kinex", NOT_CACHE)
    rig = trials[-1].dir / "e1/workspace/.kinex" if trials else None
    if rig and (rig / "devices").exists():
        for part in ("workspace.yaml", "devices"):
            copy(rig / part, folder / "workspace" / part, NOT_CACHE)
    (folder / "tasks.json").write_text(json.dumps(tasks, indent=2) + "\n")
    gate = " ".join(map(shlex.quote, [PYTHON, str(CAMPAIGN), "check", "library", "--tasks", "reference/tasks.json", "--python", str(python)]))
    (folder / "check").write_text(f'#!/bin/sh\ncd "$(dirname "$0")/.." && exec {gate}\n')
    (folder / "check").chmod(0o755)
    (folder / "INDEX.md").write_text(REFERENCE)


def _prepare(campaign, layout, workspace, input, trials):
    write_runs(campaign, workspace / "runs", trials, set(input["fresh"]))
    write_reference(workspace / "reference", trials, [vars(campaign.definitions[task]) for task in campaign.tasks], layout.python)
    # The schedule is each session's own: holds are for the version that session writes.
    base = layout.libraries / input["base"]
    copy(base, workspace / "library", lambda folder, names: ["schedule.json"] if folder == str(memory(base)) else [])
    (workspace / "notes").mkdir()
    notices = [campaign.principal.notice] if campaign.principal.notice else []
    if input.get("retryOf"):
        failed = read_json(layout.principals / input["retryOf"] / "result.json") or {}
        notices.append(fill(NOTICE, {"SESSION": input["retryOf"], "ERROR": failed.get("error") or "its process was gone"}).strip())
    if notices:
        (workspace / "NOTICE.md").write_text("# Notice from the controller\n\n" + "\n\n".join(notices) + "\n")
    # Only this workspace loads pi-subagents, with its builtin `delegate` alone.
    write_json(workspace / ".kinex/agent/settings.json", {"packages": [str(package("pi-subagents"))]})
    delegate = {"disabled": False, **({"thinking": campaign.principal.thinking} if campaign.principal.thinking else {})}
    write_json(workspace / ".pi/settings.json", {"subagents": {"disableBuiltins": True, "agentOverrides": {"delegate": delegate}}})


def _run(campaign, layout, dir, input):
    workspace = dir / "workspace"
    trials = [trial for trial in jobs_in(layout.trials) if trial.id in input["trials"]]
    _prepare(campaign, layout, workspace, input, trials)
    goals = {trial.input["task"]: trial.result["instruction"].split("\n")[0] for trial in trials if trial.result.get("instruction")}
    sandbox = sandbox_of(layout.python)
    deadline = time.time() + campaign.principal.hours * 3600
    turn = lambda prompt, resume: run_session("principal", campaign.principal, workspace, dir / "record", prompt, deadline + GRACE_S,
                                              sandbox, layout.python, resume)
    ended = turn(fill(f"{FRAME.strip()}\n\n{RULES.strip()}", {
        "WORKER": agent_name(campaign.worker), "TIMEOUT": str(campaign.worker.timeoutS), "HELPERS": str(campaign.principal.helpers),
        # Named with its base too: a library inherited from another campaign may hold rows of a principal of the same id.
        "SESSION": f"{dir.name}-{input['base']}", "DEADLINE": now(deadline), "HOURS": f"{campaign.principal.hours:.1f}",
        "BACKTEST": BACKTEST if campaign.policy.backtest else "",
        "TASKS": "\n".join(f"- {task}{_part(campaign, task)}: {goals.get(task, '(no trial yet)')}" for task in campaign.tasks)}), False)
    gate = lambda: check(workspace / "library", python=layout.python, tasks={task: campaign.definitions[task] for task in campaign.tasks})
    problems = gate() if ended.status == "done" else []
    for _ in range(REPAIRS):
        if ended.status != "done" or not problems:
            break
        deadline = time.time() + REPAIR_S
        ended = turn(fill(REPAIR.strip(), {"PROBLEMS": "\n".join(problems), "DEADLINE": now(deadline)}), True)
        if ended.status == "done":
            problems = gate()
    # Only a session that ended normally publishes: one cut short may leave a half-written library.
    if ended.status == "timeout":
        return {"status": "timeout", "error": "the session ran past its deadline"}
    if ended.status == "error":
        return {"status": "error", "error": f"the principal exited {ended.code}; see record/output.log"}
    if problems:
        return {"status": "done", "problems": problems}
    return {"status": "done", "version": publish(layout.libraries, workspace / "library", dir.name)}


def principal_job(campaign, layout, dir, input):
    try:
        result = _run(campaign, layout, dir, input)
    except Exception as error:
        raise_if_stopped()
        result = {"status": "error", "error": str(error)}
    finish_job(dir, result)
    if result.get("version"):
        return f"published {result['version']}"
    return f"the gate refused the library: {'; '.join(result['problems'])}" if result.get("problems") else f"no version: {result['error']}"
