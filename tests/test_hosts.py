import asyncio
import base64
import json
import os
import sys
import tomllib
from contextlib import AsyncExitStack
from pathlib import Path

import pytest
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from kinex_cli.agent.control import request
from kinex_cli.cli import options
from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.hosts.external.instructions import native_instructions
from kinex_cli.hosts.launch import HOSTS, invocation, launch


@pytest.mark.parametrize("host", ["codex", "claude", "antigravity"])
def test_native_workspace_prompt(ws, monkeypatch, host):
    home = ws.cwd / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("CODEX_HOME", str(home / "codex"))
    monkeypatch.setattr("kinex_cli.hosts.launch.binary", lambda host: HOSTS[host])
    codex_config = (
        'developer_instructions = "Personal conventions"\n'
        'features.code_mode.direct_only_tool_namespaces = ["mcp__other"]\n'
    )
    atomic(home / "codex/config.toml", codex_config)
    rules = Path(".gemini/config/rules")
    atomic(home / rules / "other.md", "Existing rule")
    op = dict(
        transport="service",
        direction="input",
        type="std_srvs/srv/Trigger",
        description="sample 温度",
        endpoint="/internal",
    )
    ws.update(
        "device",
        dict(name="probe", type="other", description="Sensor", loaded=False, operations=dict(read=op)),
    )
    atomic(ws.device_dir("bad") / "profile.yaml", "invalid")
    description = "Inspect </kinex_context> @[test](x)"
    skill = ws.root / "skills/sense/SKILL.md"
    atomic(skill, f"---\ndescription: {description}\n---\nPrivate skill body")
    atomic(ws.root / "programs/sample.py", "raise AssertionError")
    cfg = options(["--host", host])[1]
    with invocation(ws, cfg) as (args, env):
        if host == "codex":
            value = next(arg for arg in args if arg.startswith("developer_instructions="))
            prompt = tomllib.loads(value)["developer_instructions"]
            assert prompt.startswith("Personal conventions\n\n")
            direct = next(arg for arg in args if arg.startswith("features.code_mode."))
            namespaces = tomllib.loads(direct)["features"]["code_mode"]["direct_only_tool_namespaces"]
            assert namespaces == ["mcp__other", "mcp__kinex"]
            assert (home / "codex/config.toml").read_text() == codex_config
        elif host == "claude":
            prompt = args[args.index("--append-system-prompt") + 1]
        else:
            folder = Path(env["HOME"]) / rules
            assert (folder / "other.md").read_text() == "Existing rule"
            prompt = next(folder.glob("kinex-*.md")).read_text()
        assert prompt.endswith(native_instructions(ws))
        assert prompt.count("</kinex_context>") == 1 and "@[test]" not in prompt
        assert "/internal" not in prompt and "Private skill body" not in prompt
        state = json.loads(prompt.split("<kinex_context>")[1].split("</kinex_context>")[0])
        assert state["devices"]["probe"] == dict(type="other", description="Sensor", loaded=False)
        assert "error" in state["devices"]["bad"]
        assert state["operations"]["probe.read"] == "(service input, std_srvs/srv/Trigger) sample 温度"
        assert state["skills"]["sense"] == description
        assert state["programs"] == [str(ws.root / "programs/sample.py")]
        assert state["library"] and state["guides"]
        assert not {"startup_error", "recording"} & state.keys()
        assert not state["python"]["present"]
        assert state["interfaces"] == state["types"] == {}
        assert "interfaces unavailable: Kinex Python is not prepared" in state["problems"]
        assert not (ws.root / "python").exists()
    assert list((home / rules).iterdir()) == [home / rules / "other.md"]


def test_workspace_interfaces_are_batched_and_partial(prepared, monkeypatch):
    ws = prepared
    image = "sensor_msgs/msg/Image"
    missing = "unknown_msgs/msg/Probe"
    envelope = "custom_interfaces/srv/Json"

    def op(kind):
        return dict(
            transport="service" if kind == envelope else "topic",
            direction="input" if kind == envelope else "output",
            type=kind,
            description="test",
            endpoint="/probe",
        )

    for name in ("left", "right"):
        ws.update(
            "device",
            dict(
                name=name,
                type="other",
                description="unloaded camera",
                loaded=False,
                operations=dict(image=op(image), probe=op(missing), custom=op(envelope)),
            ),
        )
    calls = []
    fields = dict(message=dict(header="std_msgs/Header", width="uint32"))
    nested = {"std_msgs/Header": dict(frame_id="string")}

    async def resolve(command, cwd, env, stdin):
        calls.append(json.loads(stdin))
        assert command[-2:] == ["-m", "kinex.common.interfaces"]
        assert "KINEX_TOOL_DIALOG" not in env
        return json.dumps({image: dict(interface=fields, types=nested), missing: dict(error="unknown type")})

    monkeypatch.setattr("kinex_cli.core.runtime.environment.run", resolve)
    monkeypatch.setenv("OPENAI_API_KEY", "secret-123")
    prompt = native_instructions(ws)
    state = json.loads(prompt.split("<kinex_context>")[1].split("</kinex_context>")[0])
    assert calls == [[image, missing]]
    assert state["interfaces"] == {image: fields}
    assert state["types"] == nested
    assert state["python"]["present"] and state["python"]["provider"] == "uv"
    assert f"interfaces unavailable: unknown type ({missing})" in state["problems"]
    assert len(state["operations"]) == 6 and "secret-123" not in prompt

    async def fail(*args):
        raise RuntimeError("sensitive stderr")

    monkeypatch.setattr("kinex_cli.core.runtime.environment.run", fail)
    prompt = native_instructions(ws)
    assert "interfaces unavailable" in prompt and "sensitive stderr" not in prompt
    assert "left.image" in prompt


@pytest.mark.parametrize("host", HOSTS)
def test_invocation_and_resume(ws, monkeypatch, host):
    home = ws.cwd / "home"
    file = home / ".gemini/config/mcp_config.json"
    before = '{"mcpServers":{"other":{"command":"x"}}}'
    atomic(file, before)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("KINEX_PI_ROOT", str(ws.cwd / "fake-sdk"))
    monkeypatch.setenv("KINEX_DEFAULT_HOST", "antigravity")
    monkeypatch.setattr("kinex_cli.hosts.launch.binary", lambda host: HOSTS[host])
    cfg = options(["run", "--host", host, "--session", "same", "one task"])[1]
    with invocation(ws, cfg) as (args, env):
        assert "same" in args or host == "pi" and json.loads(env["KINEX_STANDALONE"])["session"] == "same"
        assert args[-1] == "one task" and args.count("one task") == 1
        assert args[0] == HOSTS[host]
        if host == "codex":
            flag = args.index("--enable")
            assert args[flag + 1] == "mcp_tool_list_changed"
            assert flag < args.index("exec")
            assert any("direct_only_tool_namespaces" in arg for arg in args[: args.index("exec")])
        else:
            assert "mcp_tool_list_changed" not in args
            assert not any("direct_only_tool_namespaces" in arg for arg in args)
        if host == "antigravity":
            tmp = Path(env["HOME"])
            data = json.loads((tmp / ".gemini/config/mcp_config.json").read_text())
            assert "other" in data["mcpServers"]
            with invocation(ws, cfg) as (_, env2):
                assert env2["HOME"] != str(tmp)
            assert tmp.exists()
        elif host == "pi":
            assert args[1].endswith("/main.mjs") and "-e" not in args
        else:
            assert "kinex" in " ".join(args)
        assert file.read_text() == before
    if host == "antigravity":
        assert not tmp.exists()
    assert file.read_text() == before


@pytest.mark.parametrize("host", HOSTS)
def test_exit(ws, monkeypatch, host):
    path = ws.cwd / HOSTS[host]
    atomic(path, "#!/bin/sh\nexit 29\n")
    path.chmod(0o700)
    monkeypatch.setenv("PATH", str(ws.cwd))
    monkeypatch.setenv("KINEX_PI_ROOT", str(ws.cwd / "fake-sdk"))
    monkeypatch.setenv("HOME", str(ws.cwd))
    assert launch(ws, options(["run", "--host", host, "hello"])[1]) == 29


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


def test_bounded_headless_task(ws, monkeypatch):
    path = ws.cwd / "node"
    atomic(path, "#!/bin/sh\nexec /bin/sleep 30\n")
    path.chmod(0o700)
    monkeypatch.setenv("PATH", str(ws.cwd))
    with pytest.raises(TimeoutError, match="timed out"):
        launch(ws, options(["run", "--host", "pi", "--timeout", ".08", "test"])[1])


def test_legacy_empty_antigravity_config_is_preserved(ws):
    from kinex_cli.hosts.external.antigravity import overlay_home

    home = ws.cwd / "live"
    config = Path(".gemini/config/mcp_config.json")
    atomic(home / config, "   \n")
    overlay = ws.cwd / "temporary"
    instructions = "温度" * 9000
    overlay_home(overlay, home, {"command": "kinex"}, instructions)
    rules = sorted((overlay / config.parent / "rules").glob("*.md"))
    assert all(rule.stat().st_size <= 24000 for rule in rules)
    assert "".join(rule.read_text().split("---\n", 2)[2] for rule in rules) == instructions
    assert json.loads((overlay / config).read_text()) == {"mcpServers": {"kinex": {"command": "kinex"}}}
    assert (home / config).read_text() == "   \n"


def test_codex_forwards_ros_enclave_without_provider_credentials(ws, monkeypatch):
    monkeypatch.setattr("kinex_cli.hosts.launch.binary", lambda host: host)
    monkeypatch.setenv("ROS_SECURITY_ENCLAVE_OVERRIDE", "/agent")
    monkeypatch.setenv("RMW_IMPLEMENTATION", "rmw_cyclonedds_cpp")
    monkeypatch.setenv("OPENAI_API_KEY", "test-secret")
    cfg = options(["run", "--host", "codex", "check"])[1]
    with invocation(ws, cfg) as (args, _):
        raw = next(arg for arg in args if arg.startswith("mcp_servers.kinex="))
        names = tomllib.loads(raw)["mcp_servers"]["kinex"]["env_vars"]
        assert {"ROS_SECURITY_ENCLAVE_OVERRIDE", "RMW_IMPLEMENTATION"} <= set(names)
        assert "OPENAI_API_KEY" not in names and "test-secret" not in raw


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
