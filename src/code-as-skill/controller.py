"""The campaign's loop, rsi's H13 controller, as code: each cycle reads the campaign's
files, decides and starts jobs. A task is solved once any practice trial of it
succeeded. First trials open in batches, in the order the principal wrote
(schedule.json `next`), each batch once the library was distilled since the last one
opened; `hold` skips tasks the newest version adds nothing for. Every open, unsolved task
gets its trials with the newest version. When all of them have reported and nothing
practises, a principal distills the new evidence into the next version. Under a backtest
policy a solved task passes only once a newer version, with its global payload alone,
succeeds in one episode on a new starting state; a failed backtest reopens the task at
once. The campaign ends when nothing runs and nothing can start."""
import json
import re
import time

from jobs import Job, jobs_in, last_line, now, read_json, seconds, start_job, write_json
from library import schedule, versions
from sandbox import containers_of, remove_containers
from sim import recover_simulators

# A task's trial that left no verdict (the simulator, the sandbox or the model API failed), and a failed principal
# session, are retried this many times; trials after a doubling delay from RETRY_S. Each run of the driver retries
# afresh: a stop or an outage does not use a task up.
RETRIES, RETRY_S = 2, 60
PRACTICE = re.compile(r"V\d+")
BACKTEST = "back-"


def practice(trial):
    return PRACTICE.fullmatch(trial.input["label"]) is not None


def backtest(trial):
    return trial.input["label"].startswith(BACKTEST)


def running(job):
    return job.state == "running"


def scored(trial):
    return bool(trial.result and trial.result["scored"])


def success(trial):
    return bool(trial.result and trial.result["success"])


def episodes(trials):
    return sum(len([episode for episode in trial.result["episodes"] if not episode.get("error")]) for trial in trials if scored(trial))


def failed(job):
    return job.state == "abandoned" or (job.state == "finished" and not job.result.get("version") and not job.result.get("problems"))


def published(principals):
    return [job for job in principals if job.result and job.result.get("version")]


def standing(trials):
    """Each task's standing under a backtest policy, from its practice successes and scored backtests in the order they
    started: ("solved", version) after a practice success with `version`, which waits for a backtest with a newer one;
    ("passed", label) after a backtest that succeeded. A failed backtest leaves the task open: it has no entry."""
    found = {}
    for trial in sorted(trials, key=lambda trial: trial.id):
        task = trial.input["task"]
        if practice(trial) and success(trial):
            found[task] = ("solved", trial.input["label"])
        elif backtest(trial) and scored(trial):
            if success(trial):
                found[task] = ("passed", trial.input["label"])
            else:
                found.pop(task, None)
    return found


def seeds_for(campaign, task, start=0, seeds=None):
    """The starting states of a trial's episodes: the task's seeds in order from `start`, the episodes its earlier
    trials ran, cyclically; `seeds` is a list for every task or one per task."""
    seeds = seeds or campaign.episodes.seeds
    seeds = seeds[task] if isinstance(seeds, dict) else seeds
    return [seeds[(start + k) % len(seeds)] for k in range(campaign.episodes.perTrial)]


class Driver:
    def __init__(self, campaign, layout, state, gpus, sandbox, log, seen):
        self.campaign, self.layout, self.state, self.gpus, self.sandbox, self.log = campaign, layout, state, gpus, sandbox, log
        self.capacity = campaign.capacity or max(len(gpus), 1)
        # When the last trial started, for the ramp; the jobs whose end has been logged; when this run of the driver
        # started: the trials it retries are its own.
        self.last_start, self.seen, self.started = 0, seen, now()

    def report(self, jobs):
        for job in jobs:
            if running(job) or job.id in self.seen:
                continue
            self.seen.add(job.id)
            # A killed job leaves its Docker child running: bubblewrap's dies with its parent, a container does not.
            if job.state == "abandoned" and job.claim and self.sandbox == "docker":
                remove_containers(containers_of(job.claim["pid"]))
            outcome = "abandoned: its process is gone without a result" if job.state == "abandoned" else last_line(job.dir / "job.log")
            self.log(f"{job.id} ended: {outcome}")
        for outcome in recover_simulators(self.layout.trials, self.campaign.sim.command):
            self.log(outcome)

    def cycle(self):
        """One pass of the loop: why the campaign is over, if it is, and when to come back sooner than a cycle."""
        campaign, layout, state, log = self.campaign, self.layout, self.state, self.log
        policy = campaign.policy
        trials, principals = jobs_in(layout.trials), jobs_in(layout.principals)
        self.report(trials + principals)
        version = versions(layout.libraries)[-1]
        library = layout.libraries / version
        created = read_json(library / "manifest.json")["createdAt"]
        plan = schedule(library)
        practised = [trial for trial in trials if practice(trial)]
        # What a principal reads: practice and backtests.
        studied = [trial for trial in trials if practice(trial) or backtest(trial)]
        found = standing(trials) if policy.backtest else {}
        # Tasks a practice trial solved, each waiting for a backtest with a version newer than the one it was solved with.
        awaiting = {task: label for task, (stood, label) in found.items() if stood == "solved"}
        solved = ({task for task, (stood, _) in found.items() if stood == "passed"} if policy.backtest
                  else {trial.input["task"] for trial in practised if success(trial)})
        unsolved = [task for task in campaign.tasks if task not in solved]
        back = BACKTEST + version
        testing = [task for task in campaign.tasks if task in awaiting and awaiting[task] != version]
        late = policy.deadline is not None and time.time() >= seconds(policy.deadline)
        # Past a budget or the deadline nothing new starts; the campaign ends when what runs has ended.
        budget = late or (policy.maxEpisodes is not None and episodes(trials) >= policy.maxEpisodes)
        last = principals[-1] if principals else None
        distilling = bool(last) and running(last)
        retried = next((index for index, job in enumerate(reversed(principals)) if not failed(job) or not job.input.get("retryOf")), len(principals))
        # The principal gave up on this version: the gate refused its library, or its session failed every retry.
        gave_up = bool(last) and not running(last) and (bool(last.result and last.result.get("problems")) or (failed(last) and retried >= RETRIES))

        # Batches, then the tasks open for trials.
        if policy.batches is not None:
            remaining = [task for task in campaign.tasks if task not in state["opened"]]
            since = state.get("batchOpenedAt")
            distilled = not since or created > since or (gave_up and (last.result or {}).get("endedAt", "") > since)
            if remaining and distilled and not any(map(running, practised)) and not distilling:
                ordered = [task for task in plan["next"] if task in remaining] + [task for task in remaining if task not in plan["next"]]
                opening = ordered[:policy.batches[state["batch"]] if state["batch"] < len(policy.batches) else len(ordered)]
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
        eligible = [] if budget or distilling else unheld if unheld or len(state["opened"]) < len(campaign.tasks) else open_tasks

        # Trials: practice with the newest version first, then its evaluation.
        own = lambda task, label: [trial for trial in trials if trial.input["task"] == task and trial.input["label"] == label]
        unscored = lambda task, label: [trial for trial in own(task, label) if not running(trial) and not scored(trial)
                                        and (trial.claim or {}).get("startedAt", "") >= self.started]
        # A task's trials that took starting states of its own, practice and backtests, and the first state not taken yet: a
        # scored trial took the episodes it ran, a running one all of its own.
        taken = lambda task: [trial for trial in studied if trial.input["task"] == task and (running(trial) or scored(trial))]
        start_of = lambda before: sum(len(trial.result["episodes"]) if scored(trial) else len(trial.input["seeds"]) for trial in before)
        waiting = False

        def due(task, label):
            """Whether a task may start a trial under `label` now: not after RETRIES unscored ones, and not before its delay."""
            nonlocal waiting
            failures = unscored(task, label)
            if len(failures) > RETRIES:
                return False
            ended = max([0] + [seconds((trial.result or {}).get("endedAt") or trial.claim["startedAt"]) for trial in failures])
            ready = not failures or time.time() - ended >= RETRY_S * 2 ** (len(failures) - 1)
            waiting = waiting or not ready
            return ready

        wants = []
        for task in eligible:
            mine = own(task, version)
            counted = len([trial for trial in mine if running(trial) or scored(trial)])
            if any(map(success, mine)) or counted >= policy.maxAttempts or not due(task, version):
                continue
            before = taken(task)
            wants += [{"kind": "trial", "task": task, "label": version, "attempt": len(before) + k - counted + 1,
                       "seeds": seeds_for(campaign, task, start_of(before) + (k - counted) * campaign.episodes.perTrial)}
                      for k in range(counted, policy.maxAttempts)]
        # A backtest: one episode with the global payload alone, on the task's next starting state.
        for task in [] if budget or distilling else testing:
            if any(running(trial) or scored(trial) for trial in own(task, back)) or not due(task, back):
                continue
            before = taken(task)
            wants.append({"kind": "trial", "task": task, "label": back, "attempt": len(before) + 1,
                          "seeds": seeds_for(campaign, task, start_of(before))[:1]})
        wants.sort(key=lambda want: want["attempt"])
        # Every version is evaluated once, oldest first, also one a newer version has replaced.
        evaluation = None if budget else campaign.evaluation
        for name in versions(layout.libraries) if evaluation else []:
            for task in evaluation.tasks:
                label = f"eval-{name}"
                if any(running(trial) or scored(trial) for trial in own(task, label)) or not due(task, label):
                    continue
                wants.append({"kind": "trial", "task": task, "label": label, "attempt": 1, "seeds": seeds_for(campaign, task, seeds=evaluation.seeds)})
        free = self.capacity - len([trial for trial in trials if running(trial)])
        ramp = campaign.sim.rampS
        while wants and free > 0 and time.time() - self.last_start >= ramp:
            load = lambda gpu: len([trial for trial in trials if running(trial) and trial.input.get("gpu") == gpu])
            gpu = min(self.gpus, key=load, default=None)
            input = {**wants.pop(0), **({"gpu": gpu} if gpu else {}), "timeoutS": campaign.worker.timeoutS}
            dir = start_job(layout.trials, "t", input)
            trials.append(Job(dir.name, dir, input, None, None, "running"))
            self.last_start = time.time()
            free -= 1
            log(f"{dir.name}: {input['task']} with {input['label']}, attempt {input['attempt']}{f', GPU {gpu}' if gpu else ''}")
            if ramp:
                break

        # The principal, when every eligible task has reported under this version and no practice runs or waits to start.
        practising = (any(running(trial) and (practice(trial) or backtest(trial)) for trial in trials)
                      or any(want["label"] in (version, back) for want in wants))
        distilled = {id for job in published(principals) for id in job.input["trials"]}
        fresh = [trial for trial in studied if scored(trial) and trial.id not in distilled]
        reported = lambda task, label=version: any(map(scored, own(task, label))) or len(unscored(task, label)) > RETRIES

        # A task waiting for its backtest needs a newer version.
        pending = bool(eligible) or len(state["opened"]) < len(campaign.tasks) or bool(awaiting)
        # After a session that published nothing, another needs evidence that one did not have.
        news = not last or bool((last.result or {}).get("version")) or any(trial.result["endedAt"] > (last.claim or {}).get("startedAt", "") for trial in fresh)
        maxed = policy.maxVersions is not None and len(published(principals)) >= policy.maxVersions

        def start(reason, retry_of=None):
            input = {"kind": "principal", "base": version, "trials": [trial.id for trial in studied if scored(trial)],
                     "fresh": [trial.id for trial in fresh], **({"retryOf": retry_of} if retry_of else {})}
            dir = start_job(layout.principals, "p", input)
            log(f"{dir.name}: principal on {len(input['trials'])} trials ({len(input['fresh'])} new) from {version}: {reason}")
            return True

        started = False
        if not distilling and not maxed and not budget:
            if last and failed(last) and retried < RETRIES:
                started = start(f"retry after {last.id} failed", last.id)
            elif pending and fresh and news and not practising and all(map(reported, eligible)) \
                    and all(reported(task, back) for task in testing):
                started = start("every open task has reported")

        curve = [episodes(studied), len(solved)]
        if state.get("curve") != curve:
            state["curve"] = curve
            write_json(layout.state, state)
            with open(layout.curve, "a") as file:
                file.write(json.dumps({"at": now(), "version": version, "episodes": curve[0], "solved": curve[1]}) + "\n")
        if any(map(running, trials)) or distilling or started or wants or waiting:
            return None, ramp if wants and free > 0 else None
        why = (("every task passed its backtest" if policy.backtest else "every task solved") if not unsolved else "deadline reached" if late
               else "episode budget reached" if budget else "version budget reached" if maxed
               else f"stalled: nothing left to try for {', '.join(unsolved)} under {version}")
        return f"{why}: {len(solved)}/{len(campaign.tasks)} tasks after {curve[0]} episodes, {len(published(principals))} distilled versions", None
