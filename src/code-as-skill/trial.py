"""A trial: up to N episodes of one task in order with one library version, until the
first success. Each episode is a fresh simulator episode and a fresh worker
conversation; what a worker left in its workspace carries over to the next episode,
which learns only that the previous one did not succeed."""
import fcntl
import hashlib
import os
import re
import tempfile
import time
from pathlib import Path
from string import Template

from jobs import copy, entries, finish_job, raise_if_stopped, read_json, run_group, write_json
from library import install
from sandbox import KINEX, NODE, sandbox_of
from session import model_error, run_session
from sim import Sim
from transcript import write_transcript

WORKER = Path(__file__).with_name("worker.txt").read_text()
# A backtest's whole prompt: kinex-eval task06's RoboDojo template (robodojo-native-instruction.md), as an evaluation
# episode states it, so that a backtest is tried as the evaluation will be.
BACKTEST = Template(Path(__file__).with_name("backtest.txt").read_text())
# Labels of trials that ship a version's global payload alone: an evaluation and a backtest.
GLOBAL_ONLY = ("eval-", "back-")
# What kinex-sim exports into each episode's workspace; everything else there is the worker's and carries over.
EXPORTED = {"workspace.yaml", "devices", "kinex.json", "python"}
# What a worker kept beyond what it was given (kinex-sim's export and the library) is looked for here.
# What a worker may keep beyond its library, programs and tools included though it is told to save no programs.
KEPT, SKIPPED = ("skills", "lib", "programs", "tools", "memos"), {"__pycache__", ".venv", "node_modules", ".git"}


def share_python(python, workspace):
    """Kinex keeps its Python at <workspace>/.kinex/python and builds it on first use, minutes and gigabytes for ROS.
    A campaign's workspaces share one, linked into each."""
    python.mkdir(parents=True, exist_ok=True)
    (workspace / ".kinex" / "python").symlink_to(python)


def prepare_python(python, workspace):
    """kinex-sim's workspaces use a ROS provider, whose build is not safe to run twice at once in one folder and is
    read-only in a worker's sandbox: a job has Kinex build it before its worker starts, taking turns with the other jobs."""
    folder = os.open(python, os.O_RDONLY)
    try:
        while True:
            try:
                fcntl.flock(folder, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                raise_if_stopped()
                time.sleep(1)
        with tempfile.TemporaryFile() as output:
            if run_group([NODE, KINEX, "code-as-skill", "prepare-python", workspace], stdout=output, stderr=output):
                output.seek(0)
                raise RuntimeError(f"Kinex could not prepare its Python: {output.read().decode(errors='replace').strip()}")
    finally:
        os.close(folder)


def _carry(source, target):
    for name in entries(source):
        if name != ".kinex":
            copy(source / name, target / name)
    for name in entries(source / ".kinex"):
        if name not in EXPORTED:
            copy(source / ".kinex" / name, target / ".kinex" / name)


def snapshot(workspace):
    """The files of the workspace's Kinex folders, by path, with a hash of each."""
    files = {}
    for folder in KEPT:
        for root, folders, names in os.walk(workspace / ".kinex" / folder):
            folders[:] = [name for name in folders if name not in SKIPPED]
            for name in names:
                file = os.path.join(root, name)
                if not name.endswith(".pyc") and name not in SKIPPED and os.path.isfile(file) and not os.path.islink(file):
                    files[os.path.relpath(file, workspace)] = hashlib.sha256(Path(file).read_bytes()).hexdigest()
    return files


def keep(workspace, shipped, record):
    """What the worker kept beyond what it was given, for the principal: its new and changed files under learned/, listed in learned.md."""
    lines = []
    for file, digest in snapshot(workspace).items():
        if shipped.get(file) != digest:
            copy(workspace / file, record / "learned" / file)
            lines.append(f"- {file}: {'changed from what it was given' if file in shipped else 'new'}")
    kept = [*lines, "", "The final copies are under learned/."] if lines else ["Nothing."]
    (record / "learned.md").write_text("\n".join(["# What the worker kept beyond what it was given", "", *kept]) + "\n")


def _prompt(input, k, instruction, read):
    fill = {"ATTEMPT": str(input["attempt"]), "EPISODE": str(k), "EPISODES": str(len(input["seeds"])), "TIMEOUT": str(input["timeoutS"]),
            "PREVIOUS": f" Episode {k - 1} of this trial did not succeed; this one may not start as that one did." if k > 1 else "",
            "READ": f"\n\nBefore you act, read the skill{'s' if len(read) > 1 else ''} {' and '.join(f'`{name}`' for name in read)}." if read else ""}
    return f"{instruction}\n\n" + re.sub(r"\$([A-Z]+)", lambda match: fill[match[1]], WORKER.strip())


def _memo(episode):
    """The memo a worker ends its last reply with."""
    words = next((entry["text"] for entry in reversed(read_json(episode / "history.json") or []) if entry.get("role") == "assistant" and entry.get("text")), "")
    found = re.search(r"^#+\s*For the library", words, re.I | re.M)
    return words[found.start():].strip() if found else None


class Trial:
    def __init__(self, campaign, layout, dir, input):
        self.campaign, self.layout, self.dir, self.input = campaign, layout, dir, input
        # The version shipped: `V<n>` with the task's part; `eval-V<n>` and `back-V<n>` (a backtest) with the global
        # payload only.
        label = input["label"]
        prefix = next((prefix for prefix in GLOBAL_ONLY if label.startswith(prefix)), "")
        self.library = layout.libraries / label.removeprefix(prefix)
        self.task = campaign.definitions[input["task"]]
        self.part = None if prefix else self.task.part
        self.sandbox = sandbox_of(layout.python)
        # What the first episode's workspace held before its worker started: what the trial was given.
        self.shipped = {}

    def episode(self, k, seed, previous):
        """One episode: launched, the library installed, what the previous episode left carried over, the worker run, judged."""
        campaign, input, python = self.campaign, self.input, self.layout.python
        folder = self.dir / f"e{k}"
        workspace = folder / "workspace"
        workspace.mkdir(parents=True, exist_ok=True)
        sim = Sim(campaign.sim.command, self.task.sim, seed, input.get("gpu"), campaign.sim.launch, self.dir / "simulator.json", workspace)
        try:
            read = install(self.library, workspace, self.part)
            if previous:
                _carry(previous, workspace)
            else:
                self.shipped = snapshot(workspace)
            share_python(python, workspace)
            prepare_python(python, workspace)
            prompt = (BACKTEST.substitute(goal=sim.goal, execution_mode="stepped") if input["label"].startswith("back-")
                      else _prompt(input, k, sim.instruction, read))
            ended = run_session("worker", campaign.worker, workspace, folder, prompt,
                               time.time() + input["timeoutS"], self.sandbox, python)
        finally:
            sim.stop()
        # An episode says something of the task only if its worker could work: it did not fail before the world moved, and
        # its conversation did not end on a failed model call (a rate limit, say), which is not the task's failure either.
        verdict = sim.judge()
        failed = model_error(folder)
        error = (f"the model call failed: {failed}" if failed else f"the worker exited {ended.code} before the world moved; see e{k}/output.log"
                 if ended.status == "error" and not verdict.get("steps") else None)
        result = {"k": k, "seed": seed, **verdict, "wallS": ended.wall_s, **({"timeout": True} if ended.status == "timeout" else {}), **({"error": error} if error else {})}
        write_json(folder / "verdict.json", result)
        write_transcript(folder, {"id": f"{self.dir.name} e{k}", "task": input["task"], "shipped": f"Library: {input['label']}", **result, "status": ended.status})
        return result, sim.instruction

    def run(self):
        episodes, memos, instruction, error = [], [], None, None
        for k, seed in enumerate(self.input["seeds"], 1):
            try:
                judged, stated = self.episode(k, seed, self.dir / f"e{k - 1}" / "workspace" if k > 1 else None)
            except Exception as cause:
                raise_if_stopped()
                error = f"episode {k}: {cause}"
                break
            instruction = instruction or stated
            episodes.append(judged)
            note = _memo(self.dir / f"e{k}")
            if note:
                memos.append(f"# Episode {k}\n\n{note}")
            if judged.get("error") or judged["success"]:
                break
        record = self.dir / "record"
        record.mkdir(parents=True, exist_ok=True)
        if episodes:
            keep(self.dir / f"e{len(episodes)}" / "workspace", self.shipped, record)
        (record / "memo.md").write_text("\n\n".join(memos) or "No episode left a memo.")
        judged = [episode for episode in episodes if not episode.get("error")]
        return {"scored": bool(judged), "success": any(episode["success"] for episode in judged), "episodes": episodes,
                **({"instruction": instruction} if instruction else {}), **({"error": error} if error else {})}


def trial_job(campaign, layout, dir, input):
    """The job: a trial cut short because it was stopped leaves no result; one that failed leaves an unscored one."""
    result = Trial(campaign, layout, dir, input).run()
    finish_job(dir, result)
    outcome = "success" if result["success"] else "no success" if result["scored"] else "not scored"
    error = f" ({result['error']})" if "error" in result else ""
    return f"{input['task']} with {input['label']}: {outcome}{error}"
