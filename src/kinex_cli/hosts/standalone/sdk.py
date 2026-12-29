"""Prepare the pinned Pi SDK once, without installing a global CLI."""

import fcntl
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from kinex_cli.paths import ROOT

SOURCE = ROOT / "pi"


def sdk():
    if root := os.getenv("KINEX_PI_ROOT"):
        return Path(root).resolve()
    if (SOURCE / "node_modules/@earendil-works/pi-coding-agent/package.json").is_file():
        return SOURCE
    base = Path(os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache") / "kinex" / "pi"
    identity = hashlib.sha256(platform.machine().encode())
    # Only ship runtime files. Never descend into node_modules or tests.
    files = sorted(
        p.relative_to(SOURCE)
        for folder in (SOURCE, SOURCE / "ui", SOURCE / "session")
        for p in folder.iterdir()
        if p.suffix in (".ts", ".mjs") or p.name in ("package.json", "package-lock.json")
    )
    for file in files:
        identity.update(str(file).encode())
        identity.update(hashlib.sha256((SOURCE / file).read_bytes()).digest())
    root = base / identity.hexdigest()[:24]
    if root.is_dir():
        return root
    base.mkdir(parents=True, mode=0o700, exist_ok=True)
    with (base / ".install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if root.is_dir():
            return root
        if not shutil.which("npm"):
            raise ValueError("Install Node.js >=22.19 with npm to prepare the standalone Pi SDK")
        with TemporaryDirectory(dir=base) as directory:
            for file in files:
                target = Path(directory) / file
                target.parent.mkdir(exist_ok=True)
                shutil.copyfile(SOURCE / file, target)
            subprocess.run(
                [
                    "npm",
                    "ci",
                    "--ignore-scripts",
                    "--prefer-offline",
                    "--no-fund",
                    "--no-audit",
                    "--engine-strict",
                ],
                cwd=directory,
                stdout=sys.stderr,
                check=True,
            )
            os.rename(directory, root)
    return root


def application(opts, node, env):
    config = {
        key: getattr(opts, key)
        for key in (
            "auto",
            "yolo",
            "allow",
            "record",
            "model",
            "provider",
            "thinking",
            "resume",
            "session",
            "print",
            "export",
        )
    }
    config.update(
        python=sys.executable,
        mode="json" if opts.job_result else opts.mode,
        recording=opts.enable_recording,
        cont=opts.cont,
        evidence=str(Path(opts.job_result).with_name("tools.jsonl")) if opts.job_result else None,
    )
    env["KINEX_STANDALONE"] = json.dumps(config)
    return [node, str(sdk() / "main.mjs"), opts.prompt]


def event(item):
    kind = item.get("type")
    if kind == "kinex_result":
        return dict(answer=item["answer"])
    if kind == "message_end":
        msg = item.get("message", {})
        if msg.get("role") == "assistant":
            return dict(
                answer="".join(p["text"] for p in msg["content"] if p.get("type") == "text"),
                error=msg.get("errorMessage"),
                usage=msg.get("usage"),
            )
    return {}


if __name__ == "__main__":
    print(sdk())
