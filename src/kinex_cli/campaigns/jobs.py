"""A campaign keeps everything in its workspace's .kinex/<mode>/, whatever it practises:
  campaign.json (as its last run started)  state.json  driver.log  driver.pid (its one driver)
  <jobs>/<prefix><n>/  input.json claim.json result.json job.log, and what the job keeps
  python/              the Kinex Python environment every child shares
and what its mode keeps beside these: the versions of what it makes, and its jobs by kind.

A job is one detached process doing one piece of work in a folder of its own: the driver
writes input.json and starts it, the job holds claim.json locked until it exits, and
result.json marks it finished. A job without a result or a live claim was abandoned. Jobs
outlive the driver and share state with it only through files: a JSON file is either
absent or complete, and a folder is reserved by creating it."""

import fcntl
import json
import os
import shutil
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

from . import COMMAND
from .execution.native import reported, turns


def campaign_layout(folder, folders=(), jobs=()):
    """A campaign's files in `folder`, named as its mode: `folders` are what the mode keeps there, `jobs` those of them
    that hold its jobs."""
    root = Path(folder).resolve()
    return SimpleNamespace(
        name=root.name,
        dir=root,
        config=root / "campaign.json",
        state=root / "state.json",
        log=root / "driver.log",
        pid=root / "driver.pid",
        python=root / "python",
        jobs=[root / name for name in jobs],
        **{name: root / name for name in (*folders, *jobs)},
    )


def now(at=None):
    """`at` (now when None) as Kinex stamps time: 2026-12-01T07:00:26.123Z."""
    return (
        datetime.fromtimestamp(time.time() if at is None else at, UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def seconds(stamp):
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()


def entries(folder):
    return sorted(os.listdir(folder)) if os.path.isdir(folder) else []


def read_json(file):
    return json.loads(Path(file).read_text()) if os.path.exists(file) else None


def write_json(file, value):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    temporary = file.with_name(f"{file.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")
    temporary.replace(file)


def last_line(file):
    return (Path(file).read_text().strip().split("\n") if os.path.exists(file) else [""])[-1]


def copy(source, target, ignore=None):
    """Copies a file or a folder, over what `target` holds; links stay links."""
    target.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir() and not source.is_symlink():
        shutil.copytree(source, target, symlinks=True, ignore=ignore, dirs_exist_ok=True)
    else:
        shutil.copy2(source, target, follow_symlinks=False)


def locked(file):
    """The owner holds an exclusive lock until exit, even if the driver goes away."""
    try:
        fcntl.flock(file, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    return False


# Stopping. The driver and each job stop on SIGTERM or SIGINT: a job kills the process
# groups it runs (its session, Kinex's Python preparation) and raises Stopped where it
# next looks, so that a stopped job ends what it started and leaves no result.
STOP = threading.Event()
STOP_GRACE_S = 10
_groups = set()


class Stopped(BaseException):
    """The job was stopped."""


def on_stop():
    """A first SIGTERM or SIGINT stops this process in order; a second one ends it at once."""

    def stop(*_):
        STOP.set()
        for number in (signal.SIGTERM, signal.SIGINT):
            signal.signal(number, signal.SIG_DFL)
        for group in list(_groups):
            _kill(group, signal.SIGTERM)

    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, stop)


def raise_if_stopped():
    if STOP.is_set():
        raise Stopped


def _kill(group, number):
    try:
        os.killpg(group, number)
    except ProcessLookupError:
        pass


def run_group(argv, deadline=None, **options):
    """Runs `argv` in a process group of its own; returns its exit code, or None when it ran past `deadline`."""
    raise_if_stopped()
    child = subprocess.Popen(argv, start_new_session=True, stdin=subprocess.DEVNULL, **options)
    _groups.add(child.pid)
    code, stopping = None, None
    try:
        # A stop sends the group SIGTERM; a group still there STOP_GRACE_S later (a Docker client whose container's first
        # process ignores the signal) is ended below.
        while code is None:
            stopping = stopping or (time.time() if STOP.is_set() else None)
            left = None if deadline is None else deadline - time.time()
            if (left is not None and left <= 0) or (stopping and time.time() - stopping >= STOP_GRACE_S):
                break
            try:
                code = child.wait(1 if left is None else min(1, left))
            except subprocess.TimeoutExpired:
                pass
    finally:
        if child.poll() is None or STOP.is_set():
            _kill(child.pid, signal.SIGTERM)
            try:
                child.wait(1)
            except subprocess.TimeoutExpired:
                _kill(child.pid, signal.SIGKILL)
                child.wait()
        _groups.discard(child.pid)
    raise_if_stopped()
    return code


@dataclass
class Job:
    id: str
    dir: Path
    input: dict
    claim: dict | None
    result: dict | None
    state: str  # running, finished or abandoned


# Reap detached children while this driver is still around.
_started = []


def jobs_in(folder):
    _started[:] = [child for child in _started if child.poll() is None]
    jobs = []
    for id in entries(folder):
        dir = Path(folder) / id
        input = read_json(dir / "input.json")
        if input is None:
            continue
        claim, active = None, False
        if (dir / "claim.json").exists():
            with open(dir / "claim.json") as file:
                claim, active = json.load(file), locked(file)
        # Read the result last: it may have appeared just before the lock was released.
        result = read_json(dir / "result.json")
        jobs.append(
            Job(id, dir, input, claim, result, "finished" if result else "running" if active else "abandoned")
        )
    return jobs


def reserve(folder, prefix):
    """Reserves `<prefix><n>` in `folder` by creating it, so two openers never share an id."""
    folder.mkdir(parents=True, exist_ok=True)
    number = len(entries(folder)) + 1
    while True:
        try:
            (folder / f"{prefix}{number:04d}").mkdir()
            return folder / f"{prefix}{number:04d}"
        except FileExistsError:
            number += 1


def all_jobs(layout):
    """Every job of the campaign, whatever its kind."""
    return [job for folder in layout.jobs for job in jobs_in(folder)]


def start_job(layout, folder, prefix, input):
    """Opens a job folder and starts its process (kinex <mode> job) in a session of its own."""
    dir = reserve(folder, prefix)
    write_json(dir / "input.json", input)
    # Pass the locked file through exec so the job owns it from the instant it starts.
    with open(dir / "claim.tmp", "x") as claim, open(dir / "job.log", "a") as log:
        fcntl.flock(claim, fcntl.LOCK_EX)
        child = subprocess.Popen(
            [*COMMAND, layout.name, "job", dir],
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            pass_fds=(claim.fileno(),),
        )
        _started.append(child)
        json.dump({"pid": child.pid, "startedAt": now()}, claim)
        claim.flush()
        os.rename(claim.name, dir / "claim.json")
    return dir


def stop_job(job):
    """Asks a running job to stop: its process ends its session and stops its simulator itself."""
    if job.state != "running" or not job.claim:
        return False
    with open(job.dir / "claim.json") as claim:
        if not locked(claim):
            return False
        try:
            os.kill(job.claim["pid"], signal.SIGTERM)
        except ProcessLookupError:
            return False
    return True


def sessions(file):
    """The entries of a Kinex session file; a line a session killed at its deadline left half-written is skipped."""
    if os.path.exists(file):
        with open(file, "rb") as lines:
            for line in lines:
                try:
                    yield json.loads(line)
                except ValueError:
                    pass


def spent(entries):
    """Tokens and cost that session entries record, counted as Pi's /session counts them: replies and tool results,
    compactions and branch summaries, and model calls beside the conversation, such as a program's sub-agent's."""
    total = dict.fromkeys(("input", "output", "cacheRead", "cacheWrite", "cost"), 0)
    for entry in entries:
        message = entry.get("message") or {}
        usage = (
            entry.get("usage")
            if entry.get("type") in ("usage", "compaction", "branch_summary")
            else message.get("usage")
            if entry.get("type") == "message" and message.get("role") in ("assistant", "toolResult")
            else None
        ) or {}
        for key in total:
            total[key] += (usage.get("cost") or {}).get("total", 0) if key == "cost" else usage.get(key, 0)
    return total


def usage(dir):
    """What the job's sessions spent: its own and those of the helpers its session started."""
    totals = spent([])
    for root, folders, names in os.walk(dir):
        folders[:] = [folder for folder in folders if folder not in ("workspace", ".host")]
        if "session.jsonl" in names:
            records = [spent(sessions(Path(root) / "session.jsonl"))]
        else:
            records = [reported(turn) for turn in turns(Path(root))]
        for record in records:
            for key, value in record.items():
                totals[key] = totals.get(key, 0) + value
    return totals


def finish_job(dir, result):
    write_json(dir / "result.json", {**result, "usage": usage(dir), "endedAt": now()})


def cost(jobs):
    amounts = [(job.result or {}).get("usage") or usage(job.dir) for job in jobs]
    total = sum(u.get("cost", 0) for u in amounts)
    return (
        f"${total:.2f} reported + unknown" if any(u.get("unknownCost") for u in amounts) else f"${total:.2f}"
    )
