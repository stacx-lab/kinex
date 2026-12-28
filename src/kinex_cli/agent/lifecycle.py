"""Session lifetime and transport-independent results."""

import asyncio
import json
import mimetypes
import signal
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import anyio

from .control import serve


def library_text(value, depth=0):
    """Indent the first two levels and keep the lists of names and modules inline."""
    if depth == 2 or not value or not isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    indent = "  " * depth
    if isinstance(value, dict):
        lines = [f"{json.dumps(k)}: {library_text(v, depth + 1)}" for k, v in value.items()]
        left, right = "{}"
    else:
        lines = [library_text(item, depth + 1) for item in value]
        left, right = "[]"
    join = "\n" + indent + "  "
    return left + join + ("," + join).join(lines) + "\n" + indent + right


def result(session, name, arguments, value):
    if name == "lib":
        text = library_text(value)
    else:
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    failed = isinstance(value, dict) and "error" in value
    if name == "device_stop" and not failed:
        failed = any(not v.get("success", True) for v in value.values())
    files = []
    # Use the completed program's result. Its tool may have been removed while it ran.
    match value:
        case {"output": str(), "result": _, "file": list() as attachments}:
            for filename in attachments:
                path = session.ws.cwd / filename
                mime = mimetypes.guess_type(path)[0]
                if mime and mime.startswith("image/"):
                    files.append(dict(path=str(path), mimeType=mime))
    if name != "device_stop" and session.evidence:
        try:
            with Path(session.evidence).open("a") as out:
                print(json.dumps(dict(name=name, input=arguments, output=text, error=failed)), file=out)
        except OSError as error:
            text += f"\nCould not save job evidence: {error}"
    return dict(text=text, isError=failed, files=files)


@asynccontextmanager
async def supervise(session, record=None):
    """Expose operator controls during startup and always close the session on exit."""

    async def connect():
        try:
            if record:
                await session.call("record", dict(action="start", devices=record), control=True)
            elif session.host and session.ws.names():
                await session.warm()
        except asyncio.CancelledError:
            # An operator may interrupt warmup with /stop. Keep future requests usable.
            if record:
                session.startup_error = "Recording startup was interrupted"
        except Exception as e:
            print(f"Kinex startup failed: {e}", file=sys.stderr)
            session.startup_error = str(e)

    loop = asyncio.get_running_loop()
    current = asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM, current.cancel)
    try:
        async with serve(session):
            startup = asyncio.create_task(connect())
            try:
                yield startup
            finally:
                if not startup.done():
                    startup.cancel()
                await asyncio.gather(startup, return_exceptions=True)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)
        with anyio.CancelScope(shield=True):
            await session.close()
