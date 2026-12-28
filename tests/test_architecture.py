"""Keep Python imports within the runtime and host boundaries."""

import ast
from importlib.util import resolve_name
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"


def imports(path):
    package = ".".join(path.parent.relative_to(SRC).parts)
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.Import):
            yield from (item.name for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            module = resolve_name("." * node.level + (node.module or ""), package)
            for item in node.names:
                yield f"{module}.{item.name}"


def test_package_boundaries():
    boundaries = {
        "kinex": ("kinex_cli",),
        "kinex_cli/core": (
            "kinex_cli.setup",
            "kinex_cli.agent",
            "kinex_cli.hosts",
            "kinex_cli.campaigns",
            "mcp",
        ),
        "kinex_cli/setup": ("kinex_cli.agent", "kinex_cli.hosts", "kinex_cli.campaigns", "mcp"),
        "kinex_cli/agent": ("kinex_cli.hosts", "kinex_cli.campaigns", "mcp"),
        "kinex_cli/campaigns/policy": ("kinex_cli.campaigns.skill",),
        "kinex_cli/campaigns/skill": ("kinex_cli.campaigns.policy",),
    }
    violations = []
    for folder, forbidden in boundaries.items():
        for path in (SRC / folder).rglob("*.py"):
            for name in imports(path):
                if any(name == dep or name.startswith(dep + ".") for dep in forbidden):
                    violations.append(f"{path.relative_to(SRC)} imports {name}")
    assert not violations, violations
