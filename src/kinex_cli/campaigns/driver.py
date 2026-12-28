"""A campaign's loop, whatever it practises: the process that runs the campaign is its
driver, the one holder of driver.pid. Each cycle it reads the campaign's files, decides
and starts jobs; what it decides is its mode's (the mode's controller.py). What every
mode's loop does is here: jobs that ended are reported and what they left running is
removed, a job that left no verdict is tried again after a doubling delay, and episodes
start one per free slot, one a ramp, each on the least occupied GPU."""

import time

from .execution.sandbox import containers_of, remove_containers
from .execution.sim import recover_simulators
from .jobs import Job, last_line, locked, now, seconds, start_job

# A job that left no verdict (the simulator, the sandbox or the model API failed) is retried this many times, after a
# doubling delay from RETRY_S. Each run of the driver retries afresh: a stop or an outage does not use a job up.
RETRIES, RETRY_S = 2, 60


def running(job):
    return job.state == "running"


def scored(job):
    return bool(job.result and job.result["scored"])


def success(job):
    return bool(job.result and job.result["success"])


def episodes(jobs):
    return sum(
        len([episode for episode in job.result["episodes"] if not episode.get("error")])
        for job in jobs
        if scored(job)
    )


def driver_pid(layout):
    """The driver holds a lock on driver.pid while it runs, and names itself in it."""
    with open(layout.pid) as file:
        pid = file.read().strip() if locked(file) else ""
        return int(pid) if pid.isdigit() else None


def heading(layout):
    """The first line of a campaign's status: where it is kept, whether its driver runs, and what the driver said last."""
    pid = driver_pid(layout)
    return f"{layout.dir}: driver {f'{pid} running' if pid else 'not running'}; last: {last_line(layout.log)}"


class Driver:
    # What a slot of the campaign's capacity holds, as the driver's first line says it.
    SLOTS = "episodes"

    def __init__(self, campaign, layout, state, gpus, sandbox, log, seen):
        self.campaign, self.layout, self.state, self.gpus, self.sandbox, self.log = (
            campaign,
            layout,
            state,
            gpus,
            sandbox,
            log,
        )
        self.capacity = campaign.capacity or max(len(gpus), 1)
        # When the last episode started, for the ramp; the jobs whose end has been logged; when this run of the driver
        # started: the jobs it retries are its own; whether a retry waits for its delay.
        self.last_start, self.seen, self.started, self.waiting = 0, seen, now(), False

    def report(self, jobs):
        for job in jobs:
            if running(job) or job.id in self.seen:
                continue
            self.seen.add(job.id)
            # A killed job leaves its Docker child running: bubblewrap's dies with its parent, a container does not.
            if job.state == "abandoned" and job.claim and self.sandbox == "docker":
                remove_containers(containers_of(job.claim["pid"]))
            outcome = (
                "abandoned: its process is gone without a result"
                if job.state == "abandoned"
                else last_line(job.dir / "job.log")
            )
            self.log(f"{job.id} ended: {outcome}")
        for outcome in recover_simulators(jobs, self.campaign.sim.command):
            self.log(outcome)

    def unscored(self, jobs, verdict=scored):
        """Those of `jobs` that this run of the driver started and that ended without a verdict."""
        return [
            job
            for job in jobs
            if not running(job)
            and not verdict(job)
            and (job.claim or {}).get("startedAt", "") >= self.started
        ]

    def due(self, failures):
        """Whether what left `failures`, its earlier jobs without a verdict, may be tried again now: not after RETRIES of
        them, and not before its delay."""
        if len(failures) > RETRIES:
            return False
        ended = max(
            [0] + [seconds((job.result or {}).get("endedAt") or job.claim["startedAt"]) for job in failures]
        )
        ready = not failures or time.time() - ended >= RETRY_S * 2 ** (len(failures) - 1)
        self.waiting = self.waiting or not ready
        return ready

    def open(self, wants, jobs, place, describe):
        """Starts the wanted episodes that fit, taking them from `wants` in order: one per free slot of the capacity, one a
        ramp, each on the GPU with the fewest running. `jobs` are the jobs that hold a slot while they run, which the
        started ones join; `place(input)` is the folder and prefix of an input's job, `describe(input)` its line in the log.
        Returns when to come back sooner than a cycle, if a wanted episode only waits for the ramp."""
        free = self.capacity - len([job for job in jobs if running(job)])
        ramp = self.campaign.sim.rampS
        while wants and free > 0 and time.time() - self.last_start >= ramp:

            def load(gpu):
                return len([job for job in jobs if running(job) and job.input.get("gpu") == gpu])

            gpu = min(self.gpus, key=load, default=None)
            input = {**wants.pop(0), **({"gpu": gpu} if gpu else {})}
            dir = start_job(self.layout, *place(input), input)
            jobs.append(Job(dir.name, dir, input, None, None, "running"))
            self.last_start = time.time()
            free -= 1
            self.log(f"{dir.name}: {describe(input)}{f', GPU {gpu}' if gpu else ''}")
            if ramp:
                break
        return ramp if wants and free > 0 else None

    def cycle(self):
        """One pass of the loop: why the campaign is over, if it is, and when to come back sooner than a cycle."""
        raise NotImplementedError
