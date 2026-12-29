import asyncio
import json
import os
import sys
from pathlib import Path

import pytest

from kinex_cli.agent import control
from kinex_cli.agent.session import Session
from kinex_cli.core.runtime.process import Peer
from kinex_cli.core.runtime.runtime import Runtime
from kinex_cli.core.workspace.workspace import atomic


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
                    Path(__file__).resolve().parents[1] / "program/fixtures/protocol-host.py",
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


async def test_failed_load_releases_owned_child_and_leaves_intent_off(ws, monkeypatch):
    rt = Runtime(ws)
    launched = []

    async def launch(module, profile):
        peer = await Peer.open(
            [sys.executable, Path(__file__).resolve().parents[1] / "program/fixtures/protocol-host.py"],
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
            [sys.executable, Path(__file__).resolve().parents[1] / "program/fixtures/protocol-host.py"],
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
