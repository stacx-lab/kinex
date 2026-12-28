import asyncio
import json
import os
import sys
from unittest.mock import Mock

import pytest

from kinex_cli.agent import control
from kinex_cli.agent.commands import command, program, record_args
from kinex_cli.agent.session import Session
from kinex_cli.core.workspace.workspace import atomic


async def test_catalog_refresh_and_live_permissions(prepared):
    ws = prepared
    session = Session(ws, host="pi")
    tool = ws.root / "tools" / "counter.json"
    atomic(tool, json.dumps(dict(description="counter", inputSchema={"type": "object"})))
    atomic(tool.with_suffix(".py"), "import kinex; kinex.finish(17)")
    try:
        assert "counter" not in session.catalog.tools
        with pytest.raises(ValueError, match="Unknown"):
            await session.call("counter", {})
        assert (await session.call("exec", {"file": str(tool.with_suffix(".py"))}, control=True))[
            "result"
        ] == 17
        assert await session.refresh_tools()
        assert "counter" in session.catalog.tools

        async def grant(permission, args):
            assert permission == "python_tool"
            return "session"

        assert (await session.call("counter", {}, grant))["result"] == 17
        assert (await session.call("counter", {}))["result"] == 17
        assert not await session.refresh_tools()
        assert session.permissions.granted
        tool.unlink()
        with pytest.raises(ValueError, match="changed or disappeared"):
            await session.call("counter", {})
        atomic(ws.root / "kinex.json", '{"permission":{"python_tool":"deny"}}')
        with pytest.raises(PermissionError):
            await session.call("counter", {}, grant)
        assert await session.refresh_tools()
        assert "counter" not in session.catalog.tools
        assert not session.permissions.granted
    finally:
        await session.close()


def test_program_arguments():
    values = program('--timeout 18 pick.py {"height": 0.2, "offset": [1,2]}')
    assert values == dict(file="pick.py", args=dict(height=0.2, offset=[1, 2]), timeout_s=18)
    values = program('"a b.py" object="red block" attempts=2 -- --verbose')
    assert values == dict(
        file="a b.py", args=dict(object="red block", attempts=2), argv=["--verbose"], timeout_s=120
    )


async def test_operator_commands(ws):
    session = Session(ws, host="pi")
    try:
        script = ws.cwd / "demo.py"
        script.write_text("def demo():\n    raise ValueError('</script><script>')")
        output = await command(session, "visualize", "demo.py:demo", None)
        page = (ws.cwd / output).read_text()
        assert "/*FLOW*/null" not in page and "</script><script>" not in page
        result = await command(session, "register", "arm", None)
        assert "Register a new device" in result["prompt"]
        assert not (ws.root / "python").exists()
        assert "record" not in session.catalog.tools
        assert (await command(session, "record", "status", None))["status"] == "idle"
        with pytest.raises(ValueError):
            await command(session, "unregister", "../", None)
    finally:
        await session.close()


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


@pytest.mark.parametrize("change", ["reload", "mode", "deny", "program"])
async def test_pending_approval_cannot_cross_a_policy_or_catalog_change(ws, change):
    program = ws.root / "tools/probe.py"
    atomic(program, "pass")
    atomic(program.with_suffix(".json"), '{"description":"probe","inputSchema":{"type":"object"}}')
    session = Session(ws, host="pi")
    entered, release = asyncio.Event(), asyncio.Event()

    async def grant(permission, args):
        entered.set()
        await release.wait()
        return "session"

    try:
        task = asyncio.create_task(session.call("probe", {}, grant))
        await asyncio.wait_for(entered.wait(), 2)
        if change == "reload":
            session.reload()
        elif change == "mode":
            session.permissions.reset("auto")
        elif change == "program":
            atomic(program, "raise AssertionError('changed during approval')")
            assert not await session.refresh_tools()  # The public schema is unchanged.
        else:
            atomic(ws.root / "kinex.json", '{"permission":{"python_tool":"deny"}}')
        release.set()
        with pytest.raises(PermissionError, match="expired|denied"):
            await task
        assert not session.permissions.granted
        assert not (ws.root / "python").exists()
        modules = (await session.call("lib", {}))["node"]["modules"]
        assert "calibration" in {module["name"] for module in modules}
    finally:
        await session.close()


async def test_refresh_does_not_redirect_a_queued_tool(ws):
    program = ws.root / "tools/probe.py"
    atomic(program, "pass")
    atomic(program.with_suffix(".json"), '{"description":"probe","inputSchema":{"type":"object"}}')
    session = Session(ws, host="pi")
    try:
        async with session.serialized():
            queued = asyncio.create_task(session.call("probe", {}))
            await asyncio.sleep(0)
            atomic(program, "raise AssertionError('queued call was redirected')")
            await session.refresh_tools()
        with pytest.raises(RuntimeError, match="changed while waiting"):
            await queued
        assert not (ws.root / "python").exists()
    finally:
        await session.close()


async def test_reloading_does_not_redirect_queued_calls(ws):
    session = Session(ws, host="pi")
    try:
        async with session.serialized():
            queued = asyncio.create_task(session.call("lib", {}))
            await asyncio.sleep(0)
            session.reload()
        with pytest.raises(RuntimeError, match="Cancelled"):
            await queued
        for name in ("workflow", "kinex_context"):
            with pytest.raises(ValueError, match="Unknown"):
                await session.call(name, {})
    finally:
        await session.close()


def test_record_arguments_for_shell_and_slash_commands(ws):
    assert record_args(["status"], ws) == {"action": "status", "verbose": False}
    assert record_args(["status"], ws, verbose=True) == record_args(["status", "--verbose"], ws)
    assert record_args(["start", "arm=10", "camera.image=5:bag"], ws)["devices"] == {
        "arm": {"rate": 10},
        "camera": {"operations": {"image": {"rate": 5, "format": "bag"}}},
    }
