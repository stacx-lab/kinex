"""campaign.json: what a campaign practises and its budgets. The loop's own policy is
rsi's H13 and is not configured. docs/code-as-skill.md describes every field."""

from .. import schema
from ..schema import (
    BOOL,
    CAPACITY,
    COUNT,
    DEADLINE,
    POSITIVE,
    REQUIRED,
    SIM,
    TEXT,
    WORKER,
    agent,
    integer,
    listed,
    tasks_of,
)


def _task(value):
    if isinstance(value, dict):
        return (
            "name" in value
            and set(value) <= {"name", "sim", "part"}
            and all(isinstance(text, str) and text != "" for text in value.values())
        )
    return isinstance(value, str) and value != ""


TASKS = ("a non-empty list of kinex-sim task ids or {name, sim, part} objects", listed(_task, 1))
SEEDS = (
    "a non-empty list of integers, or an object giving one to each task",
    lambda value: (
        listed(integer, 1)(value) or isinstance(value, dict) and all(map(listed(integer, 1), value.values()))
    ),
)

CAMPAIGN = {
    # Tasks, all on one robot: a kinex-sim task id, or {"name", "sim", "part"}, a task launching kinex-sim task `sim` whose
    # trials install library part `part`, shared by the tasks naming it; both default to its name.
    "tasks": (TASKS, REQUIRED),
    # A published version's folder to start from, payload and memory, in place of the empty V0; versions go on from its number.
    "library": (TEXT, None),
    # A task's episodes take its seeds in order, each trial from where the task's earlier ones stopped, cyclically.
    "episodes": ({"perTrial": (COUNT, 3), "seeds": (SEEDS, [0])}, {}),
    "worker": WORKER,
    "principal": (
        agent(hours=(POSITIVE, 2.5), helpers=(COUNT, 8), notice=(TEXT, None)),
        REQUIRED,
    ),  # notice: every session's NOTICE.md
    "sim": SIM,
    "capacity": CAPACITY,  # trials at once
    "policy": (
        {
            "maxAttempts": (COUNT, 1),
            # A backtest: a task a practice trial solved passes only once the next version, with its global payload alone (no
            # task part), succeeds in one episode on a starting state no trial of it has seen; a failed backtest reopens it.
            # Without it, a task is solved once a practice trial succeeded.
            "backtest": (BOOL, True),
            "batches": (("a list of positive integers", listed(COUNT[1])), None),  # first batches of tasks
            "cycleS": (POSITIVE, 30),
            "maxEpisodes": (COUNT, None),  # episodes of scored trials
            "maxVersions": (COUNT, None),
            "deadline": (DEADLINE, None),
        },
        {},
    ),
}


def parse(value):
    """The campaign with its defaults, as attributes; raises ValueError naming every problem. Its tasks are task names,
    each defined in `definitions`."""
    problems = []
    campaign = schema.fields(value, CAMPAIGN, "", problems)
    if not problems:
        campaign.definitions = tasks_of(campaign.tasks)
        if len(campaign.definitions) < len(campaign.tasks):
            problems.append("tasks: task names must be unique")
        campaign.tasks = list(campaign.definitions)
        seeds = campaign.episodes.seeds
        if isinstance(seeds, dict):
            problems += [
                f"episodes.seeds: no seeds for {task}" for task in campaign.tasks if task not in seeds
            ]
    if problems:
        raise ValueError("\n".join(problems))
    return campaign


def load(file):
    return schema.load(file, parse)
