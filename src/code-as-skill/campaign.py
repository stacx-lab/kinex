"""`kinex code-as-skill`: the process that runs a campaign is its driver. It never
builds an agent session; its workers and principals are headless Kinex sessions, each
run by a job of its own (`campaign.py job <folder>`). A campaign belongs to the Kinex
workspace it runs in and keeps everything in its .kinex/code-as-skill/."""
import argparse
import fcntl
import os
import signal
import sys
import traceback
from pathlib import Path

import config
from controller import Driver, practice, standing, success
from jobs import STOP, Stopped, campaign_layout, jobs_in, last_line, now, on_stop, read_json, stop_job, write_json
from library import PARTS, check, install, publish, task_dir, versions
from principal import principal_job
from sandbox import sandbox_of
from sim import gpu_pool, list_tasks
from trial import trial_job

USAGE = """Usage: kinex code-as-skill run <campaign.json>           run the campaign until it ends; run it again to continue
       kinex code-as-skill status                          tasks solved, episodes, cost, versions
       kinex code-as-skill stop [--jobs]                   stop the driver; --jobs also its trials and principal
       kinex code-as-skill install <version> [--task <id>]  install a version of the library into this workspace
       kinex code-as-skill check <library> [--tasks <json>] [--python <dir>]   the gate a library passes to ship

A campaign belongs to the Kinex workspace it runs in, and keeps everything in its .kinex/code-as-skill/.
A minimal campaign.json (docs/code-as-skill.md lists every field):
  {"tasks": ["robodojo/stack-bowls"], "worker": {"model": "openai-codex/gpt-6.2-astra"},
   "principal": {"model": "openai-codex/gpt-6.2-astra", "thinking": "xhigh"}}"""


def workspace():
    """The Kinex workspace of the current folder, found as Kinex finds it: the nearest folder with a .kinex, else this one."""
    here = Path.cwd()
    return next((folder for folder in (here, *here.parents) if (folder / ".kinex").exists()), here)


def campaign_of(folder):
    layout = campaign_layout(folder / ".kinex" / "code-as-skill")
    if not layout.config.exists():
        raise RuntimeError(f"No campaign has run in {folder}")
    return layout


def driver_pid(layout):
    """The driver holds a lock on driver.pid while it runs, and names itself in it."""
    with open(layout.pid) as file:
        try:
            fcntl.flock(file, fcntl.LOCK_SH | fcntl.LOCK_NB)
            return None
        except BlockingIOError:
            pid = file.read().strip()
            return int(pid) if pid.isdigit() else None


def run(source, layout):
    campaign = config.load(source)
    layout.dir.mkdir(parents=True, exist_ok=True)
    lock = os.open(layout.pid, os.O_RDWR | os.O_CREAT)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise RuntimeError(f"The driver {driver_pid(layout) or 'of another process'} runs this campaign already") from None
    os.ftruncate(lock, 0)
    os.write(lock, str(os.getpid()).encode())
    # The campaign as this run started it, which its jobs and `status` read.
    write_json(layout.config, read_json(source))

    def log(text):
        line = f"{now()} {text}"
        with open(layout.log, "a") as file:
            file.write(line + "\n")
        print(line, flush=True)

    on_stop()
    try:
        # What would fail every job is found before any starts.
        catalog = list_tasks(campaign.sim.command)
        unknown = list(dict.fromkeys(task.sim for task in campaign.definitions.values() if task.sim not in catalog))
        if unknown:
            raise RuntimeError(f"kinex-sim has no task {', '.join(unknown)}")
        if len({catalog[campaign.definitions[task].sim] for task in campaign.tasks}) > 1:
            raise RuntimeError("A campaign's tasks must use one robot")
        sandbox = sandbox_of(layout.python)
        gpus = gpu_pool(campaign.sim.gpus)
        if not versions(layout.libraries):
            # A campaign starts from the empty library, or from a version another campaign published, under its own name.
            base = Path(campaign.library) if campaign.library else None
            publish(layout.libraries, base, str(base) if base else "empty", base and read_json(base / "manifest.json")["version"])
        state = read_json(layout.state) or {"opened": [], "batch": 0}
        seen = {job.id for job in jobs_in(layout.trials) + jobs_in(layout.principals) if job.state != "running"}
        driver = Driver(campaign, layout, state, gpus, sandbox, log, seen)
        on = f" on GPUs {','.join(gpus)}" if gpus else ""
        log(f"driver {os.getpid()}: {len(campaign.tasks)} tasks, {driver.capacity} trials at once{on}, {sandbox} sandbox")
        while not STOP.is_set():
            # The driver outlives any one cycle's failure; the next cycle reads everything again.
            try:
                ended, soon = driver.cycle()
            except Exception:
                log(f"cycle failed: {traceback.format_exc().strip()}")
                ended, soon = None, None
            if ended:
                return log(ended)
            STOP.wait(campaign.policy.cycleS if soon is None else soon)
        log("driver stopped; its jobs go on, and running it again continues the campaign")
    finally:
        os.close(lock)


def stop(layout, jobs):
    pid = driver_pid(layout)
    if pid:
        os.kill(pid, signal.SIGTERM)
    stopped = [job.id for job in jobs_in(layout.trials) + jobs_in(layout.principals) if stop_job(job)] if jobs else []
    return " ".join([f"Stopped the driver {pid}." if pid else "No driver runs.", *([f"Stopped {', '.join(stopped) or 'no job'}."] if jobs else [])])


def status(layout):
    campaign = config.load(layout.config)
    trials, principals = jobs_in(layout.trials), jobs_in(layout.principals)
    state = read_json(layout.state) or {}
    pid = driver_pid(layout)
    found = standing(trials) if campaign.policy.backtest else {}
    solved = ({task for task, (stood, _) in found.items() if stood == "passed"} if campaign.policy.backtest
              else {trial.input["task"] for trial in trials if practice(trial) and success(trial)})
    awaiting = [task for task, (stood, _) in found.items() if stood == "solved"]
    cost = sum((job.result or {}).get("usage", {}).get("cost", 0) for job in trials + principals)
    lines = [f"{layout.dir}: driver {f'{pid} running' if pid else 'not running'}; last: {last_line(layout.log)}",
             f"{'Passed the backtest:' if campaign.policy.backtest else 'Solved'} {len(solved)}/{len(campaign.tasks)} tasks after {state.get('curve', [0])[0]} episodes; cost ${cost:.2f}. "
             f"Unsolved: {', '.join(task for task in campaign.tasks if task not in solved) or 'none'}"
             + (f"; solved, backtest due: {', '.join(awaiting)}" if awaiting else ""),
             f"Versions {', '.join(versions(layout.libraries))}; successes per version:"]
    for label in dict.fromkeys(trial.input["label"] for trial in trials):
        own = [trial for trial in trials if trial.input["label"] == label]
        active = len([trial for trial in own if trial.state == "running"])
        scored = len([trial for trial in own if trial.result and trial.result["scored"]])
        lines.append(f"  {label}: {len([trial for trial in own if success(trial)])}/{scored} successes{f', {active} running' if active else ''}")
    for job in principals:
        result = job.result or {}
        outcome = (job.state if job.state != "finished" else f"published {result['version']}" if result.get("version")
                   else "refused by the gate" if result.get("problems") else f"failed: {result.get('error')}")
        lines.append(f"  {job.id} from {job.input['base']}: {outcome}")
    return "\n".join(lines)


def install_version(layout, folder, version, task):
    """Installs a version as a trial ships it: its payload into the workspace's .kinex/, the task's own part over it."""
    library = layout.libraries / version
    if version not in versions(layout.libraries):
        raise RuntimeError(f"No library {version}; this workspace has {', '.join(versions(layout.libraries))}")
    definitions = config.load(layout.config).definitions
    if task and task not in definitions:
        raise RuntimeError(f"This campaign has no task {task}")
    part = task and definitions[task].part
    if task and not task_dir(library, part).exists():
        raise RuntimeError(f"{version} has no part for {task}")
    read = install(library, folder, part)
    part = f" with its part for {task}" if task else ""
    return (f"Installed {version}{part} into {folder / '.kinex'}: {', '.join(PARTS)}."
            + (f" Workers read {' and '.join(read)} before acting." if read else ""))


def run_job(dir):
    """One job's own process, started detached by the driver: a trial or a principal session in its folder. Its last line is its outcome."""
    layout = campaign_layout(dir.parent.parent)
    campaign = config.load(layout.config)
    input = read_json(dir / "input.json")
    on_stop()
    try:
        outcome = (trial_job if input["kind"] == "trial" else principal_job)(campaign, layout, dir, input)
    except (Exception, Stopped) as error:
        if not STOP.is_set():
            traceback.print_exc()
        outcome = "stopped, without a result" if STOP.is_set() else f"failed: {error}"
    print(outcome, flush=True)


def main(args):
    # Node leaves the standard streams it shared non-blocking; Python writes them blocking.
    for stream in (1, 2):
        os.set_blocking(stream, True)
    parser = argparse.ArgumentParser(prog="kinex code-as-skill", usage=USAGE, add_help=False)
    parser.add_argument("command", nargs="?")
    parser.add_argument("targets", nargs="*")
    parser.add_argument("-h", "--help", action="store_true")
    parser.add_argument("--jobs", action="store_true")
    parser.add_argument("--tasks")
    parser.add_argument("--python")
    parser.add_argument("--task")
    options = parser.parse_args(args)
    command, targets = options.command, options.targets
    if options.help or not command:
        print(USAGE)
    elif command == "run" and len(targets) == 1:
        run(Path(targets[0]).resolve(), campaign_layout(workspace() / ".kinex" / "code-as-skill"))
    elif command == "status" and not targets:
        print(status(campaign_of(workspace())))
    elif command == "stop" and not targets:
        print(stop(campaign_of(workspace()), options.jobs))
    elif command == "install" and len(targets) == 1:
        print(install_version(campaign_of(workspace()), workspace(), targets[0], options.task))
    elif command == "check" and len(targets) == 1:
        tasks = config.tasks_of(read_json(Path(options.tasks).resolve())) if options.tasks else None
        problems = check(Path(targets[0]).resolve(), python=options.python and Path(options.python).resolve(), tasks=tasks)
        print("\n".join(problems) or "No problems: the library may ship.")
        return 1 if problems else 0
    elif command == "job" and len(targets) == 1:
        run_job(Path(targets[0]).resolve())
    else:
        raise ValueError(USAGE)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as error:
        print(f"Kinex: {error}", file=sys.stderr)
        sys.exit(1)
