import asyncio
import json
import os
import sys
from pathlib import Path

import pytest

from kinex_cli.agent import control
from kinex_cli.agent.session import Session
from kinex_cli.agent.tools import Catalog
from kinex_cli.core.runtime.environment import Environment, receipt
from kinex_cli.core.runtime.process import Peer
from kinex_cli.core.runtime.runtime import Runtime
from kinex_cli.core.workspace.workspace import Workspace, atomic
from kinex_cli.setup.plan import Setup


def other(name="probe"):
    return dict(
        name=name,
        type="other",
        description="Test sensor",
        runtime={},
        operations={
            "stop": dict(
                transport="service",
                type="std_srvs/srv/Trigger",
                direction="input",
                description="",
                endpoint="stop",
            )
        },
    )


def test_late_discovery_and_overrides(ws):
    nested = ws.cwd / "sub"
    nested.mkdir()
    far = ws.config_dir / "lib" / "local.py"
    atomic(far, "def count(): return 1")
    local = ws.root / "lib" / "local.py"
    atomic(local, "def count(value: int=2): return value")
    atomic(ws.root / "skills/test/SKILL.md", "---\nname: test\ndescription: local\n---\nhello")
    child = Workspace(nested)
    assert child.root == ws.root
    assert child.resources.skills()["test"][0] == "local"
    assert child.resources.library("local.count")["node"]["file"] == str(local)
    local.unlink()
    assert child.resources.library("local.count")["node"]["file"] == str(far)
    assert not Environment(ws).ready()
    assert not (ws.root / "python").exists()


def test_receipt_excludes_products(ws):
    src = ws.cwd / "interfaces"
    atomic(src / "Demo.msg", "int32 x")
    old = receipt("jazzy", [src])
    atomic(src / "build/Demo.msg", "int32 y")
    assert receipt("jazzy", [src]) == old
    atomic(src / "Demo.msg", "int32 z")
    assert receipt("jazzy", [src]) != old


def test_profiles(ws):
    p = ws.update("device", other())
    assert not p["loaded"] and p["runtime"]["ready_timeout_s"] == 30
    assert p["operations"]["stop"]["qos"]["depth"] == 1
    with pytest.raises(ValueError, match="activation"):
        ws.update("device", dict(name="probe", loaded=True))
    with pytest.raises(ValueError):
        ws.update("device", dict(name="probe", operations={"stop": {"type": "bad"}}))
    assert ws.profile("probe") == p
    with pytest.raises(ValueError):
        ws.update("device", other("../bad"))


def test_plan_checks_revision_dependencies_and_evidence(ws):
    setup = Setup(ws)
    node = dict(
        id="verify",
        title="Check fixture",
        kind="verify",
        skill="setup-device",
        outputs=[dict(kind="file", path="calibration.tsv")],
    )
    plan = dict(version=1, nodes=[node], task=dict(objective="Test", targets=["verify"]))
    result = setup.call("save", revision=0, plan=plan)
    assert result["next"] == ["verify"]
    with pytest.raises(ValueError):
        setup.call("save", revision=0, plan=plan)
    with pytest.raises(ValueError):
        setup.call("save", revision=1, plan={**plan, "nodes": [{**node, "dependsOn": ["verify"]}]})
    outcome = dict(status="done", note="Verified", evidence=["calibration.tsv"])
    with pytest.raises(ValueError):
        setup.call("record", revision=1, node="verify", outcome=outcome)
    atomic(ws.root / "calibration.tsv", "ok")
    assert setup.call("record", revision=1, node="verify", outcome=outcome)["taskSatisfied"]
    (ws.root / "calibration.tsv").unlink()
    assert setup.call("read")["nodes"][0]["status"] == "stale"


async def test_reuse_program_host(prepared):
    rt = Runtime(prepared)
    try:
        result = await rt.execute(
            python="import kinex; print('ok'); kinex.finish(kinex.args())", args={"n": 2}
        )
        assert result == dict(result={"n": 2}, output="ok\n")
        peer = rt.program
        again = await rt.execute(python="import kinex; kinex.finish(kinex.args())")
        assert again == dict(result={}, output="")
        assert rt.program is peer
    finally:
        await rt.close()
    assert peer.proc.returncode is not None


async def test_timeout_kills_owned_children(prepared):
    rt = Runtime(prepared)
    try:
        await rt.execute(python="pass")
        peer = rt.program
        with pytest.raises(TimeoutError):
            await rt.execute(python="import time;time.sleep(80)", timeout_s=0.3)
        assert rt.program is None and peer.closed and peer.proc.returncode is not None
        assert (await rt.execute(python="import kinex;kinex.finish(1)"))["result"] == 1
    finally:
        await rt.close()


async def test_denial_invalidates_queued_requests(ws):
    atomic(ws.root / "kinex.json", '{"permission":{"python_tool":"ask"}}')
    session = Session(ws)
    entered = asyncio.Event()

    async def deny(permission, args):
        entered.set()
        await asyncio.sleep(0.02)
        return False

    task = asyncio.create_task(session.call("exec", dict(python="pass"), confirm=deny))
    await entered.wait()
    with pytest.raises(RuntimeError, match="Cancelled"):
        await session.call("lib", {})
    with pytest.raises(PermissionError):
        await task
    atomic(ws.root / "kinex.json", '{"permission":{"python_tool":"deny"}}')
    with pytest.raises(PermissionError):
        await Session(ws, auto=True).call("exec", dict(python="pass"))
    assert not (ws.root / "python").exists()


@pytest.fixture
async def loaded_probe(prepared, monkeypatch):
    ws = prepared
    session = Session(ws, auto=True)
    rt = session.rt
    real = rt.env.launch

    async def launch(module, profile=None, callback=None):
        if module == "device":
            return await Peer.open(
                [
                    sys.executable,
                    Path(__file__).resolve().parents[1] / "tests/program/fixtures/protocol-host.py",
                ],
                ws.device_dir("probe"),
                os.environ.copy(),
            )
        return await real(module, profile, callback)

    monkeypatch.setattr(rt.env, "launch", launch)
    ws.update("device", other())
    try:
        await session.call("device", dict(action="load", deviceID="probe"))
        assert ws.profile("probe")["loaded"]
        peer = rt.devices["probe"].peer
        yield session
    finally:
        await session.close()
    assert peer.proc.returncode is not None


async def test_stop_ignores_broken_profiles_and_bypasses_queue(loaded_probe):
    session = loaded_probe
    ws, rt = session.ws, session.rt
    async with control.serve(session) as instance:
        assert (await control.request(ws, "instances"))[0]["instance"] == instance
        job = asyncio.create_task(session.call("exec", dict(python="import time;time.sleep(60)")))
        async with asyncio.timeout(5):
            while not rt.running:
                if job.done():
                    pytest.fail(str(job.result()))
                await asyncio.sleep(0.01)
        queued = asyncio.create_task(session.call("lib", {}))
        atomic(ws.device_dir("probe") / "profile.yaml", "broken: [")
        atomic(ws.root / "kinex.json", "{")
        outcome = await asyncio.wait_for(control.request(ws, "stop", instance), 0.7)
        assert outcome.get("probe", {}).get("stopped"), outcome
        with pytest.raises(asyncio.CancelledError):
            await job
        with pytest.raises(RuntimeError, match="Cancelled"):
            await queued
    assert not await control.request(ws, "instances")


async def test_custom_tools_and_record_visibility(prepared):
    ws = prepared
    for name in ("exec", "measure"):
        atomic(
            ws.root / f"tools/{name}.json",
            json.dumps(dict(description="Tool", inputSchema={"type": "object"})),
        )
        atomic(ws.root / f"tools/{name}.py", "from kinex import finish;finish('custom')")
    session = Session(ws, auto=True)
    catalog = session.catalog
    assert "exec" not in catalog.files and "record" not in catalog.tools and catalog.problems
    try:
        assert (await session.call("measure", {}))["result"] == "custom"
        with pytest.raises(ValueError):
            await session.call("record", dict(action="status"))
        assert (await session.call("record", dict(action="status"), control=True))["status"] == "idle"
    finally:
        await session.close()


async def test_failed_load_releases_owned_child_and_leaves_intent_off(ws, monkeypatch):
    rt = Runtime(ws)
    launched = []

    async def launch(module, profile):
        peer = await Peer.open(
            [sys.executable, Path(__file__).resolve().parents[1] / "tests/program/fixtures/protocol-host.py"],
            ws.device_dir(profile["name"]),
            os.environ.copy(),
        )
        launched.append(peer)
        return peer

    monkeypatch.setattr(rt.env, "launch", launch)
    ws.update("device", other())
    atomic(
        ws.device_dir("probe") / "handler.py",
        "def dispatch(action,args,event): raise ValueError('device offline')",
    )
    with pytest.raises(RuntimeError, match="device offline"):
        await rt.load("probe")
    assert launched[0].proc.returncode is not None
    assert not rt.devices and not ws.profile("probe")["loaded"]
    await rt.close()


async def test_lifecycle_survives_connection_shutdown(ws, monkeypatch):
    async def launch(module, profile):
        return await Peer.open(
            [sys.executable, Path(__file__).resolve().parents[1] / "tests/program/fixtures/protocol-host.py"],
            ws.device_dir(profile["name"]),
            os.environ.copy(),
        )

    ws.update("device", other())
    for initial in (True, False):
        rt = Runtime(ws)
        monkeypatch.setattr(rt.env, "launch", launch)
        try:
            await rt.warm()
            if initial:
                assert not rt.devices
                await rt.load("probe")
                assert ws.profile("probe")["loaded"]
            else:
                assert rt.status()["probe"]["ready"]
                await rt.unload("probe")
                assert not ws.profile("probe")["loaded"]
        finally:
            await rt.close()


async def test_program_and_browser_find_the_same_calibration_library(prepared):
    runtime = Runtime(prepared)
    try:
        module = prepared.resources.library("calibration")["node"]
        assert Path(module["file"]).name == "__init__.py"
        result = await runtime.execute(
            python="from kinex import finish, lib; finish(lib.calibration.__file__)"
        )
        assert result["result"] == module["file"]
    finally:
        await runtime.close()


@pytest.mark.parametrize(
    "invalid",
    [None, {"description": 1}, {"description": "test", "inputSchema": {"type": "object", "required": 42}}],
)
def test_broken_tool_is_reported_without_disabling_other_tools(ws, invalid):
    atomic(ws.root / "tools/bad.json", json.dumps(invalid))
    atomic(ws.root / "tools/bad.py", "raise AssertionError('Do not import during discovery')")
    catalog = Catalog(ws)
    assert "bad" not in catalog.tools and "exec" in catalog.tools
    assert len(catalog.problems) == 1 and "bad.json" in catalog.problems[0]


async def test_named_stop_only_interrupts_enrolled_programs(loaded_probe):
    session = loaded_probe
    rt = session.rt
    # Simulate declared actuator metadata on the test-only control peer.
    rt.devices["probe"].profile["stop"] = dict(behavior="hold", affected_devices=["probe", "sibling"])
    job = asyncio.create_task(session.call("exec", dict(python="import time; time.sleep(60)")))
    async with asyncio.timeout(5):
        while not rt.running:
            if job.done():
                pytest.fail(str(job.result()))
            await asyncio.sleep(0.01)
    args = dict(deviceID="probe")
    with pytest.raises(ValueError, match="no active stop"):
        await session.call("device_stop", dict(deviceID="unknown"))
    ack = (await session.call("device_stop", args))["probe"]
    assert ack["stopped"] and ack["behavior"] == "hold"
    assert ack["affected_devices"] == ["probe", "sibling"]
    assert not job.done() and not job.cancelling()
    await rt.callback(dict(call="ros_enroll", device="probe"))
    assert (await session.call("device_stop", args))["probe"]["stopped"]
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(job, 4)
    assert (await session.call("device", dict(action="unload", **args)))["loaded"] is False
    events = (session.ws.device_dir("probe") / "events.jsonl").read_text().splitlines()
    assert sum(json.loads(e)["action"] == "stop" for e in events) == 2


async def test_skills_follow_main_and_refresh_without_reload(ws):
    session = Session(ws)
    try:
        path = ws.root / "skills/local/SKILL.md"
        atomic(path, "---\nname: setup-device\ndescription: Local: version\n---\n# Custom\n")
        assert ws.resources.skills()["setup-device"] == ("Local: version", path)
        assert await session.call("skill", {"name": "setup-device"}) == (
            f'<skill_content name="setup-device">\n# Custom\n\n</skill_content>\nBase directory for this skill: {path.parent}'
        )
        atomic(path, "No header.\n---\nKeep this.\n---\n")
        assert ws.resources.skills()["local"] == ("", path)
        assert path.read_text() in await session.call("skill", {"name": "local"})
        path.unlink()
        assert await session.call("skill", {"name": "local"}) == 'unknown skill "local"'
        assert "Set up a device" in await session.call("skill", {"name": "setup-device"})
    finally:
        await session.close()
