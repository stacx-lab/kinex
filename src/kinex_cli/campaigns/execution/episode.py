"""An episode, as every campaign runs one: a fresh simulator episode of a task on one
seed, a workspace kinex-sim exports for it, one headless Kinex in the sandbox working in
that workspace, and the simulator's own verdict when that child has ended. A job keeps
each of its episodes in a folder e<k>: workspace/, the child's record, verdict.json and
its transcript."""

import fcntl
import hashlib
import os
import tempfile
import time
from pathlib import Path

from ..jobs import copy, raise_if_stopped, run_group, write_json
from .native import KINEX
from .session import model_error, run_session
from .sim import Sim
from .transcript import write_transcript

# What a child may keep in its workspace's Kinex folder beyond what it was given.
KEPT, SKIPPED = (
    ("skills", "lib", "programs", "tools", "memos"),
    {"__pycache__", ".venv", "node_modules", ".git"},
)


def share_python(python, workspace):
    """Kinex keeps its Python at <workspace>/.kinex/python and builds it on first use, minutes and gigabytes for ROS.
    A campaign's workspaces share one, linked into each."""
    python.mkdir(parents=True, exist_ok=True)
    (workspace / ".kinex" / "python").symlink_to(python)


def prepare_python(layout, workspace):
    """The shared Python is read-only in a child's sandbox, so the child cannot build it on first use as Kinex does,
    and a build is not safe to run twice at once in one folder: a job has Kinex build it before its child starts,
    taking turns with the other jobs. Once built, the others find it present."""
    folder = os.open(layout.python, os.O_RDONLY)
    try:
        while True:
            try:
                fcntl.flock(folder, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                raise_if_stopped()
                time.sleep(1)
        with tempfile.TemporaryFile() as output:
            if run_group([*KINEX, "prepare", "--workspace", workspace], stdout=output, stderr=output):
                output.seek(0)
                raise RuntimeError(
                    f"Kinex could not prepare its Python: {output.read().decode(errors='replace').strip()}"
                )
    finally:
        os.close(folder)


def snapshot(workspace, folders=KEPT):
    """The files of the workspace's Kinex folders, by path, with a hash of each."""
    files = {}
    for folder in folders:
        for root, inner, names in os.walk(workspace / ".kinex" / folder):
            inner[:] = [name for name in inner if name not in SKIPPED]
            for name in names:
                file = os.path.join(root, name)
                if (
                    not name.endswith(".pyc")
                    and name not in SKIPPED
                    and os.path.isfile(file)
                    and not os.path.islink(file)
                ):
                    files[os.path.relpath(file, workspace)] = hashlib.sha256(
                        Path(file).read_bytes()
                    ).hexdigest()
    return files


def keep(workspace, shipped, record):
    """What the worker kept beyond what it was given, for whoever studies the episode: its new and changed files under
    learned/, listed in learned.md."""
    lines = []
    for file, digest in snapshot(workspace).items():
        if shipped.get(file) != digest:
            copy(workspace / file, record / "learned" / file)
            lines.append(f"- {file}: {'changed from what it was given' if file in shipped else 'new'}")
    kept = [*lines, "", "The final copies are under learned/."] if lines else ["Nothing."]
    (record / "learned.md").write_text(
        "\n".join(["# What the worker kept beyond what it was given", "", *kept]) + "\n"
    )


def run_episode(
    campaign, layout, dir, input, k, seed, task, sandbox, agent, fill, about, child="worker", measures=False
):
    """Episode `k` of the job in `dir`, of the kinex-sim task `task` on `seed`: launched, `fill(workspace, sim)` putting
    what the child starts with into its workspace and returning what the child is sent, the child run, the episode stopped
    and judged. `agent` runs the child, or None for a direct command; `about` heads its transcript. Returns the judged
    episode and the simulator's instruction."""
    python = layout.python
    folder = dir / f"e{k}"
    workspace = folder / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    sim = Sim(
        campaign.sim.command,
        task,
        seed,
        input.get("gpu"),
        campaign.sim.launch,
        dir / "simulator.json",
        workspace,
    )
    try:
        prompt = fill(workspace, sim)
        share_python(python, workspace)
        prepare_python(layout, workspace)
        ended = run_session(
            agent, workspace, folder, prompt, time.time() + input["timeoutS"], sandbox, python
        )
    finally:
        sim.stop()
    # An episode says something of the task only if its child could work: it did not fail before the world moved, and
    # its conversation did not end on a failed model call (a rate limit, say), which is not the task's failure either.
    verdict = sim.judge(measures)
    failed = model_error(folder)
    error = (
        f"the model call failed: {failed}"
        if failed
        else f"the {child} exited {ended.code} before the world moved; see e{k}/output.log"
        if ended.status == "error" and not verdict.get("steps")
        else None
    )
    result = {
        "k": k,
        "seed": seed,
        **verdict,
        "wallS": ended.wall_s,
        **({"timeout": True} if ended.status == "timeout" else {}),
        **({"error": error} if error else {}),
    }
    write_json(folder / "verdict.json", result)
    write_transcript(folder, {**about, **result, "status": ended.status})
    return result, sim.instruction
