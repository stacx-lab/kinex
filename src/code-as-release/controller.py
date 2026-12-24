"""The campaign's loop, R2SI's outer loop, as code. A round collects one episode of each task
with the active release; one reflection reads the newest of them and leaves a candidate; then
the active release and the candidate both run every task on the same held-out seeds. The
candidate becomes the active release if no group of tasks got worse, and the next round opens.
What held-out episodes showed is never read by a reflection."""
from config import seeds_of
from driver import RETRIES, Driver, running, scored, success
from jobs import jobs_in, start_job, write_json
from r2si import compare

COLLECTION, VALIDATION = "collection", "validation"


def decided(reflection):
    """A reflection that came to its end, whatever it left; one that failed says only its error."""
    return bool(reflection.result and reflection.result.get("outcome"))


def asked(input):
    """What an episode was started for: two that ask the same are tries of one."""
    return tuple(input[key] for key in ("round", "purpose", "task", "seed", "release"))


def measured(trial):
    """What the comparison reads of an episode. A simulator that scores no progress scores the success alone."""
    episode = trial.result["episodes"][-1]
    reward = episode.get("reward")
    return {"score": 100 * (float(episode["success"]) if reward is None else reward), "success": episode["success"], "actions": episode.get("steps") or 0}


class Controller(Driver):
    def __init__(self, campaign, layout, state, *more):
        super().__init__(campaign, layout, state or {"active": "R0", "rounds": []}, *more)

    def wanted(self, round, purpose, releases):
        """The inputs of a round's episodes for `purpose`: collection on one seed, validation of both releases on all."""
        campaign = self.campaign
        seeds = lambda task: seeds_of(getattr(campaign.episodes, purpose), task)
        chosen = lambda task: [seeds(task)[(round["round"] - 1) % len(seeds(task))]] if purpose == COLLECTION else dict.fromkeys(seeds(task))
        return [{"kind": "trial", "round": round["round"], "purpose": purpose, "task": task, "seed": seed, "release": release,
                 "timeoutS": campaign.worker.timeoutS} for task in campaign.tasks for seed in chosen(task) for release in releases]

    def episodes(self, trials, inputs):
        """Starts those of `inputs` that have no verdict yet: whether any still may get one, when to come back, and by what
        they asked, the trials that have theirs."""
        found, wants = {}, []
        for input in inputs:
            mine = [trial for trial in trials if asked(trial.input) == asked(input)]
            verdict = next(filter(scored, mine), None)
            if verdict:
                found[asked(input)] = verdict
            elif not any(map(running, mine)) and self.due(self.unscored(mine)):
                wants.append(input)
        soon = self.open(wants, trials, lambda input: (self.layout.trials, "t"),
                         lambda input: f"round {input['round']} {input['purpose']}, {input['task']} on seed {input['seed']} with {input['release']}")
        return bool(wants) or self.waiting or any(map(running, trials)), soon, found

    def cycle(self):
        """One pass of the loop: why the campaign is over, if it is, and when to come back sooner than a cycle."""
        layout, state = self.layout, self.state
        trials, reflections = jobs_in(layout.trials), jobs_in(layout.reflections)
        self.report(trials + reflections)
        self.waiting = False
        round = state["rounds"][-1] if state["rounds"] else None
        if not round or round.get("outcome"):
            return self.next_round()

        mine = [reflection for reflection in reflections if reflection.input["round"] == round["round"]]
        reflection = next(filter(decided, mine), None)
        if not reflection:
            # A task whose episode never leaves a verdict is missing from the evidence, and the round goes on without it.
            busy, soon, found = self.episodes(trials, self.wanted(round, COLLECTION, [round["base"]]))
            if busy:
                return None, soon
            if not found:
                return f"stalled: no episode of round {round['round']} left a verdict; {self.summary()}", None
            return self.reflect(round, trials, mine), None

        candidate = reflection.result.get("release")
        if not candidate:
            return self.close(round, reflection.result["outcome"])
        busy, soon, found = self.episodes(trials, inputs := self.wanted(round, VALIDATION, [round["base"], candidate]))
        if busy:
            return None, soon
        if len(found) < len(inputs):
            return f"stalled: {len(inputs) - len(found)} validation episodes of round {round['round']} left no verdict; {self.summary()}", None
        rows = {release: {(trial.input["task"], trial.input["seed"]): measured(trial) for trial in found.values() if trial.input["release"] == release}
                for release in (round["base"], candidate)}
        report = compare(rows[round["base"]], rows[candidate], lambda case: self.campaign.group[case[0]], action_ratio_limit=self.campaign.policy.actionRatio)
        return self.close({**round, "candidate": candidate, "report": report}, "activated" if report["passed"] else "rejected")

    def reflect(self, round, trials, mine):
        """Starts the round's reflection, unless it runs or waits for its next try: why the campaign is over, once it was
        tried often enough."""
        if any(map(running, mine)):
            return None
        failures = self.unscored(mine, decided)
        if self.due(failures):
            newest = sorted((trial for trial in trials if trial.input["purpose"] == COLLECTION and scored(trial)), key=lambda trial: trial.result["endedAt"], reverse=True)
            read = [trial.id for trial in newest[:self.campaign.reflection.episodes]]
            dir = start_job(self.layout, self.layout.reflections, "f", {"kind": "reflection", "round": round["round"], "base": round["base"], "trials": read})
            self.log(f"{dir.name}: reflection of round {round['round']} on {len(read)} episodes, from {round['base']}")
        elif len(failures) > RETRIES:
            return f"stalled: the reflection of round {round['round']} failed {len(failures)} times; {self.summary()}"
        return None

    def close(self, round, outcome):
        state = self.state
        state["rounds"][-1] = {**round, "outcome": outcome}
        if outcome == "activated":
            state["active"] = round["candidate"]
        write_json(self.layout.state, state)
        worse = f" (worse on {', '.join(round['report']['regressions'])})" if outcome == "rejected" else ""
        self.log(f"round {round['round']}: {round.get('candidate', 'no candidate')} {outcome}{worse}; {state['active']} is active")
        return None, 0

    def next_round(self):
        state, number = self.state, len(self.state["rounds"]) + 1
        if number > self.campaign.policy.rounds:
            return f"rounds done: {self.summary()}", None
        state["rounds"].append({"round": number, "base": state["active"]})
        write_json(self.layout.state, state)
        self.log(f"round {number} opened with {state['active']}")
        return None, 0

    def summary(self):
        done = [round for round in self.state["rounds"] if round.get("outcome")]
        return f"{len([round for round in done if round['outcome'] == 'activated'])} of {len(done)} candidates activated; {self.state['active']} is active"
