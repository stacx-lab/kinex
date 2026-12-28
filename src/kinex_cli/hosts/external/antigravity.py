"""Antigravity invocation with a temporary rules and server overlay."""

import json
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

from kinex_cli.core.workspace.workspace import atomic


def overlay_home(root, home, server, instructions):
    # Keep agy's state and other rules. Only the MCP file and Kinex rules are private.
    for relative, skip in [
        ("", {".gemini"}),
        (".gemini", {"config"}),
        (".gemini/config", {"mcp_config.json", "rules"}),
        (".gemini/config/rules", set()),
    ]:
        dest = root / relative
        dest.mkdir(exist_ok=True)
        src = home / relative
        if src.is_dir():
            for entry in src.iterdir():
                if entry.name not in skip:
                    (dest / entry.name).symlink_to(entry)
    config = Path(".gemini/config/mcp_config.json")
    data = json.loads((home / config).read_text().strip() or "{}") if (home / config).exists() else {}
    data.setdefault("mcpServers", {})["kinex"] = server
    atomic(root / config, json.dumps(data))
    # agy truncates individual rules at 24,000 bytes. Split on UTF-8 boundaries.
    header = b"---\ntrigger: always_on\n---\n"
    payload = instructions.encode()
    part = 0
    while payload:
        chunk = payload[: 24000 - len(header)].decode(errors="ignore").encode()
        with NamedTemporaryFile(
            dir=root / config.parent / "rules", prefix=f"kinex-{part:03}-", suffix=".md", delete=False
        ) as rule:
            rule.write(header + chunk)
        payload = payload[len(chunk) :]
        part += 1


@contextmanager
def invocation(args, env, options, config, instructions):
    if options.session:
        args += ["--conversation", options.session]
    elif options.cont:
        args += ["--continue"]
    if options.print:
        if options.mode == "json" or options.job_result:
            args += ["--output-format", "stream-json"]
        args += ["-p"]
    elif options.prompt:
        args += ["--prompt-interactive"]
    with TemporaryDirectory(prefix="kinex-agy-") as tmp:
        overlay_home(Path(tmp), Path.home(), config, instructions)
        env["HOME"] = tmp
        yield args + ([options.prompt] if options.prompt else []), env
