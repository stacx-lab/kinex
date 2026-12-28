import asyncio

import pytest

from kinex_cli.agent.session import Session
from kinex_cli.core.workspace.workspace import atomic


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
