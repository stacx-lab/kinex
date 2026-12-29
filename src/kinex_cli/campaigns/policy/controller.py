"""The campaign's loop, as code: each cycle reads the campaign's files, decides and
starts jobs. A round is a few trials, each a worker improving the round's base program
in an episode of its own, on the campaign's seeds in turn. Every program that can be
run is run by itself on every seed, as soon as it exists. A round opens once the one
before it has ended and every program has been run: its base is the best program so
far. After the last round the best program is run on the held-out seeds, which chose
nothing, and the campaign ends."""

from ..driver import Driver, episodes, running, scored
from ..jobs import jobs_in, write_json
from .programs import best, manifests, runnable, score, score_text, versions


def practice_seed(seeds, round, worker):
    """The seed a round's worker practises on: the campaign's seeds in turn, so that workers and rounds meet different ones."""
    return seeds[(round - 1 + worker - 1) % len(seeds)]


class Controller(Driver):
    def __init__(self, campaign, layout, state, *more):
        super().__init__(campaign, layout, state or {"rounds": []}, *more)

    def wanted(self, mine, input):
        """`input` when the job it asks for is to start now: none of `mine`, the jobs that asked the same before, runs or
        left a verdict, and those that left none allow another try."""
        if any(running(job) or scored(job) for job in mine) or not self.due(self.unscored(mine)):
            return []
        return [input]

    def cycle(self):
        """One pass of the loop: why the campaign is over, if it is, and when to come back sooner than a cycle."""
        campaign, layout, state, log = self.campaign, self.layout, self.state, self.log
        policy, seeds, holdout = campaign.policy, campaign.episodes.seeds, campaign.episodes.holdout
        trials, evaluations = jobs_in(layout.trials), jobs_in(layout.evaluations)
        jobs = trials + evaluations
        self.report(jobs)
        self.waiting = False
        round = state["rounds"][-1] if state["rounds"] else None
        own = [trial for trial in trials if round and trial.input["round"] == round["round"]]

        def evaluation(program, seed, held=False):
            mine = [
                job
                for job in evaluations
                if (job.input["program"], job.input["seed"], bool(job.input.get("holdout")))
                == (program, seed, held)
            ]
            return self.wanted(
                mine,
                {
                    "kind": "evaluation",
                    "program": program,
                    "seed": seed,
                    **({"holdout": True} if held else {}),
                    "timeoutS": campaign.program.timeoutS,
                },
            )

        # The round's trials, one a worker, then every program that can be run on every seed.
        wants = []
        for worker, seed in enumerate(round["seeds"] if round else [], 1):
            wants += self.wanted(
                [trial for trial in own if trial.input["worker"] == worker],
                {
                    "kind": "trial",
                    "round": round["round"],
                    "worker": worker,
                    "base": round["base"],
                    "seed": seed,
                    "timeoutS": campaign.worker.timeoutS,
                },
            )
        for manifest in manifests(layout.programs):
            for seed in seeds if runnable(manifest) else []:
                wants += evaluation(manifest["version"], seed)

        def settled():
            return not wants and not any(map(running, jobs)) and not self.waiting

        # A round none of whose trials ran is the setup's failure, not the workers'.
        if settled() and round and not any(map(scored, own)):
            return f"stalled: no trial of round {round['round']} ran; {self.summary(jobs)}", None
        first = best(layout.programs, evaluations, seeds)
        last = len(state["rounds"]) >= policy.rounds
        if settled() and last and first:
            for seed in holdout:
                wants += evaluation(first["program"], seed, True)

        def place(input):
            return (layout.trials, "t") if input["kind"] == "trial" else (layout.evaluations, "e")

        def describe(input):
            return (
                f"round {input['round']} worker {input['worker']} from {input['base']} on seed {input['seed']}"
                if input["kind"] == "trial"
                else f"{input['program']} on {'held-out ' if input.get('holdout') else ''}seed {input['seed']}"
            )

        soon = self.open(wants, jobs, place, describe)
        if not settled():
            return None, soon
        if last:
            held = score(evaluations, first["program"], holdout, True) if first and holdout else None
            found = (
                f"the best program is {first['program']} ({score_text(first)}{f'; held-out seeds: {score_text(held)}' if held else ''})"
                if first
                else "no program was run"
            )
            return f"rounds done: {found}; {self.summary(jobs)}", None
        # The next round: its workers start from the best program, or from the newest while none has been run.
        number = len(state["rounds"]) + 1
        base = first["program"] if first else versions(layout.programs)[-1]
        state["rounds"].append(
            {
                "round": number,
                "base": base,
                "seeds": [practice_seed(seeds, number, worker) for worker in range(1, policy.workers + 1)],
            }
        )
        write_json(layout.state, state)
        log(
            f"round {number} opened from {base}: {policy.workers} workers on seeds {', '.join(map(str, state['rounds'][-1]['seeds']))}"
        )
        return None, 0

    def summary(self, jobs):
        return f"{len(versions(self.layout.programs))} programs after {episodes(jobs)} episodes"
