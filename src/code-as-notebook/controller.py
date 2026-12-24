"""The campaign's loop, AMP's continual practice, as code. A place is one task of one
pass; each pass takes the tasks in a random order of its own. A round practises its
places, one unless policy.roundSize says more, each in one episode from the newest
notebook. When every one of them has a verdict, their debriefs run one after another, each
from the notebook the one before it left, and the next round opens. A debrief that fails
again and again leaves the notebook as it is; a place whose episode never leaves a
verdict stops the campaign, and running it again tries the place again."""
from amp import epoch_order
from driver import RETRIES, Driver, running, scored, success
from jobs import jobs_in, start_job, write_json
from notebook import manifests, versions


def decided(debrief):
    """A debrief that came to its end, whatever it left; one that failed says only its error."""
    return bool(debrief.result and debrief.result.get("outcome"))


class Controller(Driver):
    def __init__(self, campaign, layout, state, *more):
        super().__init__(campaign, layout, state or {"orders": [], "rounds": [], "skipped": []}, *more)
        orders = self.state["orders"]
        if orders and sorted(orders[0]) != sorted(campaign.tasks):
            raise RuntimeError("A campaign's tasks cannot change once it has started: its order is drawn from them")
        orders += [epoch_order(campaign.tasks, campaign.policy.seed, epoch) for epoch in range(len(orders), campaign.policy.epochs)]

    def episode(self, place, base):
        """The input of a place's episode: its task, on the seed of its pass."""
        epoch, at = divmod(place - 1, len(self.campaign.tasks))
        task, seeds = self.state["orders"][epoch][at], self.campaign.episodes.seeds
        seeds = seeds[task] if isinstance(seeds, dict) else seeds
        return {"kind": "trial", "place": place, "task": task, "seed": seeds[epoch % len(seeds)], "base": base,
                "timeoutS": self.campaign.worker.timeoutS}

    def cycle(self):
        """One pass of the loop: why the campaign is over, if it is, and when to come back sooner than a cycle."""
        layout, state = self.layout, self.state
        trials, debriefs = jobs_in(layout.trials), jobs_in(layout.debriefs)
        self.report(trials + debriefs)
        self.waiting = False
        # A version says which place it was learned at, should its debrief have ended before it could say so itself.
        learned = {*state["skipped"], *(debrief.input["place"] for debrief in debriefs if decided(debrief)),
                   *(manifest.get("place") for manifest in manifests(layout.notebooks))}
        round = state["rounds"][-1] if state["rounds"] else {"places": []}
        left = [place for place in round["places"] if place not in learned]
        if not left:
            return self.next_round(trials)

        wants, stuck = [], []
        for place in left:
            mine = [trial for trial in trials if trial.input["place"] == place]
            if any(running(trial) or scored(trial) for trial in mine):
                continue
            failures = self.unscored(mine)
            if self.due(failures):
                wants.append(self.episode(place, round["base"]))
            elif len(failures) > RETRIES:
                stuck.append(f"{mine[-1].input['task']} ({mine[-1].id})")
        soon = self.open(wants, trials, lambda input: (layout.trials, "t"),
                         lambda input: f"place {input['place']}, {input['task']} on seed {input['seed']} with {input['base']}")
        if wants or self.waiting or any(map(running, trials)):
            return None, soon
        if stuck:
            return f"stalled: no episode of {', '.join(stuck)} left a verdict; {self.summary(trials)}", None
        self.debrief(left[0], trials, debriefs)
        return None, None

    def debrief(self, place, trials, debriefs):
        """Starts the debrief of a place, unless it runs or waits for its next try; one tried often enough is given up."""
        mine = [debrief for debrief in debriefs if debrief.input["place"] == place]
        if any(map(running, mine)):
            return
        layout, base = self.layout, versions(self.layout.notebooks)[-1]
        failures = self.unscored(mine, decided)
        if self.due(failures):
            done = sorted(filter(scored, trials), key=lambda trial: trial.input["place"])
            trial = next(trial for trial in done if trial.input["place"] == place)
            dir = start_job(layout, layout.debriefs, "d", {"kind": "debrief", "place": place, "trial": trial.id, "base": base,
                                                           "trials": [trial.id for trial in done]})
            self.log(f"{dir.name}: debrief of place {place}, {trial.id}, from {base}")
        elif len(failures) > RETRIES:
            self.state["skipped"].append(place)
            write_json(layout.state, self.state)
            self.log(f"place {place}: its debrief failed {len(failures)} times; the notebook stays {base}")

    def next_round(self, trials):
        """Opens the next places, all of one pass, from the newest notebook."""
        campaign, state = self.campaign, self.state
        each, last = len(campaign.tasks), state["rounds"][-1]["places"][-1] if state["rounds"] else 0
        if last >= each * campaign.policy.epochs:
            return f"every task learned: {self.summary(trials)}", None
        end = min(last + campaign.policy.roundSize, (last // each + 1) * each)
        base = versions(self.layout.notebooks)[-1]
        state["rounds"].append({"round": len(state["rounds"]) + 1, "epoch": last // each + 1, "places": list(range(last + 1, end + 1)), "base": base})
        write_json(self.layout.state, state)
        return None, 0

    def summary(self, trials):
        done = [trial for trial in trials if scored(trial)]
        return f"{len(done)} episodes, {len(list(filter(success, done)))} successes; the notebook is {versions(self.layout.notebooks)[-1]}"
