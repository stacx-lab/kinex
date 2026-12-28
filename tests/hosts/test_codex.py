import tomllib

from kinex_cli.cli import options
from kinex_cli.hosts.launch import invocation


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


def test_resumed_usage_excludes_previous_turns(tmp_path):
    from kinex_cli.hosts.external.codex import subtract_previous_usage

    (tmp_path / "turn-1.json").write_text('{"session":"same","usage":{"input_tokens":13}}')
    (tmp_path / "turn-2.json").write_text('{"session":"other","usage":{"input_tokens":10}}')
    totals = {"input_tokens": 23, "output_tokens": 4}
    subtract_previous_usage(tmp_path / "turn-3.json", "same", totals)
    assert totals == {"input_tokens": 10, "output_tokens": 4}
