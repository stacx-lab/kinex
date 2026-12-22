"""One driver starts trials and principals. In rounds the principal waits for every
open task and trials wait for the principal. Asynchronously both can run at once.
A trial keeps its launch version and a principal keeps its input trial IDs. The
publication that includes a practice result unlocks that task's retry or backtest.
The campaign ends when nothing runs and nothing can start."""
import json
import re
import time

from driver import RETRIES, Driver, episodes, running, scored, success
from jobs import jobs_in, last_line, now, read_json, seconds, start_job, write_json
from library import schedule, versions

PRACTICE = re.compile(r"V\d+")
BACKTEST = "back-"


def practice(trial):
    return PRACTICE.fullmatch(trial.input["label"]) is not None


def backtest(trial):
    return trial.input["label"].startswith(BACKTEST)


def failed(job):
    return job.state == "abandoned" or (job.state == "finished" and not job.result.get("version") and not job.result.get("problems"))


def published(principals):
    return [job for job in principals if job.result and job.result.get("version")]


def studied(trials):
    """The trials a principal reads and the curve counts: practice and backtests."""
    return [trial for trial in trials if practice(trial) or backtest(trial)]


def standing(trials, backtests):
    """Each task's standing, from its practice successes and scored backtests in the order they started, with the label
    of the trial that set it: ("solved", label) once the task counts as solved, and with `backtests` ("due", version)
    after a practice success with `version`, which waits for a backtest with a newer one. A failed backtest leaves the
    task open: it has no entry."""
    found = {}
    for trial in sorted(trials, key=lambda trial: trial.id):
        task = trial.input["task"]
        if practice(trial) and success(trial):
            found[task] = ("due" if backtests else "solved", trial.input["label"])
        elif backtests and backtest(trial) and scored(trial):
            if success(trial):
                found[task] = ("solved", trial.input["label"])
            else:
                found.pop(task, None)
    return found


def seeds_for(campaign, task, start=0):
    """The starting states of a trial's episodes: the task's seeds in order from `start`, the episodes its earlier
    trials ran, cyclically."""
    seeds = campaign.episodes.seeds
    seeds = seeds[task] if isinstance(seeds, dict) else seeds
    return [seeds[(start + k) % len(seeds)] for k in range(campaign.episodes.perTrial)]


def async_trigger(policy, last, fresh, active):
    """Count scored trials since the last snapshot, draining a smaller remainder once no trial can run."""
    previous = set(last.input["trials"]) if last else set()
    count = sum(trial.id not in previous for trial in fresh)
    if count >= (policy.then if last else policy.first):
        return f"{count} new trial{'s' if count != 1 else ''}"
    if count and not active:
        return "no trials left to run"
    return None


class Controller(Driver):
    SLOTS = "trials"

    def __init__(self, campaign, layout, state, *more):
        super().__init__(campaign, layout, state or {"opened": [], "batch": 0}, *more)

    def admit(self, manifest, plan, last, quiet, gave_up):
        """Open each batch once. Warm-up belongs to the first principal, independently of the publication that opens
        the next batch. On restart both can be due together."""
        state, policy = self.state, self.campaign.policy
        batches, asynchronous = policy.batches, policy.asynchronous
        if batches is None:
            state["opened"] = list(self.campaign.tasks)
            return
        remaining = [task for task in self.campaign.tasks if task not in state["opened"]]
        if not remaining:
            return
        version = manifest["version"]
        if asynchronous:
            # Track the publication and a possible exhausted session separately. Another session can start on the
            # same version, and a restart can observe a publication before any older trials have ended.
            advance = version != state.get("batchVersion") or (gave_up and last.id != state.get("batchFailure"))
        else:
            if not quiet:
                return
            since = state.get("batchOpenedAt")
            advance = not since or manifest["createdAt"] > since
            advance = advance or (gave_up and (last.result or {}).get("endedAt", "") > since)
        ordered = [task for task in plan["next"] if task in remaining] + [task for task in remaining if task not in plan["next"]]

        def open_group(size, name, **changes):
            opening = ordered[:size]
            del ordered[:size]
            state.update(opened=state["opened"] + opening, **changes)
            write_json(self.layout.state, state)
            self.log(f"{name} opened with {version}: {', '.join(opening)}")

        if asynchronous and asynchronous.warmup and last and state["batch"] == 1 and not state.get("warmup"):
            open_group(asynchronous.warmup, "warm-up", warmup=True)
        if ordered and advance:
            index = state["batch"]
            size = batches[index] if index < len(batches) else len(ordered)
            changes = {"batchVersion": version, "batchFailure": last.id if gave_up else None} if asynchronous else {}
            open_group(size, f"batch {index + 1}", batch=index + 1, batchOpenedAt=now(), **changes)

    def cycle(self):
        """One pass of the loop: why the campaign is over, if it is, and when to come back sooner than a cycle."""
        campaign, layout, state = self.campaign, self.layout, self.state
        policy = campaign.policy
        asynchronous = policy.asynchronous
        trials, principals = jobs_in(layout.trials), jobs_in(layout.principals)
        self.report(trials + principals)
        self.waiting = False
        libraries = versions(layout.libraries)
        version = libraries[-1]
        library = layout.libraries / version
        manifest = read_json(library / "manifest.json")
        plan = schedule(library)
        practised = [trial for trial in trials if practice(trial)]
        evidence = studied(trials)
        found = standing(trials, policy.backtest)

        # Each async snapshot includes the full history. The published library identifies its snapshot even
        # between publication and the principal writing its result.
        if asynchronous:
            shipped = [job for job in principals if job.id == manifest["origin"]]
            distilled = len(libraries) - 1
        else:
            shipped = published(principals)
            distilled = len(shipped)
        distilled_from = {id for job in shipped for id in job.input["trials"]}
        fresh = [trial for trial in evidence if scored(trial) and trial.id not in distilled_from]

        # A newer version can miss a late practice result. Its retry or backtest waits for inclusion.
        # A failed backtest reopens practice immediately.
        blocked = {trial.input["task"] for trial in fresh if practice(trial)} if asynchronous else set()
        busy = {trial.input["task"] for trial in trials if running(trial)} if asynchronous else set()
        awaiting = {task: label for task, (stood, label) in found.items() if stood == "due"}
        solved = {task for task, (stood, _) in found.items() if stood == "solved"}
        unsolved = [task for task in campaign.tasks if task not in solved]
        back = BACKTEST + version
        testing = [task for task in campaign.tasks if task in awaiting and awaiting[task] != version and task not in blocked]
        late = policy.deadline is not None and time.time() >= seconds(policy.deadline)
        # At the episode limit or deadline nothing new starts. The version limit applies only to principals.
        budget = late or (policy.maxEpisodes is not None and episodes(trials) >= policy.maxEpisodes)
        last = principals[-1] if principals else None
        distilling = bool(last) and running(last)
        # Never retry a fixed snapshot that already published.
        failure = bool(last) and failed(last) and last not in shipped
        retried = next((index for index, job in enumerate(reversed(principals)) if not failed(job) or not job.input.get("retryOf")), len(principals))
        # The principal gave up on this version: the gate refused its library, or its session failed every retry.
        gave_up = bool(last) and not running(last) and (bool(last.result and last.result.get("problems")) or (failure and retried >= RETRIES))

        quiet = not distilling and not any(map(running, practised))
        self.admit(manifest, plan, last, quiet, gave_up)
        open_tasks = [task for task in unsolved if task in state["opened"] and task not in awaiting]
        unheld = [task for task in open_tasks if task not in plan["hold"]]
        unopened = len(state["opened"]) < len(campaign.tasks)
        paused = budget or (distilling and not asynchronous)
        eligible = unheld if asynchronous or unheld or unopened else open_tasks
        if paused:
            eligible = []

        # Trials: practice with the newest version, and backtests.
        own = lambda task, label: [trial for trial in trials if trial.input["task"] == task and trial.input["label"] == label]
        # A task's trials under a label that left no verdict, and whether it may start another now.
        unscored = lambda task, label: self.unscored(own(task, label))
        due = lambda task, label: self.due(unscored(task, label))
        # A task's trials that took starting states of its own, practice and backtests, and the first state not taken yet: a
        # scored trial took the episodes it ran, a running one all of its own.
        taken = lambda task: [trial for trial in evidence if trial.input["task"] == task and (running(trial) or scored(trial))]
        start_of = lambda before: sum(len(trial.result["episodes"]) if scored(trial) else len(trial.input["seeds"]) for trial in before)

        def practice_trials(tasks):
            wants = []
            for task in tasks:
                if task in busy or task in blocked:
                    continue
                mine = own(task, version)
                counted = len([trial for trial in mine if running(trial) or scored(trial)])
                if any(map(success, mine)) or counted >= policy.maxAttempts or not due(task, version):
                    continue
                before = taken(task)
                limit = counted + 1 if asynchronous else policy.maxAttempts
                wants += [{"kind": "trial", "task": task, "label": version, "attempt": len(before) + k - counted + 1,
                           "seeds": seeds_for(campaign, task, start_of(before) + (k - counted) * campaign.episodes.perTrial),
                           "timeoutS": campaign.worker.timeoutS} for k in range(counted, limit)]
            return wants

        wants = practice_trials(eligible)
        # A backtest: one episode with the global payload alone, on the task's next starting state.
        for task in [] if paused else testing:
            if task in busy or any(running(trial) or scored(trial) for trial in own(task, back)) or not due(task, back):
                continue
            before = taken(task)
            wants.append({"kind": "trial", "task": task, "label": back, "attempt": len(before) + 1,
                          "seeds": seeds_for(campaign, task, start_of(before))[:1], "timeoutS": campaign.worker.timeoutS})

        # Decide whether to distill before releasing any held tasks.
        maxed = policy.maxVersions is not None and distilled >= policy.maxVersions
        retry = failure and retried < RETRIES
        reason = None
        active = any(map(running, trials)) or bool(wants) or self.waiting
        # If only eligible backtests remain, wait for their verdicts before spending another version.
        needs_version = not asynchronous or bool(set(unsolved).difference(testing))
        if not distilling and not maxed and not budget and needs_version:
            if retry:
                reason = f"retry after {last.id} failed"
            elif asynchronous:
                reason = async_trigger(asynchronous, last, fresh, active)
            elif fresh:
                practising = (any(running(trial) and (practice(trial) or backtest(trial)) for trial in trials)
                              or any(want["label"] in (version, back) for want in wants))
                reported = lambda task, label=version: any(map(scored, own(task, label))) or len(unscored(task, label)) > RETRIES
                pending = bool(eligible) or unopened or bool(awaiting)
                news = not last or bool((last.result or {}).get("version")) or any(
                    trial.result["endedAt"] > (last.claim or {}).get("startedAt", "") for trial in fresh)
                if pending and news and not practising and all(map(reported, eligible)) and all(reported(task, back) for task in testing):
                    reason = "every open task has reported"

        # A blocked task can remain unheld at the version limit. Try held tasks only if we would otherwise stop.
        if asynchronous and not (budget or unopened or active or distilling or reason):
            wants = practice_trials(task for task in open_tasks if task in plan["hold"])

        wants.sort(key=lambda want: want["attempt"])
        soon = self.open(wants, trials, lambda input: (layout.trials, "t"),
                         lambda input: f"{input['task']} with {input['label']}, attempt {input['attempt']}")
        if reason:
            self.distill(version, trials, evidence, fresh, reason, last if retry else None)

        # curve.jsonl gains a point whenever the episodes or the tasks solved change.
        curve = {"episodes": episodes(evidence), "solved": len(solved)}
        point = json.loads(last_line(layout.dir / "curve.jsonl") or "{}")
        if {key: point.get(key) for key in curve} != curve:
            with open(layout.dir / "curve.jsonl", "a") as file:
                file.write(json.dumps({"at": now(), "version": version, **curve}) + "\n")
        if any(map(running, trials)) or distilling or reason or wants or self.waiting:
            return None, soon
        why = (("every task passed its backtest" if policy.backtest else "every task solved") if not unsolved else "deadline reached" if late
               else "episode budget reached" if budget else "version budget reached" if maxed
               else f"stalled: nothing left to try for {', '.join(unsolved)} under {version}")
        return f"{why}: {len(solved)}/{len(campaign.tasks)} tasks after {curve['episodes']} episodes, {distilled} distilled versions", None

    def distill(self, version, trials, evidence, fresh, reason, retry):
        """An async retry keeps its original snapshot. Late trials belong to a later principal."""
        asynchronous = self.campaign.policy.asynchronous
        if asynchronous and retry:
            input = dict(retry.input)
        else:
            input = {"kind": "principal", "base": version, "trials": [trial.id for trial in evidence if scored(trial)],
                     "fresh": [trial.id for trial in fresh]}
            if asynchronous:
                input["opened"] = self.state["opened"]
                input["running"] = {trial.input["task"]: trial.input["label"] for trial in trials if running(trial)}
        if retry:
            input["retryOf"] = retry.id
        dir = start_job(self.layout, self.layout.principals, "p", input)
        self.log(f"{dir.name}: principal on {len(input['trials'])} trials ({len(input['fresh'])} new) from {input['base']}: {reason}")
