import json

from kinex_cli.cli import options
from kinex_cli.hosts.external.claude import arguments


def test_headless_resume_preserves_prompt_and_server():
    cfg = options(["run", "--host", "claude", "--continue", "next"])[1]
    server = dict(command="python", args=["-m", "kinex_cli", "mcp"])
    prompt = "User instructions\nRobot facts"
    args = arguments(cfg, server, prompt)
    assert json.loads(args[args.index("--mcp-config") + 1]) == {"mcpServers": {"kinex": server}}
    assert args[args.index("--append-system-prompt") + 1] == prompt
    assert "--continue" in args and "-p" in args and "stream-json" in args
