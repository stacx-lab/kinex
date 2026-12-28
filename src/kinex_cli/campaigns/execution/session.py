"""Run a native worker or a model-free policy in the same job sandbox."""

import os
import time
from dataclasses import dataclass

from ..jobs import run_group, sessions
from .native import command, turns
from .sandbox import containers_of, remove_containers, sandboxed


@dataclass
class Exit:
    status: str  # done, timeout or error
    code: int | None
    wall_s: int


def run_session(agent, cwd, record, prompt, deadline, sandbox, python, resume=False):
    record.mkdir(parents=True, exist_ok=True)
    if not resume:
        (record / "prompt.md").write_text(prompt)
    argv, env, credentials = command(agent, record, prompt, resume, sandbox=sandbox)
    own = [cwd, record / ".host"]
    if agent and agent.host == "pi":
        session = record / "session.jsonl"
        session.touch(exist_ok=True)
        own.append(session)
    # A container is named after this job's process, so that the driver can remove it if the job is killed.
    name = f"{containers_of(os.getpid())}{time.time_ns() // 1_000_000}" if sandbox == "docker" else None
    started = time.time()
    with open(record / "output.log", "ab") as log:
        try:
            code = run_group(
                sandboxed(
                    sandbox, argv, cwd, own, python, name, env, agent.host if agent else None, credentials
                ),
                deadline,
                cwd=cwd,
                env=env,
                stdout=log,
                stderr=log,
            )
        finally:
            if name:
                remove_containers(name)
    return Exit(
        "timeout" if code is None else "done" if code == 0 else "error", code, round(time.time() - started)
    )


def model_error(record):
    """The error a child's conversation ended on when its last model call failed, a rate limit say; Pi has retried it already."""
    if native := turns(record):
        return native[-1].get("error")
    last = {}
    for entry in sessions(record / "session.jsonl"):
        if entry.get("type") == "message" and (entry.get("message") or {}).get("role") == "assistant":
            last = entry["message"]
    if last.get("stopReason") != "error":
        return None
    return last.get("errorMessage") or "the model call failed"
