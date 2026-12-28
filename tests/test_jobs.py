"""Campaign mode settings, sandbox arguments and native job evidence."""

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from kinex_cli.core.workspace.workspace import atomic


@pytest.fixture
def campaign(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "src/campaign"))
    import jobs
    import native
    import schema
    from sandbox import sandboxed

    return SimpleNamespace(jobs=jobs, native=native, schema=schema, sandboxed=sandboxed)


def test_model_free_policy_runs_only_saved_programs(campaign, tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "never forward this")
    argv, env, credentials = campaign.native.command(
        None, tmp_path, "exec --timeout 12 .kinex/programs/policy.py", False
    )
    assert argv == [sys.executable, "-m", "kinex_cli", "exec", "--timeout", "12", ".kinex/programs/policy.py"]
    assert not credentials
    assert "OPENAI_API_KEY" not in env
    with pytest.raises(ValueError):
        campaign.native.command(None, tmp_path, "run question", False)
    command = campaign.sandboxed("docker", argv, tmp_path, [tmp_path], None, env=env)
    assert "--cap-drop" in command and "--privileged" not in command
    assert not any("kinex-sim" in str(x) for x in command)


def test_worker_defaults_to_pi_and_resume_is_native(campaign, tmp_path, monkeypatch):
    monkeypatch.setenv("KINEX_DEFAULT_HOST", "claude")
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(campaign.native, "binary", lambda _: sys.executable)
    monkeypatch.setenv("KINEX_PI_ROOT", str(tmp_path / "offline-sdk"))
    worker = campaign.schema.fields({"model": "local"}, campaign.schema.agent(), "worker", [])
    assert worker.host == "pi"
    argv, env, _ = campaign.native.command(worker, tmp_path, "hello", False)
    assert env["KINEX_PI_ROOT"] == str(tmp_path / "offline-sdk")
    assert env["PI_CODING_AGENT_DIR"] == str(tmp_path / ".host/.pi/agent")
    assert "--session" in argv and "--job-result" not in argv
    worker.host = "codex"
    with pytest.raises(RuntimeError, match="matching native session"):
        campaign.native.command(worker, tmp_path, "continue", True)
    atomic(tmp_path / ".host/turn-00000.json", json.dumps(dict(host="codex", session="thread")))
    argv, _, _ = campaign.native.command(worker, tmp_path, "continue", True)
    assert "thread" in argv and "--job-result" in argv
    worker.host = "claude"
    with pytest.raises(RuntimeError):
        campaign.native.command(worker, tmp_path, "continue", True)


def test_codex_sandbox_includes_only_helper_binaries(campaign, tmp_path, monkeypatch):
    files = [tmp_path / name for name in ("codex", "codex-code-mode-host", "codex-exec-server")]
    for path in [*files, tmp_path / "unrelated"]:
        path.touch()
    monkeypatch.setattr(campaign.native, "binary", lambda _: str(files[0]))
    assert campaign.native.installation("codex") == files


@pytest.mark.parametrize("host", ["codex", "claude"])
def test_unattended_settings_only_in_a_private_sandbox(campaign, tmp_path, monkeypatch, host):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(campaign.native, "credentials", lambda _: [])
    monkeypatch.setattr(campaign.native, "binary", lambda _: sys.executable)
    worker = SimpleNamespace(host=host, model="fixture", thinking=None)
    campaign.native.command(worker, tmp_path, "hello", False)
    home = tmp_path / ".host"
    assert not list(home.iterdir())
    _, env, _ = campaign.native.command(worker, tmp_path, "hello", False, sandbox="docker")
    assert env["HOME"] == str(home)
    if host == "claude":
        path = home / ".claude/settings.json"
        grants = json.loads(path.read_text())["permissions"]["allow"]
        assert "mcp__kinex__*" in grants and "Bash" not in grants
    else:
        path = home / ".codex/config.toml"
        assert 'approval_policy = "never"' in path.read_text()
    assert not (tmp_path / path.relative_to(home)).exists()
    atomic(home / "turn-00000.json", json.dumps(dict(host=host, session="thread")))
    campaign.native.command(worker, tmp_path, "continue", True, sandbox="docker")


def test_campaign_usage_avoids_double_counting(campaign, tmp_path):
    msg = dict(type="message", message=dict(role="assistant", usage=dict(input=10, cost=dict(total=0.3))))
    atomic(tmp_path / "e1/session.jsonl", json.dumps(msg))
    atomic(tmp_path / "e1/.host/turn-00000.json", json.dumps(dict(cost=14)))
    atomic(tmp_path / "e1/workspace/session.jsonl", json.dumps(msg))
    atomic(
        tmp_path / "e2/.host/turn-00000.json",
        json.dumps(dict(host="codex", usage=dict(input_tokens=12, cached_input_tokens=2, output_tokens=8))),
    )
    amounts = campaign.jobs.usage(tmp_path)
    assert amounts["input"] == 20 and amounts["output"] == 8 and amounts["cacheRead"] == 2
    assert amounts["cost"] == 0.3 and amounts["unknownCost"] == 1
    assert "unknown" in campaign.jobs.cost([SimpleNamespace(result={"usage": amounts})])
