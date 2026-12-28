"""The Kinex console and native host launches."""

import argparse
import asyncio
import json
import os
import shutil
import sys
from pathlib import Path

from kinex_cli.agent import control
from kinex_cli.agent.commands import program_args, record_args, recording
from kinex_cli.core.runtime.environment import Environment
from kinex_cli.core.runtime.runtime import Runtime
from kinex_cli.core.workspace.workspace import Workspace
from kinex_cli.hosts.launch import HOSTS, launch


def options(argv):
    command = (
        argv[0]
        if argv and argv[0] in ("run", "mcp", "doctor", "exec", "control", "prepare", "devices")
        else ""
    )
    parser = argparse.ArgumentParser(
        prog=f"kinex {command}".strip(),
        description="Open Kinex standalone or attach Kinex to a native coding agent."
        if not command
        else None,
        epilog="Commands include run, exec, devices, control, prepare, doctor, code-as-policy and code-as-skill.",
    )
    parser.add_argument("--workspace", default=os.getcwd())
    if command == "exec":
        parser.add_argument("--timeout", "--timeout-s", type=float, default=120)
        parser.add_argument("file")
        parser.add_argument("args", nargs=argparse.REMAINDER)
    elif command == "control":
        parser.add_argument("--instance")
        parser.add_argument("action", choices=["instances", "stop", "status", "record"])
        parser.add_argument("values", nargs="*")
    elif command not in ("doctor", "devices", "prepare"):
        parser.add_argument(
            "--host",
            choices=[k for k in HOSTS if command != "mcp" or k != "pi"],
            default=None if command == "mcp" else os.getenv("KINEX_DEFAULT_HOST", "pi"),
        )
        parser.add_argument("--allow", action="append", default=[], metavar="PERMISSION")
        parser.add_argument(
            "--auto",
            action="store_true",
            help="Grant Kinex requests for this invocation. Workspace denials still apply.",
        )
        parser.add_argument(
            "--yolo", action="store_true", help="Auto approve and suppress standalone questions"
        )
        parser.add_argument("--enable-recording", action="store_true")
        parser.add_argument("--record", action="append", default=[], metavar="DEVICE=HZ")
        if command == "mcp":
            parser.add_argument("--evidence", help=argparse.SUPPRESS)
        if command != "mcp":
            parser.add_argument("--version", action="version", version="%(prog)s 1.3.0")
            parser.add_argument("-p", "--print", action="store_true", default=command == "run")
            parser.add_argument("--mode", choices=("json", "text"), default="text")
            parser.add_argument("--job-result", help=argparse.SUPPRESS)
            parser.add_argument("--timeout", type=float, help="Wall time in seconds for a headless task")
            parser.add_argument("--model")
            parser.add_argument("--provider")
            parser.add_argument("--thinking")
            group = parser.add_mutually_exclusive_group()
            group.add_argument("--continue", "-c", dest="cont", action="store_true")
            group.add_argument("--session")
            group.add_argument("--resume", "-r", action="store_true")
            group.add_argument("--export", metavar="SESSION")
            parser.add_argument("prompt", nargs="*")
    args = parser.parse_args(argv[1:] if command else argv)
    if getattr(args, "yolo", False):
        args.auto = True
    if hasattr(args, "prompt"):
        if (args.export or args.resume or args.provider) and args.host != "pi":
            parser.error("--export, --resume and --provider are standalone options")
        if args.export and len(args.prompt) > 1:
            parser.error("--export takes at most one output path")
        args.prompt = " ".join(args.prompt)
        if args.host == "pi" and args.mode == "json":
            args.print = True
        if args.host not in HOSTS:
            parser.error("Invalid KINEX_DEFAULT_HOST")
        if args.timeout is not None and (not args.print or not 0 < args.timeout < 1e9):
            parser.error("A positive --timeout requires run or -p")
        if args.print and not args.prompt:
            parser.error("Provide a prompt")
    return command, args


async def direct(ws, args):
    from kinex_cli.agent.lifecycle import supervise
    from kinex_cli.agent.session import Session

    values, argv = program_args(args.args)
    if not args.timeout > 0:
        raise ValueError("Timeout must be positive")
    session = Session(ws)
    async with supervise(session):
        return await session.call(
            "exec", dict(file=args.file, args=values, argv=argv, timeout_s=args.timeout), control=True
        )


def controls(ws, args):
    payload = {}
    if args.action == "record":
        payload = record_args(args.values, ws, verbose=True)
    elif args.action == "stop" and args.values:
        payload["deviceID"] = args.values[0]
    return asyncio.run(control.request(ws, args.action, args.instance, payload))


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] in ("code-as-policy", "code-as-skill"):
        root = Path(__file__).parent
        jobs = root / "jobs" if (root / "jobs").exists() else root.parent
        os.execv(sys.executable, [sys.executable, str(jobs / "campaign/main.py"), *argv])
    command, args = options(argv)
    try:
        ws = Workspace(args.workspace)
        if command == "mcp":
            from kinex_cli.agent.session import Session
            from kinex_cli.hosts.external.mcp import run_server

            session = Session(
                ws, recording=args.enable_recording, auto=args.auto, allow=args.allow, host=args.host
            )
            session.evidence = args.evidence
            asyncio.run(run_server(session, recording(args.record, ws.names()) if args.record else None))
            return 0
        if command == "doctor":
            env = Environment(ws)
            result = dict(
                workspace=str(ws.root),
                python=str(env.exe),
                ready=env.ready(),
                hosts={k: shutil.which(v) for k, v in HOSTS.items()},
                uv=shutil.which("uv"),
                pixi=shutil.which("pixi"),
            )
        elif command == "prepare":
            env = Environment(ws)
            asyncio.run(env.prepare())
            result = dict(python=str(env.exe), ready=env.ready())
        elif command == "devices":
            result = Runtime(ws).status()
        elif command == "exec":
            result = asyncio.run(direct(ws, args))
        elif command == "control":
            result = controls(ws, args)
        else:
            return launch(ws, args)
        print(json.dumps(result, ensure_ascii=False))
        if command == "control" and args.action == "stop":
            return int("error" in result or any(not v.get("success", True) for v in result.values()))
        return int(isinstance(result, dict) and "error" in result)
    except (asyncio.CancelledError, KeyboardInterrupt):
        return 130
    except Exception as e:
        print(f"Kinex: {e}", file=sys.stderr)
        return 1
