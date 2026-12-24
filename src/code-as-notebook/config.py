"""campaign.json: the tasks a campaign learns, one episode of each a pass, and how its
notebook is kept. docs/code-as-notebook.md describes every field."""
import schema
from schema import CAPACITY, COUNT, POSITIVE, REQUIRED, SEEDS, SIM, TEXT, WORKER, integer, listed, tasks_of

CAMPAIGN = {
    "tasks": (("a non-empty list of kinex-sim task ids", listed(lambda value: isinstance(value, str) and value != "", 1)), REQUIRED),
    "episodes": ({"seeds": (SEEDS, [0])}, {}),  # pass k practises each task on its k-th seed, cyclically
    "worker": WORKER,  # the agent of the episodes and, going on from them, of the debriefs
    "debrief": ({
        "timeoutS": (COUNT, 3600),
        "embodiment": (TEXT, None),  # what every task of the benchmark shares, as each debrief is told it
    }, {}),
    "sim": SIM,
    "capacity": CAPACITY,  # episodes at once, which only a round of more than one place uses
    # AMP's study, with its defaults: one pass in a random order, one place a round.
    "policy": ({
        "seed": (("an integer", integer), 20261027),  # of the order
        "epochs": (COUNT, 1),  # passes over the tasks, each in an order of its own
        "roundSize": (COUNT, 1),  # places practised at once from one notebook, then debriefed one after another
        "maxBytes": (COUNT, 120_000),
        "cycleS": (POSITIVE, 30),
    }, {}),
}


def parse(value):
    """The campaign with its defaults, as attributes; raises ValueError naming every problem."""
    problems = []
    campaign = schema.fields(value, CAMPAIGN, "", problems)
    if not problems:
        campaign.definitions = tasks_of(campaign.tasks)
        if len(campaign.definitions) < len(campaign.tasks):
            problems.append("tasks: a task is listed twice")
        problems += schema.seedless(campaign.tasks, campaign.episodes.seeds)
    if problems:
        raise ValueError("\n".join(problems))
    return campaign


def load(file):
    return schema.load(file, parse)
