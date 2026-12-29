import json
from pathlib import Path

from kinex_cli.core.workspace.workspace import atomic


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
