"""A notebook is what a campaign makes: a folder of notes, code and data that the agent
writes in its debriefs and finds as ./workspace in every later episode. A version N<n> is
what one debrief left: its payload/ is that folder. N0 is empty; a version is never
edited, and each names the one it was made from and the place it was learned at."""
import os
import re
from pathlib import Path

import store
from amp import sha_of, size, task_name_problems
from jobs import copy, read_json
from store import CACHE, NOT_CACHE, payload

# The notebook's folder in an episode's and a debrief's directory.
FOLDER = "workspace"
POINTER = Path(__file__).with_name("pointer.txt").read_text().strip()


def versions(notebooks):
    return store.versions(notebooks, "N")


def manifests(notebooks):
    return [read_json(Path(notebooks) / version / "manifest.json") for version in versions(notebooks)]


def publish(notebooks, source, manifest):
    """Publishes the folder `source` (empty when None) as the next version."""
    def fill(staging):
        payload(staging).mkdir()
        if source:
            copy(source, payload(staging), NOT_CACHE)
    return store.publish(notebooks, "N", fill, manifest)


def install(notebook, folder):
    """Puts a version into `folder` as an episode finds it; returns whether it holds anything: an empty notebook is not
    there at all, and no prompt points to it."""
    if not store.tree(payload(notebook)):
        return False
    copy(payload(notebook), Path(folder) / FOLDER, NOT_CACHE)
    return True


def read(folder):
    """Every file of a notebook's folder by its path, Python's caches left out; raises ValueError on what is not a file."""
    files = {}
    for root, folders, names in os.walk(folder):
        folders[:] = [name for name in folders if name != CACHE]
        for path in (Path(root) / name for name in [*folders, *names]):
            if path.is_symlink() or not (path.is_dir() or path.is_file()):
                raise ValueError(f"{path.relative_to(folder)} is not a regular file: a notebook holds regular files only")
            if path.is_file():
                files[path.relative_to(folder).as_posix()] = path.read_bytes()
    return files


def names_of(tasks):
    """The names a notebook may not hold: each kinex-sim id, its last part, and that part as simulators write it
    (close-fridge, close_fridge, CloseFridge). A part of one word is also plain English, and only its id is a name."""
    found = set(tasks)
    for task in tasks:
        words = re.split(r"[-_]", task.rsplit("/", 1)[-1])
        if len(words) > 1:
            found |= {"-".join(words), "_".join(words), "".join(word[:1].upper() + word[1:] for word in words)}
    return found


def gate(folder, names, most):
    """The sha of the notebook in `folder`, and why it cannot be saved: a link, its size, a task's name."""
    try:
        files = read(folder)
    except ValueError as error:
        return None, [str(error)]
    bytes = size(files)
    too_large = [f"the workspace is {bytes:,} bytes as an episode carries it, over {most:,}: make it smaller"] if bytes > most else []
    return sha_of(files), too_large + task_name_problems(files, names)
