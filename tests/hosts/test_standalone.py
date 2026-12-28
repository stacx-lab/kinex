import asyncio
import json
import os
import sys
from unittest.mock import Mock

import pytest

from kinex_cli.agent import control
from kinex_cli.agent.session import Session


async def test_stop_during_approval_and_execution(prepared):
    config = dict(recording=False, auto=False, allow=[], evidence=None, record=[], yolo=False)
    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-I",
        "-m",
        "kinex_cli.hosts.standalone.bridge",
        cwd=prepared.cwd,
        env=dict(os.environ, KINEX_STANDALONE=json.dumps(config)),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )

    async def send(sid, op, **options):
        proc.stdin.write(json.dumps(dict(id=sid, op=op, **options)).encode() + b"\n")
        await proc.stdin.drain()

    async def receive():
        return json.loads(await asyncio.wait_for(proc.stdout.readline(), 5))

    try:
        await send(1, "catalog")
        catalog = (await receive())["value"]
        assert "exec" in {t["name"] for t in catalog["tools"]}
        assert not {"workflow", "kinex_context"} & {t["name"] for t in catalog["tools"]}
        await send(2, "tool", name="exec", args={"python": "raise AssertionError()"})
        assert (await receive())["ask"] == "python_tool"
        await send(3, "command", name="stop", args="")
        replies = {row["id"]: row for row in [await receive(), await receive()]}
        assert replies[2]["cancelled"] and not replies[3]["value"]["isError"]
        await send(4, "mode", name="auto")
        assert (await receive())["value"] == "auto"
        await send(
            5,
            "tool",
            name="exec",
            args={"python": "import os,time; open('pid','w').write(str(os.getpid())); time.sleep(60)"},
        )
        for _ in range(400):
            if (prepared.cwd / "pid").exists():
                break
            await asyncio.sleep(0.025)
        pid = int((prepared.cwd / "pid").read_text())
        assert await asyncio.wait_for(control.request(prepared, "stop"), 1) == {}
        assert (await receive())["cancelled"]
    finally:
        proc.stdin.close()
        await asyncio.wait_for(proc.wait(), 10)
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


async def test_stop_interrupts_warmup_without_poisoning_next_request(ws, monkeypatch):
    from kinex_cli.agent.lifecycle import supervise
    from kinex_cli.hosts.standalone.bridge import Connection

    session = Session(ws, host="pi")
    entered = asyncio.Event()

    async def wait_for_device():
        entered.set()
        await asyncio.Future()

    async def run(startup):
        await entered.wait()
        bridge = Connection(session)
        stop = dict(op="command", id=1, name="stop", args="")
        assert not (await bridge.dispatch(stop, startup))["isError"]
        ready = await bridge.dispatch(dict(op="context", id=2), startup)
        assert not ready["error"] and ready["content"]
        assert (await bridge.dispatch(dict(op="context", id=3), startup))["content"] is None

    monkeypatch.setattr(session.rt, "warm", wait_for_device)
    monkeypatch.setattr(ws, "names", lambda: ["pending"])
    async with asyncio.timeout(2), supervise(session) as startup:
        await run(startup)


async def test_device_context_uses_live_schema_and_refreshes_on_edit(ws, monkeypatch):
    from types import SimpleNamespace

    from kinex_cli.hosts.standalone.context import snapshot

    op = dict(
        transport="service",
        direction="input",
        description="read sensor",
        endpoint="/internal",
        type="std_srvs/srv/Trigger",
    )
    profile = ws.update(
        "device", dict(type="other", name="probe", description="demo", operations=dict(read=op), runtime={})
    )
    session = Session(ws, host="pi")
    schema = dict(interface=dict(response=dict(success="boolean")), types={})
    session.rt.devices["probe"] = SimpleNamespace(
        peer=SimpleNamespace(closed=False), profile=profile, interfaces={op["type"]: schema}
    )
    state = snapshot(session)
    assert "read sensor" in state["operations"]["probe.read"]
    assert "/internal" not in json.dumps(state)
    assert state["interfaces"][op["type"]]["response"]["success"] == "boolean"
    session.rt.devices.clear()
    read_profile = Mock(wraps=ws.profile)
    monkeypatch.setattr(ws, "profile", read_profile)
    assert not snapshot(session)["interfaces"]
    read_profile.assert_called_once_with("probe")
    ws.profile("probe")["operations"].clear()
    assert "read" in ws.profile("probe")["operations"]
    path = ws.device_dir("probe") / "profile.yaml"
    stat = path.stat()
    path.write_text(path.read_text().replace("demo", "test"))
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    assert snapshot(session)["devices"]["probe"]["description"] == "test"
    await session.close()
