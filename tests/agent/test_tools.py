import asyncio
import json

import pytest

from kinex_cli.agent.session import Session
from kinex_cli.agent.tools import Catalog
from kinex_cli.core.workspace.workspace import atomic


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
