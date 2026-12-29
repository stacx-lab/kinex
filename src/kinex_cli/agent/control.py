"""Private, per-user control sockets. Never accept arbitrary tool calls."""

import asyncio
import hashlib
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4


def folder(ws):
    base = Path("/tmp") / f"kinex-{os.getuid()}"
    base.mkdir(mode=0o700, exist_ok=True)
    info = base.lstat()
    if base.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError(f"Unsafe control directory {base}")
    root = base / hashlib.sha256(os.fsencode(ws.root)).hexdigest()[:16]
    root.mkdir(mode=0o700, exist_ok=True)
    return root


@asynccontextmanager
async def serve(session):
    key = uuid4().hex
    path = folder(session.ws) / (key + ".sock")

    async def handle(reader, writer):
        try:
            line = await asyncio.wait_for(reader.readline(), 3)
            if not line:
                writer.close()
                return
            request = json.loads(line)
            action = request["action"]
            if action == "status":
                response = dict(
                    instance=key,
                    pid=os.getpid(),
                    host=session.host,
                    workspace=str(session.ws.root),
                    devices=session.rt.status(),
                    recording=session.recorder.info,
                )
            elif action == "stop":
                response = await session.call("device_stop", request.get("args", {}), control=True)
            elif action == "record":
                response = await session.call("record", request["args"], control=True)
            else:
                raise ValueError("Unsupported control command")
        except Exception as e:
            response = dict(error=str(e))
        try:
            writer.write(json.dumps(response).encode() + b"\n")
            await writer.drain()
        finally:
            writer.close()

    server = await asyncio.start_unix_server(handle, path=path)
    try:
        async with server:
            yield key
    finally:
        path.unlink(missing_ok=True)


async def request(ws, action, instance=None, args=None):
    async def send(path, command):
        reader, writer = await asyncio.open_unix_connection(path, limit=16 << 20)
        try:
            writer.write(json.dumps(dict(action=command, args=args or {})).encode() + b"\n")
            await writer.drain()
            return json.loads(await reader.readline())
        finally:
            writer.close()

    paths = []
    for path in folder(ws).glob("*.sock"):
        if instance and not path.stem.startswith(instance):
            continue
        try:
            # Probe socket liveness without reading workspace profiles on stop.
            _, writer = await asyncio.open_unix_connection(path)
            writer.close()
            paths.append(path)
        except (FileNotFoundError, ConnectionRefusedError):
            continue
    if action == "instances":
        return await asyncio.gather(*(send(path, "status") for path in paths))
    if len(paths) != 1:
        raise ValueError(f"Matched {len(paths)} instances. Use control instances and --instance ID.")
    return await send(paths[0], action)
