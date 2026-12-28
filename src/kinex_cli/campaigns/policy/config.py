"""campaign.json: the one task a campaign practises, the seeds its programs are run on,
and its rounds. docs/code-as-policy.md describes every field."""

from .. import schema
from ..schema import CAPACITY, COUNT, POSITIVE, REQUIRED, SIM, WORKER, integer, listed, tasks_of

SEEDS = ("a list of non-negative integers", listed(lambda value: integer(value) and value >= 0))

CAMPAIGN = {
    "task": (("a kinex-sim task id", lambda value: isinstance(value, str) and value != ""), REQUIRED),
    "episodes": (
        {
            "seeds": (
                (
                    "a non-empty list of non-negative integers",
                    lambda value: SEEDS[1](value) and len(value) > 0,
                ),
                [0, 1, 2],
            ),  # every program is run on each
            # Seeds no worker practises on and no program is chosen by: the best program is run on them at the end.
            "holdout": (SEEDS, []),
        },
        {},
    ),
    "worker": WORKER,
    "program": ({"timeoutS": (COUNT, 1800)}, {}),  # the wall time a program has when it is run by itself
    "sim": SIM,
    "capacity": CAPACITY,  # episodes at once, trials and evaluations together
    "policy": (
        {
            "rounds": (COUNT, 2),
            "workers": (
                COUNT,
                2,
            ),  # trials a round, each improving the round's base program in an episode of its own
            "cycleS": (POSITIVE, 30),
        },
        {},
    ),
}


def parse(value):
    """The campaign with its defaults, as attributes; raises ValueError naming every problem. Its one task is also its
    `tasks`, defined in `definitions` as every campaign's are."""
    problems = []
    campaign = schema.fields(value, CAMPAIGN, "", problems)
    if problems:
        raise ValueError("\n".join(problems))
    campaign.definitions = tasks_of([campaign.task])
    campaign.tasks = list(campaign.definitions)
    campaign.episodes.seeds = list(dict.fromkeys(campaign.episodes.seeds))
    # A seed that is both is not held out.
    campaign.episodes.holdout = [
        seed for seed in dict.fromkeys(campaign.episodes.holdout) if seed not in campaign.episodes.seeds
    ]
    return campaign


def load(file):
    return schema.load(file, parse)
