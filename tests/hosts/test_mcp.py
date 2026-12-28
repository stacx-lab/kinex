import asyncio
import base64
import json
import os
import sys
from contextlib import AsyncExitStack

import pytest
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from kinex_cli.agent.control import request
from kinex_cli.cli import options
from kinex_cli.core.workspace.workspace import atomic


async def connect(stack, ws, *extra):
    params = StdioServerParameters(
        command=sys.executable,
        args=["-m", "kinex_cli", "mcp", "--workspace", str(ws.cwd), *extra],
        env={"KINEX_CONFIG_DIR": str(ws.config_dir)},
    )
    streams = await stack.enter_async_context(stdio_client(params))
    client = await stack.enter_async_context(ClientSession(*streams))
    await client.initialize()
    return client


async def test_mcp_lazy_and_permissions(ws):
    async with AsyncExitStack() as stack:
        client = await connect(stack, ws)
        names = [t.name for t in (await client.list_tools()).tools]
        assert "record" not in names and "device_stop" in names
        assert (await client.call_tool("exec", {"python": "pass"})).isError
        lib = await client.call_tool("lib", {"path": "images"})
        assert not lib.isError
        module = json.loads(lib.content[0].text)
        assert module["problems"] == []
        assert "camera_frame" in module["node"]["functions"]
        details = await client.call_tool("lib", {"path": "images.camera_frame"})
        assert json.loads(details.content[0].text)["node"]["signature"].startswith("async def camera_frame(")
        assert (await client.call_tool("workflow", dict(name="../robotics"))).isError
        assert (
            "Register a new device"
            in (await client.call_tool("workflow", dict(name="register"))).content[0].text
        )
        assert not (ws.root / "python").exists()


async def test_real_stdio_images(prepared):
    ws = prepared
    async with AsyncExitStack() as stack:
        client = await connect(stack, ws, "--allow", "python_tool", "--enable-recording")
        assert "record" in [t.name for t in (await client.list_tools()).tools]
        for name in ("a.png", "b.jpg"):
            (ws.cwd / name).write_bytes(name.encode())
        result = await client.call_tool(
            "exec", {"python": "from kinex import finish; finish(3,file=['b.jpg','a.png'])"}
        )
        assert not result.isError, result.content[0].text
        assert json.loads(result.content[0].text)["result"] == 3
        assert [base64.b64decode(c.data) for c in result.content if c.type == "image"] == [b"b.jpg", b"a.png"]
        assert len(await request(ws, "instances")) == 1
    assert not await request(ws, "instances")


async def test_mcp_disconnect_reaps_interpreter(prepared):
    ws = prepared
    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "kinex_cli",
        "mcp",
        "--workspace",
        str(ws.cwd),
        "--auto",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )

    def send(method, params, key=None):
        body = dict(jsonrpc="2.0", method=method, params=params)
        if key:
            body["id"] = key
        proc.stdin.write(json.dumps(body).encode() + b"\n")

    send(
        "initialize",
        dict(protocolVersion="2025-11-25", capabilities={}, clientInfo=dict(name="test", version="1")),
        1,
    )
    assert await asyncio.wait_for(proc.stdout.readline(), 8)
    send("notifications/initialized", {})
    send(
        "tools/call",
        dict(
            name="exec",
            arguments=dict(python="import os,time; open('pid','w').write(str(os.getpid())); time.sleep(60)"),
        ),
        2,
    )
    try:
        async with asyncio.timeout(5):
            while not (ws.cwd / "pid").is_file():
                await asyncio.sleep(0.02)
        pid = int((ws.cwd / "pid").read_text())
    finally:
        proc.stdin.close()
        await asyncio.wait_for(proc.wait(), 8)
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


@pytest.mark.parametrize("host", ["codex", "claude", "antigravity"])
async def test_mcp_live_tools(prepared, host):
    from kinex_cli.hosts.launch import server_config

    changes = asyncio.Queue()

    async def receive(message):
        if getattr(getattr(message, "root", None), "method", None) == "notifications/tools/list_changed":
            changes.put_nowait(True)

    cfg = options(["--host", host, "--auto"])[1]
    params = StdioServerParameters(
        **server_config(prepared, cfg), env={"KINEX_CONFIG_DIR": str(prepared.config_dir)}
    )
    path = prepared.root / "tools/measure.json"
    program = path.with_suffix(".py")
    schema = dict(type="object", properties=dict(mm=dict(type="integer")), required=["mm"])

    async with stdio_client(params) as streams, ClientSession(*streams, message_handler=receive) as client:
        assert (await client.initialize()).capabilities.tools.listChanged

        async def tools():
            return {tool.name: tool.description for tool in (await client.list_tools()).tools}

        initial = await tools()
        assert "measure" not in initial and "kinex_context" not in initial
        assert "workflow" in initial
        first = await client.call_tool("lib", {})
        assert not first.isError and len(first.content) == 1
        atomic(program, "import kinex; kinex.finish(kinex.args()['mm'] * 2)")
        atomic(path, json.dumps(dict(description="Double", inputSchema=schema)))
        # First change comes from a native editor while the MCP connection is idle.
        await asyncio.wait_for(changes.get(), 5)
        entry = next(t for t in (await client.list_tools()).tools if t.name == "measure")
        assert entry.inputSchema == schema
        fallback = await client.call_tool("exec", dict(file=str(program), args={"mm": 7}))
        assert json.loads(fallback.content[0].text)["result"] == 14
        assert (await tools())["measure"] == "Double"
        assert (await client.call_tool("measure", {"mm": "invalid"})).isError
        value = await client.call_tool("measure", {"mm": 11})
        assert json.loads(value.content[0].text)["result"] == 22
        atomic(path, json.dumps(dict(description="Updated", inputSchema=schema)))
        await asyncio.wait_for(changes.get(), 5)
        assert (await tools())["measure"] == "Updated"
        # Retiring the tool while a call is running must not lose its final image.
        atomic(
            program,
            "from pathlib import Path\nimport kinex, time\n"
            "Path('running').touch()\n"
            "while not Path('release').exists(): time.sleep(.02)\n"
            "Path('measure.png').write_bytes(b'image')\n"
            "kinex.finish(3, file=['measure.png'])",
        )
        assert "measure" in await tools()
        active = asyncio.create_task(client.call_tool("measure", {"mm": 1}))
        try:
            async with asyncio.timeout(5):
                while not (prepared.cwd / "running").exists():
                    await asyncio.sleep(0.02)
                program.unlink()
                await changes.get()
                assert "measure" not in await tools()
        finally:
            (prepared.cwd / "release").touch()
        reply = await active
        assert [base64.b64decode(c.data) for c in reply.content if c.type == "image"] == [b"image"]
        assert (await client.call_tool("measure", {"mm": 1})).isError
        assert changes.empty()
        atomic(prepared.root / "skills/test/SKILL.md", "Device instructions")
        skill = await client.call_tool("skill", {"name": "test"})
        assert len(skill.content) == 1
        assert skill.content[0].text.startswith('<skill_content name="test">\nDevice instructions\n')
        assert (await client.call_tool("device_stop", {"deviceID": "missing"})).isError
