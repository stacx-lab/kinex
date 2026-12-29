"""Claude Code per-launch MCP configuration and session flags."""

import json


def arguments(options, config, instructions):
    args = [
        "--mcp-config",
        json.dumps({"mcpServers": {"kinex": config}}),
        "--append-system-prompt",
        instructions,
    ]
    if options.session:
        args += ["--resume", options.session]
    elif options.cont:
        args += ["--continue"]
    if options.print:
        args += ["-p", "--verbose", "--output-format", "stream-json"]
    return args
