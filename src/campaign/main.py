"""`kinex <mode>`, the command of a self-improvement campaign: the process that runs a
campaign is its driver. It never builds an agent session; its children are headless
Kinex sessions, each run by a job of its own (`main.py <mode> job <folder>`). A campaign
belongs to the Kinex workspace it runs in and keeps everything in its .kinex/<mode>/.

What a campaign practises and makes is its mode's, kept in the folder beside this one
that is named as the mode: its mode.py says what its campaign.json holds, what its loop
wants each cycle (its Driver), what each kind of its jobs does, and how what it made is
shown and installed. Everything else is here, once."""
import argparse
import fcntl
import importlib
import os
import signal
import subprocess
import sys
import traceback
from pathlib import Path

from driver import driver_pid
from jobs import STOP, Stopped, all_jobs, campaign_layout, now, on_stop, read_json, stop_job, write_json
from sandbox import KINEX, NODE, sandbox_of
from sim import gpu_pool, list_tasks

MODES = ("code-as-skill", "code-as-policy", "code-as-notebook")


def load_mode(name):
    """The mode named `name`: its folder's mode.py, whose modules import the ones here by name."""
    if name not in MODES:
        raise ValueError(f"No campaign is called {name}; there are {', '.join(MODES)}")
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / name))
    return importlib.import_module("mode")


def workspace():
    """The Kinex workspace of the current folder, found as Kinex finds it: the nearest folder with a .kinex, else this one."""
    here = Path.cwd()
    return next((folder for folder in (here, *here.parents) if (folder / ".kinex").exists()), here)


def layout_of(mode, folder):
    return campaign_layout(folder / ".kinex" / mode.NAME, mode.FOLDERS, mode.JOBS)


def campaign_of(mode, folder):
    layout = layout_of(mode, folder)
    if not layout.config.exists():
        raise RuntimeError(f"No campaign has run in {folder}")
    return layout


def run(mode, source, layout, folder):
    campaign = mode.load(source)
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
        # Prepare the host credential links only for a validated run, before probing its mounts.
        subprocess.run([NODE, KINEX, mode.NAME, "prepare-auth"], check=True)
        sandbox = sandbox_of(layout.python)
        gpus = gpu_pool(campaign.sim.gpus)
        # What the campaign starts from, where it has made nothing yet.
        mode.begin(campaign, layout, folder)
        seen = {job.id for job in all_jobs(layout) if job.state != "running"}
        driver = mode.Driver(campaign, layout, read_json(layout.state), gpus, sandbox, log, seen)
        on = f" on GPUs {','.join(gpus)}" if gpus else ""
        log(f"driver {os.getpid()}: {len(campaign.tasks)} tasks, {driver.capacity} {driver.SLOTS} at once{on}, {sandbox} sandbox")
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
    stopped = [job.id for job in all_jobs(layout) if stop_job(job)] if jobs else []
    return " ".join([f"Stopped the driver {pid}." if pid else "No driver runs.", *([f"Stopped {', '.join(stopped) or 'no job'}."] if jobs else [])])


def run_job(mode, dir):
    """One job's own process, started detached by the driver: one piece of the mode's work in its folder. Its last line is its outcome."""
    layout = campaign_layout(dir.parent.parent, mode.FOLDERS, mode.JOBS)
    campaign = mode.load(layout.config)
    input = read_json(dir / "input.json")
    on_stop()
    try:
        outcome = mode.KINDS[input["kind"]](campaign, layout, dir, input)
    except (Exception, Stopped) as error:
        if not STOP.is_set():
            traceback.print_exc()
        outcome = "stopped, without a result" if STOP.is_set() else f"failed: {error}"
    print(outcome, flush=True)


def main(args):
    # Node leaves the standard streams it shared non-blocking; Python writes them blocking.
    for stream in (1, 2):
        os.set_blocking(stream, True)
    mode = load_mode(args[0] if args else "")
    parser = argparse.ArgumentParser(prog=f"kinex {mode.NAME}", usage=mode.USAGE, add_help=False)
    parser.add_argument("command", nargs="?")
    parser.add_argument("targets", nargs="*")
    parser.add_argument("-h", "--help", action="store_true")
    parser.add_argument("--jobs", action="store_true")
    for option in mode.OPTIONS:
        parser.add_argument(option)
    options = parser.parse_args(args[1:])
    command, targets = options.command, options.targets
    if options.help or not command:
        print(mode.USAGE)
    elif command == "run" and len(targets) == 1:
        run(mode, Path(targets[0]).resolve(), layout_of(mode, workspace()), workspace())
    elif command == "status" and not targets:
        layout = campaign_of(mode, workspace())
        print(mode.status(mode.load(layout.config), layout))
    elif command == "stop" and not targets:
        print(stop(campaign_of(mode, workspace()), options.jobs))
    elif command == "install" and len(targets) == 1:
        layout = campaign_of(mode, workspace())
        print(mode.install(mode.load(layout.config), layout, workspace(), targets[0], options))
    elif command == "job" and len(targets) == 1:
        run_job(mode, Path(targets[0]).resolve())
    elif command in mode.COMMANDS and len(targets) == 1:
        # A command of the mode's own, which needs no campaign.
        return mode.COMMANDS[command](targets[0], options)
    else:
        raise ValueError(mode.USAGE)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as error:
        print(f"Kinex: {error}", file=sys.stderr)
        sys.exit(1)
