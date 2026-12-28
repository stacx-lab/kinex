"""Private, multiplexed connection from one Pi application to its Python session."""

import asyncio
import json
import os
import sys

from kinex_cli.agent.commands import COMMANDS, command, recording
from kinex_cli.agent.lifecycle import result, supervise
from kinex_cli.agent.session import Session
from kinex_cli.core.workspace.workspace import Workspace
from kinex_cli.hosts.standalone.context import instructions, snapshot
from kinex_cli.paths import DATA
from kinex_cli.setup.workflows import WORKFLOWS


def status(devices, recording):
    return dict(
        devices=list(devices),
        loaded=sum(bool(d.get("loaded")) for d in devices.values()),
        recording=recording,
    )


class Connection:
    def __init__(self, session):
        self.session = session
        self.pending = {}
        self.approvals = {}
        self.previous = {}
        self.write_lock = asyncio.Lock()

    async def send(self, **msg):
        data = json.dumps(msg, ensure_ascii=False, allow_nan=False).encode() + b"\n"
        async with self.write_lock:
            await asyncio.to_thread(sys.stdout.buffer.write, data)
            await asyncio.to_thread(sys.stdout.buffer.flush)

    async def dispatch(self, req, startup):
        sid = req["id"]
        session = self.session
        op = req["op"]
        name, args = req.get("name"), req.get("args", {})

        async def confirm(permission, subject):
            answer = asyncio.get_running_loop().create_future()
            self.approvals[sid] = answer
            try:
                await self.send(id=sid, ask=permission, subject=subject)
                return await answer
            finally:
                self.approvals.pop(sid, None)

        if op == "catalog":
            if req.get("reload"):
                session.reload()
            return dict(
                tools=list(session.catalog.tools.values()),
                custom=list(session.catalog.files),
                commands=COMMANDS,
                instructions=instructions(),
                mode=session.permissions.mode,
                devices=session.ws.names(),
                unattended=(DATA / "prompts/unattended-answer.txt").read_text().strip(),
                yolo=(DATA / "prompts/yolo-answer.txt").read_text().strip(),
            )
        if op == "mode":
            session.permissions.reset(name)
            return session.permissions.mode
        if op == "permission":
            if name not in ("shell", "write", "edit"):
                raise ValueError("Invalid permission")
            return await session.permissions.check(name, args, confirm)
        if op == "status":
            devices = await asyncio.to_thread(session.rt.status)
            return status(devices, session.recorder.info)
        if op == "context":
            await asyncio.shield(startup)
            changed = await session.refresh_tools()
            state = await asyncio.to_thread(snapshot, session)
            conflicts = session.catalog.files.keys() & set(req.get("reserved", ()))
            state["problems"].extend(f"Kinex tool conflicts with Pi: {name}" for name in sorted(conflicts))
            sections = {
                key: json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                for key, v in state.items()
            }
            delta = [
                f"{k}:\n{v}" for k, v in sections.items() if req.get("full") or self.previous.get(k) != v
            ]
            self.previous = sections
            devices = state["devices"]
            return dict(
                custom=session.catalog.custom if changed or req.get("full") else None,
                content="<kinex_context>\n" + "\n\n".join(delta) + "\n</kinex_context>" if delta else None,
                **status(devices, state["recording"]),
                warnings=[f"{n}: {d['error']}" for n, d in devices.items() if d.get("error")],
                error=session.startup_error,
            )
        if op == "command":
            if name != "stop":
                await asyncio.shield(startup)
            value = await command(session, name, args, confirm)
            if name in WORKFLOWS:
                return value
            return result(session, "device_stop" if name == "stop" else name, args, value)
        if op == "tool":
            value = await session.call(name, args, confirm)
            return result(session, name, args, value)
        raise ValueError("Unknown standalone operation")

    async def handle(self, req, startup):
        sid = req["id"]
        try:
            data = await self.dispatch(req, startup)
            await self.send(id=sid, value=data)
        except asyncio.CancelledError:
            await self.send(id=sid, error="Cancelled", cancelled=True)
        except Exception as error:
            await self.send(
                id=sid, error=str(error) or type(error).__name__, denied=isinstance(error, PermissionError)
            )
        finally:
            self.pending.pop(sid, None)

    async def recording_updates(self):
        recorder = self.session.recorder
        while True:
            await recorder.changed.wait()
            recorder.changed.clear()
            info = recorder.info
            await self.send(recording={k: info.get(k) for k in ("status", "id", "summary", "capture_errors")})

    async def run(self, startup):
        reader = asyncio.StreamReader(limit=64 << 20)
        transport, _ = await asyncio.get_running_loop().connect_read_pipe(
            lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer
        )
        updates = asyncio.create_task(self.recording_updates())
        try:
            while line := await reader.readline():
                req = json.loads(line)
                sid = req["id"]
                if "reply" in req:
                    answer = self.approvals.get(sid)
                    if answer and not answer.done():
                        answer.set_result(req["reply"])
                elif req["op"] == "cancel":
                    if task := self.pending.get(sid):
                        task.cancel()
                else:
                    self.pending[sid] = asyncio.create_task(self.handle(req, startup))
        finally:
            transport.close()
            active = [updates, *self.pending.values()]
            for task in active:
                task.cancel()
            await asyncio.gather(*active, return_exceptions=True)


async def main():
    cfg = json.loads(os.environ.pop("KINEX_STANDALONE"))
    ws = Workspace(os.getcwd())
    session = Session(
        ws, recording=cfg["recording"], auto=cfg["auto"], allow=cfg["allow"], host="pi", yolo=cfg["yolo"]
    )
    session.evidence = cfg["evidence"]
    specs = recording(cfg["record"], ws.names()) if cfg["record"] else None
    async with supervise(session, specs) as startup:
        await Connection(session).run(startup)


if __name__ == "__main__":
    asyncio.run(main())
