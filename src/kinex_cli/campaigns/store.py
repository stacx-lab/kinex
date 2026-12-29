"""What a campaign makes is kept as versions, <letter><n>, in one folder: a version is
published by renaming a complete staging folder and is never edited. Its payload/ uses
Kinex's own folder names, so installing it into a workspace is a copy."""

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from .jobs import copy, entries, now, write_json

CACHE = "__pycache__"
NOT_CACHE = shutil.ignore_patterns(CACHE)
DEFINED = Path(__file__).with_name("defined.py")


def payload(version):
    return Path(version) / "payload"


def versions(folder, letter):
    return sorted(
        (name for name in entries(folder) if re.fullmatch(rf"{letter}\d+", name)),
        key=lambda name: int(name[1:]),
    )


def publish(folder, letter, fill, manifest, version=None):
    """Publishes what `fill` writes into a staging folder as the next version, or as `version`, by renaming the
    complete folder. What `fill` returns joins the manifest."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=f".{letter}-", dir=folder) as temporary:
        staging = Path(temporary)
        found = fill(staging) or {}
        # Workers copy and validate in parallel. Only numbering and publication take turns.
        lock = os.open(folder, os.O_RDONLY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if version is None:
                last = versions(folder, letter)
                version = f"{letter}{int(last[-1][1:]) + 1 if last else 0}"
            write_json(
                staging / "manifest.json", {**manifest, **found, "version": version, "createdAt": now()}
            )
            staging.rename(folder / version)
            return version
        finally:
            os.close(lock)


def install(root, workspace, parts):
    """Copies each part of `root` into the workspace's Kinex folder of the same name, over what is there by the same name."""
    for part in parts:
        for name in entries(Path(root) / part):
            if name != CACHE:
                copy(Path(root) / part / name, Path(workspace) / ".kinex" / part / name, NOT_CACHE)


def tree(folder):
    """Every entry below `folder` as a sorted relative path, caches left out."""
    found = []
    for root, folders, files in os.walk(folder):
        folders[:] = [name for name in folders if name != CACHE]
        found += [os.path.relpath(os.path.join(root, name), folder) for name in folders + files]
    return sorted(found)


def parsed(root, sources, python):
    """What each Python source below `root` defines, or the error it does not compile with: nothing is imported or run.
    The workers' interpreter parses, where `python`, their environment, has one: the syntax is theirs."""
    own = [python / bin for bin in (".pixi/envs/default/bin/python3", ".venv/bin/python3")] if python else []
    interpreter = next((bin for bin in own if bin.exists()), sys.executable)
    run = subprocess.run(
        [interpreter, "-I", DEFINED, *sources], cwd=root, capture_output=True, text=True, check=True
    )
    return json.loads(run.stdout)
