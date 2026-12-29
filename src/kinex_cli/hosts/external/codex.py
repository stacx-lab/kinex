"""Codex CLI overrides, direct MCP tools and streaming usage."""

import json
import os
import tomllib
from pathlib import Path

# Codex starts stdio servers with a reduced environment. Keep discovery and
# the selected SROS2 enclave intact without forwarding provider credentials.
ROS_ENV = (
    "ROS_DOMAIN_ID",
    "ROS_AUTOMATIC_DISCOVERY_RANGE",
    "ROS_LOCALHOST_ONLY",
    "ROS_STATIC_PEERS",
    "ROS_SECURITY_ENABLE",
    "ROS_SECURITY_STRATEGY",
    "ROS_SECURITY_KEYSTORE",
    "ROS_SECURITY_ENCLAVE_OVERRIDE",
    "RMW_IMPLEMENTATION",
    "CYCLONEDDS_URI",
    "FASTDDS_DEFAULT_PROFILES_FILE",
    "FASTRTPS_DEFAULT_PROFILES_FILE",
)


def codex_overrides(prompt):
    # CLI overrides replace user settings, including the entire namespace list.
    path = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")) / "config.toml"
    config = tomllib.loads(path.read_text()) if path.is_file() else {}
    if existing := config.get("developer_instructions"):
        prompt = existing + "\n\n" + prompt
    mode = config.get("features", {}).get("code_mode", {})
    direct = mode.get("direct_only_tool_namespaces", []) if isinstance(mode, dict) else []
    if "mcp__kinex" not in direct:
        direct.append("mcp__kinex")
    return [
        "-c",
        "developer_instructions=" + json.dumps(prompt, ensure_ascii=False),
        "-c",
        "features.code_mode.direct_only_tool_namespaces=" + json.dumps(direct, ensure_ascii=False),
    ]


def arguments(options, config, instructions):
    args = []
    if options.thinking:
        args += ["-c", "model_reasoning_effort=" + json.dumps(options.thinking)]
    config["env_vars"] = [key for key in ROS_ENV if key in os.environ]
    table = ", ".join(f"{k} = {json.dumps(v, ensure_ascii=False)}" for k, v in config.items())
    args += [
        "--enable",
        "mcp_tool_list_changed",
        *codex_overrides(instructions),
        "-c",
        "mcp_servers.kinex={" + table + ",startup_timeout_sec=90,tool_timeout_sec=3600,required=true}",
    ]
    if options.print:
        args += ["exec", "--json", "--skip-git-repo-check"]
    if options.session or options.cont:
        args += ["resume", options.session or "--last"]
    return args


def event(item):
    kind = item.get("type")
    if kind == "thread.started":
        return dict(session=item.get("thread_id"))
    if kind == "item.completed" and item["item"].get("type") == "agent_message":
        return dict(answer=item["item"]["text"])
    if kind == "turn.completed":
        return dict(usage=item.get("usage"))
    if kind == "turn.failed":
        return dict(error=item.get("error", {}).get("message", "Turn failed"))
    return {}


def subtract_previous_usage(path, session, usage):
    # Codex reports cumulative usage when a thread is resumed.
    for previous in path.parent.glob("turn-*.json"):
        saved = json.loads(previous.read_text())
        if saved.get("session") == session:
            for key, value in (saved.get("usage") or {}).items():
                if isinstance(value, int) and key in usage:
                    usage[key] = max(0, usage[key] - value)
