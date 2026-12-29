"""A program is what a campaign makes: `.kinex/programs/policy.py`, which does the whole
task by itself when exec runs it from the start of a fresh episode, with what it needs.
A version P<n> is what one worker left: payload/ holds its programs, kinex.lib modules,
skills and notes in Kinex's own folder names, so installing it is a copy. P0 is what the
campaign's workspace held when the campaign began. A version is never edited, and each
but P0 names the one its worker started from.

How a program did is what the simulator said of the episodes it was run in by itself,
one a seed. Programs are ranked by the episodes they pass (the task done without a
collision), then those they succeed in, then the simulator's reward, then by fewer
collisions, and last by the world time of their successful episodes."""

from pathlib import Path

from .. import store
from ..jobs import copy, read_json
from ..store import payload

PROGRAM = "policy.py"
PARTS = ("programs", "lib", "skills", "memos")
# What a program runs from: two versions with the same files there run the same.
CODE = ("programs", "lib")
# The note a worker finds of how the program it starts from did, which is the campaign's and not the program's.
EVALUATIONS = "evaluations.md"


def versions(programs):
    return store.versions(programs, "P")


def manifests(programs):
    return [read_json(Path(programs) / version / "manifest.json") for version in versions(programs)]


def runnable(manifest):
    return not manifest.get("problems")


def problems(root, python):
    """Why the program in `root`, a payload, cannot be run: there is none, or its code does not compile."""
    if not (root / "programs" / PROGRAM).is_file():
        return [f"no program: a campaign's is .kinex/programs/{PROGRAM}"]
    sources = [file for file in store.tree(root) if file.endswith(".py") and file.split("/")[0] in CODE]
    parsed = store.parsed(root, sources, python)
    return [
        f"{file}: does not compile: {parsed[file]['error']}" for file in sources if "error" in parsed[file]
    ]


def publish(programs, kinex, manifest, python=None):
    """Publishes what the Kinex folder `kinex` keeps as the next version; one that cannot be run says why in its manifest."""

    def fill(staging):
        for part in PARTS:
            (payload(staging) / part).mkdir(parents=True)
            if (kinex / part).is_dir():
                copy(
                    kinex / part,
                    payload(staging) / part,
                    lambda folder, names: [
                        name
                        for name in names
                        if name == store.CACHE or (folder == str(kinex / "memos") and name == EVALUATIONS)
                    ],
                )
        found = problems(payload(staging), python)
        return {"problems": found} if found else {}

    return store.publish(programs, "P", fill, manifest)


def install(program, workspace):
    """Installs a version into a workspace, as a worker starts from it and as a user installs it; returns its files."""
    store.install(payload(program), workspace, PARTS)
    return [file for file in store.tree(payload(program)) if (payload(program) / file).is_file()]


def collisions(episode):
    """How often the robot pressed on something other than what it works on, where the simulator counts it."""
    count = (episode.get("measures") or {}).get("collisions")
    return count if isinstance(count, (int, float)) and not isinstance(count, bool) else 0


def passed(episode):
    """An episode a program passed: the task done, and nothing pressed on that must not be."""
    return episode["success"] and collisions(episode) == 0


def judged(evaluations, program, seeds, holdout=False):
    """The latest judged episode of a program on each of `seeds`, held-out ones or the others, by seed."""
    found = {}
    for job in evaluations:
        input = job.input
        if (
            input["program"] == program
            and bool(input.get("holdout")) == holdout
            and input["seed"] in seeds
            and job.result
            and job.result["scored"]
        ):
            found[input["seed"]] = {"id": job.id, **job.result["episodes"][-1]}
    return dict(sorted(found.items()))


def _mean(values):
    return sum(values) / len(values) if values else None


def score(evaluations, program, seeds, holdout=False):
    """How a program did over `seeds`: reward is its mean over the judged episodes, worldS over the successful ones."""
    episodes = list(judged(evaluations, program, seeds, holdout).values())
    return {
        "program": program,
        "judged": len(episodes),
        "seeds": len(seeds),
        "passes": len([episode for episode in episodes if passed(episode)]),
        "successes": len([episode for episode in episodes if episode["success"]]),
        "reward": _mean([episode["reward"] for episode in episodes if episode.get("reward") is not None]),
        "collisions": sum(map(collisions, episodes)),
        "worldS": _mean(
            [
                episode["worldS"]
                for episode in episodes
                if episode["success"] and episode.get("worldS") is not None
            ]
        ),
    }


def rank(found):
    """Sorts a score before the scores it is better than."""
    return (
        -found["passes"],
        -found["successes"],
        -(found["reward"] or 0),
        found["collisions"],
        float("inf") if found["worldS"] is None else found["worldS"],
    )


def best(programs, evaluations, seeds):
    """The best program so far, by its score: the first in rank of those judged on a seed, an earlier one before a later
    one that is no better."""
    scores = [
        score(evaluations, manifest["version"], seeds)
        for manifest in manifests(programs)
        if runnable(manifest)
    ]
    return min([found for found in scores if found["judged"]], key=rank, default=None)


def _seconds(value):
    return "-" if value is None else f"{value:.1f} s"


def _count(number, one):
    return f"{number} {one}{'' if number == 1 else 's'}"


def verdict_text(episode):
    """One judged episode in a few words: its verdict, what was pressed on, how long it took in the world."""
    if episode.get("error"):
        return f"not judged: {episode['error']}"
    pressed = collisions(episode)
    pairs = (episode.get("measures") or {}).get("collision_pairs")
    named = (
        f" ({', '.join(f'{pair} x{count}' for pair, count in pairs.items())})"
        if pressed and isinstance(pairs, dict)
        else ""
    )
    return ", ".join(
        filter(
            None,
            [
                f"{'success' if episode['success'] else 'failure'}{' (wall time ran out)' if episode.get('timeout') else ''}",
                None if episode["success"] else episode.get("reason"),
                episode.get("cause"),
                None
                if episode["success"] or episode.get("reward") is None
                else f"reward {episode['reward']:.2f}",
                f"{_count(pressed, 'collision')}{named}",
                f"{_seconds(episode.get('worldS'))} of world time",
            ],
        )
    )


def score_text(found):
    partly = (
        f" ({found['judged']} of {found['seeds']} seeds judged)" if found["judged"] < found["seeds"] else ""
    )
    return (
        f"{found['passes']}/{found['seeds']} passed, {found['successes']} succeeded, {_count(found['collisions'], 'collision')}, "
        f"{_seconds(found['worldS'])} mean world time of the successes{partly}"
    )
