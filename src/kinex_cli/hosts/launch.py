"""Per-invocation native CLI configuration. All sessions belong to their host."""

import json
import os
import shutil
import signal
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from kinex_cli.core.workspace.workspace import atomic

from .external import antigravity, claude, codex
from .external.instructions import native_instructions
from .standalone import sdk

HOSTS = {"pi": "node", "codex": "codex", "claude": "claude", "antigravity": "agy"}


def binary(host):
    exe = shutil.which(os.getenv("KINEX_NATIVE_EXECUTABLE", HOSTS[host]))
    if not exe and host == "pi":
        raise ValueError("Install Node.js >=22.19 for the Kinex standalone terminal")
    if not exe:
        raise ValueError(f"Install {HOSTS[host]} and sign in with its native CLI")
    return exe


def server_config(ws, options):
    args = ["-I", "-m", "kinex_cli", "mcp", "--workspace", str(ws.cwd), "--host", options.host]
    if options.auto:
        args += ["--auto"]
    if options.enable_recording:
        args += ["--enable-recording"]
    for allow in options.allow:
        args += ["--allow", allow]
    for spec in options.record:
        args += ["--record", spec]
    if options.job_result:
        args += ["--evidence", str(Path(options.job_result).with_name("tools.jsonl"))]
    return dict(command=sys.executable, args=args)


@contextmanager
def invocation(ws, options):
    host = options.host
    exe = binary(host)
    env = os.environ.copy()
    env.pop("KINEX_NATIVE_EXECUTABLE", None)
    if host == "pi":
        yield sdk.application(options, exe, env), env
        return
    config = server_config(ws, options)
    instructions = native_instructions(ws)
    args = [exe]
    if options.model:
        args += ["--model", options.model]
    if host == "codex":
        args += codex.arguments(options, config, instructions)
    else:
        if options.thinking:
            args += ["--effort", options.thinking]
        if host == "antigravity":
            with antigravity.invocation(args, env, options, config, instructions) as command:
                yield command
            return
        args += claude.arguments(options, config, instructions)
    yield args + (["--", options.prompt] if options.prompt else []), env


def event(host, item):
    """Normalize the final answer, resume key and reported usage."""
    if item.get("type") == "result":
        return dict(
            answer=item.get("result", ""),
            session=item.get("session_id") or item.get("conversation_id"),
            usage=item.get("usage"),
            cost=item.get("total_cost_usd"),
            error=item.get("result") if item.get("is_error") else None,
        )
    if host == "pi":
        return sdk.event(item)
    if host == "codex":
        return codex.event(item)
    return {}


def launch(ws, options):
    with invocation(ws, options) as (args, env):
        # Text mode lets Pi write just the answer, avoiding a second trip for images and tool events.
        capture = options.print and (
            options.host in ("codex", "claude") or options.mode == "json" or bool(options.job_result)
        )
        proc = subprocess.Popen(
            args,
            cwd=ws.cwd,
            env=env,
            text=True,
            stdout=subprocess.PIPE if capture else None,
            stdin=subprocess.DEVNULL if options.print else None,
        )

        def forward(sig, frame):
            if proc.poll() is None:
                proc.send_signal(sig)

        old = {s: signal.signal(s, forward) for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}

        def expire(sig, frame):
            raise TimeoutError(f"{options.host} timed out after {options.timeout}s")

        if options.timeout:
            old[signal.SIGALRM] = signal.signal(signal.SIGALRM, expire)
            signal.setitimer(signal.ITIMER_REAL, options.timeout)
        summary = {}
        try:
            if capture:
                for line in proc.stdout:
                    if options.mode == "json":
                        print(line, end="", flush=True)
                    try:
                        item = json.loads(line)
                    except ValueError:
                        print(line, end="", file=sys.stderr)
                        continue
                    if isinstance(item, dict):
                        summary.update(event(options.host, item))
                if options.mode != "json":
                    if summary.get("answer"):
                        print(summary["answer"])
                    if summary.get("error"):
                        print(summary["error"], file=sys.stderr)
            code = proc.wait()
        finally:
            if options.timeout:
                signal.setitimer(signal.ITIMER_REAL, 0)
            for sig, handler in old.items():
                signal.signal(sig, handler)
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        if options.job_result:
            path = Path(options.job_result)
            if not code and not summary.get("answer") and not summary.get("error"):
                summary["error"] = "Missing native result"
            if options.host == "codex" and options.session and summary.get("usage"):
                codex.subtract_previous_usage(path, options.session, summary["usage"])
            atomic(path, json.dumps(dict(host=options.host, code=code, **summary)))
        return 128 - code if code < 0 else code or int(bool(summary.get("error")))
