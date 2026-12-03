"""The simulator seam: kinex-sim is run as the command a user runs by hand, never imported."""
import json
import os
import re
import subprocess
import time
from pathlib import Path

from jobs import alive, entries, raise_if_stopped, read_json, write_json


def _command(line):
    """`NAME=value` words first, then the program and what precedes kinex-sim's own command."""
    words = line.split()
    at = next((index for index, word in enumerate(words) if not re.match(r"[A-Za-z_]\w*=", word)), len(words))
    return words[at:] or ["kinex-sim"], dict(word.split("=", 1) for word in words[:at])


def kinex_sim(command, *args):
    """kinex-sim's JSON reply to `args`; a failed command may still print the JSON error it failed with."""
    program, env = command
    try:
        run = subprocess.run([*program, *map(str, args), "--json"], capture_output=True, text=True, env={**os.environ, **env})
        failure = run.returncode and (run.stderr.strip() or f"exited {run.returncode}")
        line = run.stdout.strip().split("\n")[-1]
    except OSError as error:
        failure, line = str(error), ""
    value = json.loads(line) if line.startswith("{") else None
    reported = value.get("error") if isinstance(value, dict) and isinstance(value.get("error"), str) else None
    if failure or reported or value is None:
        raise RuntimeError(f"kinex-sim {args[0]}: {reported or failure or 'no JSON output'}")
    return value


def list_tasks(line):
    """kinex-sim's catalog: each task with its robot."""
    catalog = kinex_sim(_command(line), "tasks", "list")
    return {id: catalog.get("robots", {}).get(id, "") for id in catalog["ids"]}


def gpu_pool(gpus):
    """The CUDA devices simulators share: the campaign's own list, else every GPU nvidia-smi lists."""
    if gpus is not None:
        return gpus
    # A host without nvidia-smi has no GPU to share.
    try:
        listed = subprocess.run(["nvidia-smi", "--query-gpu=index", "--format=csv,noheader"], capture_output=True, text=True).stdout
    except OSError:
        listed = ""
    return [line.strip() for line in listed.split("\n") if line.strip().isdigit()]


def recover_simulators(trials, line):
    """Stops the episodes whose trial died while its lease still names them; returns what happened to each."""
    outcomes = []
    for trial in entries(trials):
        lease_file = Path(trials) / trial / "simulator.json"
        lease = read_json(lease_file)
        if not lease or alive(lease["pid"]):
            continue
        # A lease that cannot be stopped now is kept, and tried again next cycle.
        try:
            kinex_sim(_command(line), "stop", lease["id"])
            lease_file.unlink()
            outcomes.append(f"stopped the simulator of {trial}: {lease['id']}")
        except RuntimeError as error:
            outcomes.append(f"could not stop the simulator of {trial} ({lease['id']}): {error}")
    return outcomes


def _instruction(description, task, headed=True):
    """The worker's goal is the launched episode's description: the instruction upstream's evaluator gives its policy,
    then any further text the simulator states (as RoboDojo's detailed instruction), each under its name unless not
    `headed`, as kinex-eval's task06 states it."""
    stated = description.get("instruction")
    if not isinstance(stated, str) or not stated.strip():
        return re.sub(r"[-_]", " ", task.split("/")[1] if "/" in task else task)
    more = [f"{name[:1].upper()}{name[1:].replace('_', ' ')}:\n{value.strip()}" if headed else value.strip() for name, value in description.items()
            if name not in ("task", "seed", "instruction") and isinstance(value, str) and value.strip()]
    return "\n\n".join([stated.strip(), *more])


class Sim:
    """One stepped, early-stopping episode on a ROS domain of its own, its workspace exported into `workspace`. The
    trial's lease names the run until it is stopped, so the driver stops it if the trial dies first."""

    def __init__(self, line, task, seed, gpu, launch, lease, workspace):
        program, env = _command(line)
        if gpu:
            env |= {"CUDA_VISIBLE_DEVICES": gpu, **({"MUJOCO_EGL_DEVICE_ID": gpu} if gpu.isdigit() else {})}
        self.command, self.lease = (program, env), lease
        seeds = ["--seed", seed]
        run = kinex_sim(self.command, "launch", task, "--execution-mode", "stepped", "--early-stop", "--detach", *seeds, *launch)
        self.id = run["id"]
        write_json(lease, {"pid": os.getpid(), "id": self.id})
        try:
            # setup takes the launch's --config, so that the workspace it exports is the one the launch serves.
            at = next((index for index, option in enumerate(launch) if option == "--config" or option.startswith("--config=")), None)
            config = [] if at is None else launch[at:at + (2 if launch[at] == "--config" else 1)]
            kinex_sim(self.command, "setup", task, *seeds, *config, "--directory", workspace, "--domain-id", run["domain_id"])
            described = self._description(run["domain_id"])
            self.instruction, self.goal = _instruction(described, task), _instruction(described, task, headed=False)
        except BaseException:
            self.stop()
            raise

    def _description(self, domain):
        """A launch is ready once its ROS graph is; its episode starts when the simulator has initialized it, and only then
        states its description. Waits for that as long as a launch may take."""
        deadline = time.time() + 15 * 60
        while True:
            try:
                return kinex_sim(self.command, "describe", "--domain-id", domain)
            except RuntimeError as error:
                if "has not started its episode yet" not in str(error) or time.time() > deadline:
                    raise
            raise_if_stopped()
            time.sleep(1)

    def stop(self):
        kinex_sim(self.command, "stop", self.id)
        self.lease.unlink()

    def judge(self):
        episode = kinex_sim(self.command, "judge", self.id)["episodes"][-1]
        # An episode the simulator ended on an error of its own has that error's first line as its cause.
        cause = episode.get("cause") or (next((part.strip() for part in (episode.get("error") or "").split("\n") if part.strip()), "")[:300]
                                         if episode.get("reason") == "error" else None)
        verdict = {"success": episode.get("success", False), "steps": episode.get("step"), "reason": episode.get("reason"), "cause": cause}
        return {key: value for key, value in verdict.items() if value is not None and value != ""}
