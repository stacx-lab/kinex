"""The one place a campaign starts a Kinex: a stock headless `kinex run` in a sandbox,
recorded in its own folder (prompt.md, session.jsonl, output.log). A child starts no
sub-agents unless it has helpers, which keep their sessions beside its own: such a child
may write its whole record folder, and its pi-subagents reads the configuration given
it. A child without an agent is sent a direct command, which calls no model."""
import os
import time
from dataclasses import dataclass

from jobs import run_group, sessions
from sandbox import KINEX, NODE, containers_of, remove_containers, sandboxed


@dataclass
class Exit:
    status: str  # done, timeout or error
    code: int | None
    wall_s: int


def run_session(agent, cwd, record, prompt, deadline, sandbox, python, resume=False, helpers=None):
    """Runs the child to its end or its deadline; a child stopped with its job raises Stopped, since it ended nothing.
    `agent` is the model it runs on and how hard that thinks, or None for a direct command. `cwd` is the only folder it
    writes besides its record; `python` the campaign's shared environment, which it reads. `helpers`, for a child that
    has them, is the folder of their pi-subagents configuration."""
    record.mkdir(parents=True, exist_ok=True)
    session = record / "session.jsonl"
    if not resume:
        (record / "prompt.md").write_text(prompt)
        session.write_text("")
    model = ["--model", agent.model, *(["--thinking", agent.thinking] if agent.thinking else [])] if agent else []
    argv = [NODE, KINEX, "run", "--yolo", *model, "--session", session, "--", prompt]
    # ROS_HOME and ROS_LOG_DIR name host folders the sandbox lacks: without them ROS logs in the sandbox's ~/.ros.
    # A child is a session of its own, not a sub-agent of whatever started the driver; its helpers start none.
    env = {name: value for name, value in os.environ.items() if name not in ("ROS_HOME", "ROS_LOG_DIR") and not name.startswith("PI_SUBAGENT")}
    env["PI_SUBAGENT_MAX_DEPTH"] = "1" if helpers else "0"
    # A container is named after this job's process, so that the driver can remove it if the job is killed.
    name = f"{containers_of(os.getpid())}{time.time_ns() // 1_000_000}" if sandbox == "docker" else None
    own = [cwd, record if helpers else session]
    started = time.time()
    with open(record / "output.log", "ab") as log:
        try:
            code = run_group(sandboxed(sandbox, argv, cwd, own, python, name, env, helpers), deadline, cwd=cwd, env=env, stdout=log, stderr=log)
        finally:
            if name:
                remove_containers(name)
    return Exit("timeout" if code is None else "done" if code == 0 else "error", code, round(time.time() - started))


def model_error(record):
    """The error a child's conversation ended on when its last model call failed, a rate limit say; Pi has retried it already."""
    replies = [entry["message"] for entry in sessions(record / "session.jsonl")
               if entry.get("type") == "message" and (entry.get("message") or {}).get("role") == "assistant"]
    if not replies or replies[-1].get("stopReason") != "error":
        return None
    return replies[-1].get("errorMessage") or "the model call failed"
