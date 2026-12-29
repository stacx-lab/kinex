"""Trusted terminal commands. Never register this dispatcher as a model tool."""

import asyncio
import json
import re
import shlex
import shutil
import sys

from kinex_cli.core.runtime.process import run
from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.paths import DATA, PROGRAM
from kinex_cli.setup.workflows import WORKFLOWS, workflow

COMMANDS = {
    "devices": "List devices and activation intent",
    "load": "Activate devices <device|all>",
    "unload": "Deactivate devices <device|all>",
    "ping": "Inspect live status <device|all>",
    "stop": "Stop actuators [device]",
    "record": "Capture observations start|snap|stop|status",
    "lib": "Browse the function library [module.function]",
    "exec": "Run a program [--timeout seconds] file.py [name=value ...]",
    "visualize": "Draw the flow of a Python file or function",
    "unregister": "Unload and remove a local device",
    "register": "Prepare an unloaded device profile",
    "onboarding": "Prepare the robot and task prerequisites",
    "calibrate": "Resolve calibration prerequisites",
}


async def visualize(ws, target, output=None):
    if ".py" in target:
        source, _, function = target.partition(":")
        file = ws.cwd / source
    else:
        entry = (await asyncio.to_thread(ws.resources.library, target))["node"]
        if entry["kind"] != "function":
            raise ValueError("Expected file.py[:function] or module.function")
        file, function = entry["file"], target.split(".")[-1]
    flow = json.loads(
        await run(
            [
                sys.executable,
                "-I",
                str(PROGRAM / "host/flow.py"),
                str(file),
                function,
                *map(str, ws.resources.roots("lib")),
            ],
            ws.cwd,
            None,
        )
    )
    name = re.sub(r"[^\w.-]+", "_", flow["functions"][flow["entry"]]["path"])
    path = ws.cwd / output if output else ws.root / "flow" / f"{name}.html"
    contents = json.dumps(flow).replace("<", "\\u003c")
    atomic(path, (DATA / "viewer/flow.html").read_text().replace("/*FLOW*/null", contents))
    return str(path)


def recording(specs, names):
    devices = {}
    for token in (item for spec in specs for item in spec.split()):
        target, _, rate = token.partition("=")
        hz, _, fmt = rate.partition(":")
        name, _, operation = (
            target.rpartition(".") if target not in names and "." in target else (target, "", "")
        )
        spec = devices.setdefault(name, {})
        if not float(hz) > 0 or fmt and (not operation or fmt not in ("video", "bag")):
            raise ValueError("Use --record arm=10 or --record camera.image=10:bag")
        if operation:
            spec.setdefault("operations", {})[operation] = dict(
                rate=float(hz), **({"format": fmt} if fmt else {})
            )
        else:
            spec["rate"] = float(hz)
    return devices


def program_args(tokens):
    values = {}
    argv = []
    for i, token in enumerate(tokens):
        if token == "--":
            argv = tokens[i + 1 :]
            break
        key, sep, value = token.partition("=")
        if not sep:
            raise ValueError("Use key=value or -- before program arguments")
        try:
            values[key] = json.loads(value)
        except ValueError:
            values[key] = value
    return values, argv


def program(line):
    timeout = 120
    if line.startswith("--timeout "):
        _, seconds, line = line.split(maxsplit=2)
        timeout = float(seconds)
        if not 0 < timeout <= 2147483:
            raise ValueError("Invalid program timeout")
    if not line:
        raise ValueError("Provide a program file")
    # Preserve JSON object keys, which a shell tokenizer would otherwise unquote.
    match = re.fullmatch(r"(\S+)\s+(\{.*\})", line, flags=re.S)
    if match:
        file, args = match.groups()
        return dict(file=file, args=json.loads(args), timeout_s=timeout)
    file, *tokens = shlex.split(line)
    args, argv = program_args(tokens)
    return dict(file=file, args=args, argv=argv, timeout_s=timeout)


def record_args(tokens, ws, *, verbose=False):
    if not tokens:
        raise ValueError("Expected record start|snap|stop|status")
    action, *args = tokens
    data = dict(action=action)
    if action == "start":
        data["devices"] = recording(args, ws.names())
    elif action == "snap":
        data["devices"] = args
    elif action == "stop" and args:
        if args[0] in ("success", "partial", "failure"):
            data["outcome"] = args.pop(0)
        if args:
            data["summary"] = " ".join(args)
    elif action == "status":
        data["verbose"] = verbose or "--verbose" in args
    return data


async def command(session, name, line, confirm):
    ws = session.ws
    line = line.strip()
    if name in WORKFLOWS:
        if name == "register" and not line:
            raise ValueError("Usage: /register <type-or-template>")
        return {"prompt": workflow(name, line)}
    if name == "stop":
        return await session.call("device_stop", {"deviceID": line} if line else {}, control=True)
    if name == "exec":
        return await session.call("exec", program(line), control=True)
    if name == "devices":
        return await asyncio.to_thread(session.rt.status)
    if name == "record":
        return await session.call("record", record_args(shlex.split(line), ws), control=True)
    if name == "lib":
        return await session.call("lib", {"path": line} if line else {}, control=True)
    if name == "visualize":
        return await visualize(ws, *shlex.split(line))
    if name == "unregister":
        if not line or line == "all" or line not in ws.names():
            raise ValueError("Specify one registered device")
        folder = ws.device_dir(line)
        if not folder.resolve().is_relative_to(ws.root.resolve()) or folder.is_symlink():
            raise ValueError("Expected a local device directory")
        if not await confirm("unregister", f"Unload and delete {folder} and its contents?"):
            return "Cancelled"
        await session.call("device", dict(deviceID=line, action="unload"), control=True)
        async with session.serialized():
            if line in session.rt.devices:
                raise ValueError("Device was reloaded before removal")
            await asyncio.to_thread(shutil.rmtree, folder)
        return f"{line} unregistered"
    if name in ("load", "unload", "ping"):
        if not line:
            raise ValueError(f"Usage: /{name} <device|all>")
        results = {}
        for device in ws.names() if line == "all" else [line]:
            args = dict(deviceID=device, action="status" if name == "ping" else name)
            results[device] = await session.call("device", args, control=True)
        return results
    raise ValueError(f"Unknown command /{name}")
