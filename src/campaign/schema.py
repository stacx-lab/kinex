"""campaign.json, whatever the campaign practises: how its fields are checked, and the
fields every mode has: the worker's agent, how kinex-sim is run, and how many jobs run at
once. A mode's own fields are beside these in its config.py."""
import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

REQUIRED = object()


def integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def listed(test, least=0):
    return lambda value: isinstance(value, list) and len(value) >= least and all(map(test, value))


def _datetime(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).tzinfo is not None
    except (AttributeError, ValueError):
        return False


# Each field is (kind, default): a kind is (what it must be, test), or the schema of an object.
COUNT = ("a positive integer", lambda value: integer(value) and value > 0)
POSITIVE = ("a positive number", lambda value: number(value) and value > 0)
TEXT = ("a string", lambda value: isinstance(value, str))
BOOL = ("true or false", lambda value: isinstance(value, bool))
TEXTS = ("a list of strings", listed(lambda value: isinstance(value, str)))
SEEDS = ("a non-empty list of integers, or an object giving one to each task",
         lambda value: listed(integer, 1)(value) or isinstance(value, dict) and all(map(listed(integer, 1), value.values())))
DEADLINE = ("an ISO date-time with its time zone", _datetime)
THINKING = ("one of off, minimal, low, medium, high, xhigh, max", lambda value: value in ("off", "minimal", "low", "medium", "high", "xhigh", "max"))


def agent(**more):
    """A child's agent: the model it runs on and how hard that thinks, with the mode's own settings for it."""
    return {"model": (("a model name", lambda value: isinstance(value, str) and value != ""), REQUIRED), "thinking": (THINKING, None), **more}


WORKER = (agent(timeoutS=(COUNT, 3600)), REQUIRED)
SIM = ({
    "command": (TEXT, "kinex-sim"),  # `NAME=value` words, then the program
    "launch": (TEXTS, []),  # more `kinex-sim launch` options, one word each
    "gpus": (TEXTS, None),  # default: every GPU nvidia-smi lists
    "rampS": (("a number of seconds", lambda value: number(value) and value >= 0), 45),  # Isaac Sim's start is long and contended
}, {})
CAPACITY = (COUNT, None)  # episodes at once; default: one per GPU, or one


def fields(value, schema, where, problems):
    """`value` as attributes with the schema's defaults; what is wrong with it is added to `problems`."""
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
            parsed[key] = fields(item, kind, f"{where}{key}.", problems)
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


def seedless(tasks, seeds):
    """The problems of `episodes.seeds` given task by task: the tasks it leaves out."""
    return [f"episodes.seeds: no seeds for {task}" for task in tasks if task not in seeds] if isinstance(seeds, dict) else []


def load(file, parse):
    """The campaign in `file` as `parse` reads it; what is wrong with it is named with the file."""
    try:
        return parse(json.loads(Path(file).read_text()))
    except ValueError as error:
        raise ValueError(f"{file}:\n{error}") from None
