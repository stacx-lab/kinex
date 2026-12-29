import json
import tomllib
from pathlib import Path

import pytest

from kinex_cli.cli import options
from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.hosts.external.instructions import native_instructions
from kinex_cli.hosts.launch import HOSTS, invocation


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
