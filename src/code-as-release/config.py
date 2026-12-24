"""campaign.json: the tasks a campaign practises, the scenes it collects and validates on,
and its rounds. docs/code-as-release.md describes every field."""
import schema
from schema import CAPACITY, COUNT, POSITIVE, REQUIRED, SEEDS, SIM, WORKER, listed, tasks_of

NAMES = ("a non-empty list of kinex-sim task ids", listed(lambda value: isinstance(value, str) and value != "", 1))
VALIDATION_SEEDS = 3

CAMPAIGN = {
    "tasks": (NAMES, REQUIRED),
    # The groups of tasks a candidate must not get worse on, each on its own; by default all tasks are one.
    "groups": (("an object of lists of tasks", lambda value: isinstance(value, dict) and all(map(NAMES[1], value.values()))), None),
    "episodes": ({
        "collection": (SEEDS, [0]),  # round k collects one episode of each task on its k-th seed, cyclically
        "validation": (SEEDS, [1, 2, 3]),  # both releases run every task on every one
    }, {}),
    "worker": WORKER,  # the agent of the episodes and of the reflections
    "reflection": ({"timeoutS": (COUNT, 5400), "episodes": (COUNT, 12)}, {}),  # the newest collected episodes it reads
    "sim": SIM,
    "capacity": CAPACITY,  # episodes at once
    "policy": ({"rounds": (COUNT, 2), "actionRatio": (POSITIVE, 1.15), "cycleS": (POSITIVE, 30)}, {}),
}


def seeds_of(seeds, task):
    return seeds[task] if isinstance(seeds, dict) else seeds


def parse(value):
    """The campaign with its defaults, as attributes; raises ValueError naming every problem. `group` names each task's."""
    problems = []
    campaign = schema.fields(value, CAMPAIGN, "", problems)
    if not problems:
        campaign.definitions = tasks_of(campaign.tasks)
        if len(campaign.definitions) < len(campaign.tasks):
            problems.append("tasks: a task is listed twice")
        groups = campaign.groups or {"all": campaign.tasks}
        campaign.group = {task: name for name, tasks in groups.items() for task in tasks}
        if sorted(task for tasks in groups.values() for task in tasks) != sorted(campaign.tasks):
            problems.append("groups: every task must be in exactly one group")
        collection, validation = campaign.episodes.collection, campaign.episodes.validation
        left_out = schema.seedless(campaign.tasks, collection) + schema.seedless(campaign.tasks, validation)
        problems += dict.fromkeys(left_out)
        for task in [] if left_out else campaign.tasks:
            held = set(seeds_of(validation, task))
            if len(held) < VALIDATION_SEEDS:
                problems.append(f"episodes.validation: {task} needs at least {VALIDATION_SEEDS} seeds")
            if held & set(seeds_of(collection, task)):
                problems.append(f"episodes: {task} is collected and validated on the same seed")
    if problems:
        raise ValueError("\n".join(problems))
    return campaign


def load(file):
    return schema.load(file, parse)
