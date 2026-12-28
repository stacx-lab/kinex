"""The campaign's loop, rsi's H13 controller, as code: each cycle reads the campaign's
files, decides and starts jobs. First trials open in batches, in the order the principal
wrote (schedule.json `next`), each batch once the library was distilled since the last one
opened; `hold` skips tasks the newest version adds nothing for. Every open, unsolved task
gets its trials with the newest version. When all of them have reported and nothing
practises, a principal distills the new evidence into the next version. A task a practice
trial solved is solved once a newer version, with its global payload alone, succeeds in
one episode on a new starting state (its backtest); a failed backtest reopens the task at
once. Without the backtest policy, a practice success solves the task. The campaign ends
when nothing runs and nothing can start."""

import json
import re
import time

from ..driver import RETRIES, Driver, episodes, running, scored, success
from ..jobs import jobs_in, last_line, now, read_json, seconds, start_job, write_json
from .library import schedule, versions

PRACTICE = re.compile(r"V\d+")
BACKTEST = "back-"


def practice(trial):
    return PRACTICE.fullmatch(trial.input["label"]) is not None


def backtest(trial):
    return trial.input["label"].startswith(BACKTEST)


def decided(job):
    """A publication or a gate refusal settles a principal's work on this evidence."""
    return job.result and (job.result.get("version") or job.result.get("problems"))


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


class Controller(Driver):
    SLOTS = "trials"

    def __init__(self, campaign, layout, state, *more):
        super().__init__(campaign, layout, state or {"opened": [], "batch": 0}, *more)

    def cycle(self):
        """One pass of the loop: why the campaign is over, if it is, and when to come back sooner than a cycle."""
        campaign, layout, state, log = self.campaign, self.layout, self.state, self.log
        policy = campaign.policy
        trials, principals = jobs_in(layout.trials), jobs_in(layout.principals)
        self.report(trials + principals)
        self.waiting = False
        version = versions(layout.libraries)[-1]
        library = layout.libraries / version
        created = read_json(library / "manifest.json")["createdAt"]
        plan = schedule(library)
        practised = [trial for trial in trials if practice(trial)]
        evidence = studied(trials)
        found = standing(trials, policy.backtest)
        # Tasks a practice trial solved, each waiting for a backtest with a version newer than the one it was solved with.
        awaiting = {task: label for task, (stood, label) in found.items() if stood == "due"}
        solved = {task for task, (stood, _) in found.items() if stood == "solved"}
        unsolved = [task for task in campaign.tasks if task not in solved]
        back = BACKTEST + version
        testing = [task for task in campaign.tasks if task in awaiting and awaiting[task] != version]
        late = policy.deadline is not None and time.time() >= seconds(policy.deadline)
        # Past a budget or the deadline nothing new starts; the campaign ends when what runs has ended.
        budget = late or (policy.maxEpisodes is not None and episodes(trials) >= policy.maxEpisodes)
        last = principals[-1] if principals else None
        distilling = bool(last) and running(last)
        outcome = (last and last.result) or {}
        retry = last and not distilling and not decided(last)
        attempts = [job for job in principals if job.input["trials"] == last.input["trials"]] if retry else []
        failures = self.unscored(attempts, decided)
        gave_up = outcome.get("problems") or len(failures) > RETRIES

        # Batches, then the tasks open for trials.
        if policy.batches is not None:
            remaining = [task for task in campaign.tasks if task not in state["opened"]]
            since = state.get("batchOpenedAt")
            distilled = (
                not since
                or created > since
                or (gave_up and (outcome.get("endedAt") or last.claim["startedAt"]) > since)
            )
            if remaining and distilled and not any(map(running, practised)) and not distilling:
                ordered = [task for task in plan["next"] if task in remaining] + [
                    task for task in remaining if task not in plan["next"]
                ]
                opening = ordered[
                    : policy.batches[state["batch"]] if state["batch"] < len(policy.batches) else len(ordered)
                ]
                state.update(opened=state["opened"] + opening, batch=state["batch"] + 1, batchOpenedAt=now())
                write_json(layout.state, state)
                log(f"batch {state['batch']} opened with {version}: {', '.join(opening)}")
        else:
            state["opened"] = list(campaign.tasks)
        open_tasks = [task for task in unsolved if task in state["opened"] and task not in awaiting]
        unheld = [task for task in open_tasks if task not in plan["hold"]]
        # Held tasks come back with the next version, or when nothing else is left.
        # Nothing practises while a principal runs: its version may already be published, and a trial started on it would
        # keep the next batch shut until it ends.
        eligible = (
            []
            if budget or distilling
            else unheld
            if unheld or len(state["opened"]) < len(campaign.tasks)
            else open_tasks
        )

        # Trials: practice with the newest version, and backtests.
        def own(task, label):
            return [
                trial for trial in trials if trial.input["task"] == task and trial.input["label"] == label
            ]

        # A task's trials under a label that left no verdict, and whether it may start another now.
        def unscored(task, label):
            return self.unscored(own(task, label))

        def due(task, label):
            return self.due(unscored(task, label))

        # A task's trials that took starting states of its own, practice and backtests, and the first state not taken yet: a
        # scored trial took the episodes it ran, a running one all of its own.
        def taken(task):
            return [
                trial
                for trial in evidence
                if trial.input["task"] == task and (running(trial) or scored(trial))
            ]

        def start_of(before):
            return sum(
                len(trial.result["episodes"]) if scored(trial) else len(trial.input["seeds"])
                for trial in before
            )

        wants = []
        for task in eligible:
            mine = own(task, version)
            counted = len([trial for trial in mine if running(trial) or scored(trial)])
            if any(map(success, mine)) or counted >= policy.maxAttempts or not due(task, version):
                continue
            before = taken(task)
            wants += [
                {
                    "kind": "trial",
                    "task": task,
                    "label": version,
                    "attempt": len(before) + k - counted + 1,
                    "seeds": seeds_for(
                        campaign, task, start_of(before) + (k - counted) * campaign.episodes.perTrial
                    ),
                    "timeoutS": campaign.worker.timeoutS,
                }
                for k in range(counted, policy.maxAttempts)
            ]
        # A backtest: one episode with the global payload alone, on the task's next starting state.
        for task in [] if budget or distilling else testing:
            if any(running(trial) or scored(trial) for trial in own(task, back)) or not due(task, back):
                continue
            before = taken(task)
            wants.append(
                {
                    "kind": "trial",
                    "task": task,
                    "label": back,
                    "attempt": len(before) + 1,
                    "seeds": seeds_for(campaign, task, start_of(before))[:1],
                    "timeoutS": campaign.worker.timeoutS,
                }
            )
        wants.sort(key=lambda want: want["attempt"])
        soon = self.open(
            wants,
            trials,
            lambda input: (layout.trials, "t"),
            lambda input: f"{input['task']} with {input['label']}, attempt {input['attempt']}",
        )

        # The principal, when every eligible task has reported under this version and no practice runs or waits to start.
        practising = any(running(trial) and (practice(trial) or backtest(trial)) for trial in trials) or any(
            want["label"] in (version, back) for want in wants
        )
        published = [job for job in principals if job.result and job.result.get("version")]
        distilled_from = {id for job in published for id in job.input["trials"]}
        fresh = [trial for trial in evidence if scored(trial) and trial.id not in distilled_from]

        def reported(task, label=version):
            return any(map(scored, own(task, label))) or len(unscored(task, label)) > RETRIES

        # A task waiting for its backtest needs a newer version.
        pending = bool(eligible) or len(state["opened"]) < len(campaign.tasks) or bool(awaiting)
        # After a session that published nothing, another needs evidence that one did not have.
        news = (
            not last
            or outcome.get("version")
            or {trial.id for trial in fresh}.difference(last.input["trials"])
        )
        maxed = policy.maxVersions is not None and len(published) >= policy.maxVersions

        def start(reason, retry_of=None):
            input = {
                "kind": "principal",
                "base": version,
                "trials": [trial.id for trial in evidence if scored(trial)],
                "fresh": [trial.id for trial in fresh],
                **({"retryOf": retry_of} if retry_of else {}),
            }
            dir = start_job(layout, layout.principals, "p", input)
            log(
                f"{dir.name}: principal on {len(input['trials'])} trials ({len(input['fresh'])} new) from {version}: {reason}"
            )
            return True

        started = False
        if not distilling and not maxed and not budget:
            if retry and self.due(failures):
                started = start(f"retry after {last.id} failed", last.id)
            elif (
                pending
                and fresh
                and news
                and not practising
                and all(map(reported, eligible))
                and all(reported(task, back) for task in testing)
            ):
                started = start("every open task has reported")

        # curve.jsonl gains a point whenever the episodes or the tasks solved change.
        curve = {"episodes": episodes(evidence), "solved": len(solved)}
        point = json.loads(last_line(layout.dir / "curve.jsonl") or "{}")
        if {key: point.get(key) for key in curve} != curve:
            with open(layout.dir / "curve.jsonl", "a") as file:
                file.write(json.dumps({"at": now(), "version": version, **curve}) + "\n")
        if any(map(running, trials)) or distilling or started or wants or self.waiting:
            return None, soon
        why = (
            ("every task passed its backtest" if policy.backtest else "every task solved")
            if not unsolved
            else "deadline reached"
            if late
            else "episode budget reached"
            if budget
            else "version budget reached"
            if maxed
            else f"stalled: nothing left to try for {', '.join(unsolved)} under {version}"
        )
        return (
            f"{why}: {len(solved)}/{len(campaign.tasks)} tasks after {curve['episodes']} episodes, {len(published)} distilled versions",
            None,
        )
