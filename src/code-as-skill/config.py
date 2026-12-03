"""campaign.json: what a campaign practises and its budgets. The loop's own policy is
rsi's H13 and is not configured. docs/code-as-skill.md describes every field."""
import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

REQUIRED = object()


def _integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _list(test, least=0):
    return lambda value: isinstance(value, list) and len(value) >= least and all(map(test, value))


def _datetime(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).tzinfo is not None
    except (AttributeError, ValueError):
        return False


def _task(value):
    if isinstance(value, dict):
        return "name" in value and set(value) <= {"name", "sim", "part"} and all(isinstance(text, str) and text != "" for text in value.values())
    return isinstance(value, str) and value != ""


COUNT = ("a positive integer", lambda value: _integer(value) and value > 0)
POSITIVE = ("a positive number", lambda value: _number(value) and value > 0)
TEXT = ("a string", lambda value: isinstance(value, str))
BOOL = ("true or false", lambda value: isinstance(value, bool))
TEXTS = ("a list of strings", _list(lambda value: isinstance(value, str)))
TASKS = ("a non-empty list of kinex-sim task ids or {name, sim, part} objects", _list(_task, 1))
SEEDS = ("a non-empty list of integers, or an object giving one to each task",
         lambda value: _list(_integer, 1)(value) or isinstance(value, dict) and all(map(_list(_integer, 1), value.values())))
THINKING = ("one of off, minimal, low, medium, high, xhigh, max", lambda value: value in ("off", "minimal", "low", "medium", "high", "xhigh", "max"))


def _agent(**more):
    return {"model": (("a model name", lambda value: isinstance(value, str) and value != ""), REQUIRED), "thinking": (THINKING, None), **more}


# Each field is (kind, default): a kind is (what it must be, test), or the schema of an object.
CAMPAIGN = {
    # Tasks, all on one robot: a kinex-sim task id, or {"name", "sim", "part"}, a task launching kinex-sim task `sim` whose
    # trials install library part `part`, shared by the tasks naming it; both default to its name.
    "tasks": (TASKS, REQUIRED),
    # A published version's folder to start from, payload and memory, in place of the empty V0; versions go on from its number.
    "library": (TEXT, None),
    # A task's episodes take its seeds in order, each trial from where the task's earlier ones stopped, cyclically.
    "episodes": ({"perTrial": (COUNT, 3), "seeds": (SEEDS, [0])}, {}),
    "worker": (_agent(timeoutS=(COUNT, 3600)), REQUIRED),
    "principal": (_agent(hours=(POSITIVE, 2.5), helpers=(COUNT, 8), notice=(TEXT, None)), REQUIRED),  # notice: every session's NOTICE.md
    "sim": ({
        "command": (TEXT, "kinex-sim"),  # `NAME=value` words, then the program
        "launch": (TEXTS, []),  # more `kinex-sim launch` options, one word each
        "gpus": (TEXTS, None),  # default: every GPU nvidia-smi lists
        "rampS": (("a number of seconds", lambda value: _number(value) and value >= 0), 45),  # Isaac Sim's start is long and contended
    }, {}),
    "capacity": (COUNT, None),  # trials at once; default: one per GPU, or one
    "policy": ({
        "maxAttempts": (COUNT, 1),
        # A backtest: a task a practice trial solved passes only once the next version, with its global payload alone (no
        # task part), succeeds in one episode on a starting state no trial of it has seen; a failed backtest reopens it.
        "backtest": (BOOL, False),
        "batches": (("a list of positive integers", _list(COUNT[1])), None),  # first batches of tasks
        "cycleS": (POSITIVE, 30),
        "maxEpisodes": (COUNT, None),  # episodes of scored trials, evaluation included
        "maxVersions": (COUNT, None),
        "deadline": (("an ISO date-time with its time zone", _datetime), None),
    }, {}),
    # Each version is also scored once on these tasks with its global library: what generalizes.
    "evaluation": ({"tasks": (TASKS, REQUIRED), "seeds": (SEEDS, None)}, None),
}


def _parse(value, schema, where, problems):
    if not isinstance(value, dict):
        problems.append(f"{where.rstrip('.') or 'campaign'}: must be an object")
        return None
    problems += [f"{where}{key}: unknown field" for key in value if key not in schema]
    parsed = {}
    for key, (kind, default) in schema.items():
        item = value[key] if key in value else default
        if item is REQUIRED:
            problems.append(f"{where}{key}: required")
        elif isinstance(kind, dict):
            parsed[key] = None if item is None and key not in value else _parse(item, kind, f"{where}{key}.", problems)
        elif key in value and not kind[1](item):
            problems.append(f"{where}{key}: must be {kind[0]}")
        else:
            parsed[key] = item
    return SimpleNamespace(**parsed)


def tasks_of(entries):
    """Each task by its name: the kinex-sim task it launches (`sim`) and its library part (`part`), both its name by default."""
    found = {}
    for entry in entries:
        entry = {"name": entry} if isinstance(entry, str) else entry
        found[entry["name"]] = SimpleNamespace(name=entry["name"], sim=entry.get("sim", entry["name"]), part=entry.get("part", entry["name"]))
    return found


def parse(value):
    """The campaign with its defaults, as attributes; raises ValueError naming every problem. Its tasks, and evaluation's,
    are task names, each defined in `definitions`."""
    problems = []
    campaign = _parse(value, CAMPAIGN, "", problems)
    evaluation = not problems and campaign.evaluation
    if not problems:
        campaign.definitions = tasks_of(campaign.tasks + (evaluation.tasks if evaluation else []))
        for where, owner in [("tasks", campaign), ("evaluation.tasks", evaluation)] if evaluation else [("tasks", campaign)]:
            names = list(tasks_of(owner.tasks))
            if len(names) < len(owner.tasks):
                problems.append(f"{where}: task names must be unique")
            owner.tasks = names
    for where, seeds, tasks in [] if problems else [("episodes", campaign.episodes.seeds, campaign.tasks),
                                                    ("evaluation", evaluation and evaluation.seeds, evaluation and evaluation.tasks)]:
        if isinstance(seeds, dict):
            problems += [f"{where}.seeds: no seeds for {task}" for task in tasks if task not in seeds]
    if problems:
        raise ValueError("\n".join(problems))
    return campaign


def load(file):
    try:
        return parse(json.loads(Path(file).read_text()))
    except ValueError as error:
        raise ValueError(f"{file}:\n{error}") from None
