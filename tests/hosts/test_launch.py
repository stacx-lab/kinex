import json
from pathlib import Path

import pytest

from kinex_cli.cli import options
from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.hosts.launch import HOSTS, invocation, launch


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


def test_bounded_headless_task(ws, monkeypatch):
    path = ws.cwd / "node"
    atomic(path, "#!/bin/sh\nexec /bin/sleep 30\n")
    path.chmod(0o700)
    monkeypatch.setenv("PATH", str(ws.cwd))
    with pytest.raises(TimeoutError, match="timed out"):
        launch(ws, options(["run", "--host", "pi", "--timeout", ".08", "test"])[1])
