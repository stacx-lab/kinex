"""Native sessions stay in the job's private directory. Only task evidence leaves it."""

import json
import os
import shlex
import sys
from pathlib import Path

from kinex_cli.hosts.launch import binary
from kinex_cli.hosts.standalone.sdk import sdk

KINEX = [sys.executable, "-m", "kinex_cli"]


def credentials(host):
    home = Path.home()
    if host == "pi":
        base = Path(
            os.getenv("PI_CODING_AGENT_DIR")
            or Path(os.getenv("KINEX_CONFIG_DIR", home / ".config/kinex")) / "agent"
        )
        state = Path(os.getenv("KINEX_DATA_DIR", home / ".local/share/kinex")) / "agent"
        auth = next(
            (
                p
                for p in (base / "auth.json", state / "auth.json", home / ".pi/agent/auth.json")
                if p.is_file()
            ),
            base / "auth.json",
        )
        yield auth.resolve(), Path(".pi/agent/auth.json")
        yield base / "models.json", Path(".pi/agent/models.json")
    if host == "codex":
        yield Path(os.environ.get("CODEX_HOME", home / ".codex")) / "auth.json", Path(".codex/auth.json")
    if host == "claude":
        yield (
            Path(os.environ.get("CLAUDE_CONFIG_DIR", home / ".claude")) / ".credentials.json",
            Path(".claude/.credentials.json"),
        )
    if host == "antigravity":
        for name in ("antigravity-cli/antigravity-oauth-token", "config/config.json"):
            yield home / ".gemini" / name, Path(".gemini") / name


def installation(host):
    """Mount just the selected executable and its distribution."""
    if not host:
        return []
    exe = Path(binary(host)).resolve()
    files = [exe]
    if host == "codex":
        for name in ("codex-code-mode-host", "codex-exec-server"):
            helper = exe.with_name(name)
            if helper.is_file() and not helper.is_symlink():
                files.append(helper)
    if host == "pi":
        files.append(sdk())
    return files


def _sandbox_settings(state, host):
    """Only the ephemeral home inside the job sandbox gets unattended grants."""
    if host == "claude":
        grants = ["mcp__kinex__*", "Read", "Edit(./.kinex/**)", "Write(./.kinex/**)"]
        settings = json.dumps({"permissions": {"allow": grants}})
        path = state / ".claude/settings.json"
    elif host == "codex":
        # The outer sandbox owns isolation. Docker forbids nesting bwrap.
        settings = 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n'
        path = state / ".codex/config.toml"
    else:
        return
    path.parent.mkdir(exist_ok=True)
    if path.parent.resolve() != path.parent:
        raise ValueError("Unsafe private settings target")
    with path.open("x") as f:
        f.write(settings)


def command(agent, record, prompt, resume, *, sandbox=None):
    host = agent.host if agent else None
    env = {
        k: v
        for k, v in os.environ.items()
        if k
        in (
            "PATH",
            "LANG",
            "LC_ALL",
            "TZ",
            "ROS_AUTOMATIC_DISCOVERY_RANGE",
            "RMW_IMPLEMENTATION",
            "FASTDDS_DEFAULT_PROFILES_FILE",
            "OPENBLAS_NUM_THREADS",
            "CUDA_VISIBLE_DEVICES",
            "TERM",
            "USER",
            "SSL_CERT_FILE",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
        )
    }
    state = record / ".host"
    state.mkdir(exist_ok=True, mode=0o700)
    env.update(HOME=str(state))
    if not agent:
        direct = shlex.split(prompt)
        if direct[:1] != ["exec"]:
            raise ValueError("Expected a saved program command")
        return [*KINEX, *direct], env, []
    env["KINEX_NATIVE_EXECUTABLE"] = os.path.realpath(binary(host))
    if not resume and sandbox in ("docker", "bwrap"):
        _sandbox_settings(state, host)
    for name in {
        "pi": [
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
            "OPENAI_BASE_URL",
            "ANTHROPIC_BASE_URL",
        ],
        "codex": ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"],
        "claude": ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
        "antigravity": ["GEMINI_API_KEY"],
    }[host]:
        if name in os.environ:
            env[name] = os.environ[name]
    covers = []
    for src, rel in credentials(host):
        if src.is_file() and not src.is_symlink():
            target = state / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.resolve() != target:
                raise ValueError("Unsafe private credential target")
            target.touch(exist_ok=True)
            covers.append((src, target))
    argv = [*KINEX, "run", "--host", host, "--auto", "--model", agent.model]
    if agent.thinking:
        argv += ["--thinking", agent.thinking]
    if host == "pi":
        env.update(
            PI_SKIP_VERSION_CHECK="1",
            PI_OFFLINE="1",
            KINEX_PI_ROOT=str(sdk()),
            PI_CODING_AGENT_DIR=str(state / ".pi/agent"),
        )
        argv += ["--session", str(record / "session.jsonl")]
    else:
        turns = sorted(state.glob("turn-*.json"))
        if resume:
            previous = json.loads(turns[-1].read_text()) if turns else {}
            if previous.get("host") != host or not previous.get("session"):
                raise RuntimeError("Cannot resume without a matching native session")
            argv += ["--session", previous["session"]]
        argv += ["--job-result", str(state / f"turn-{len(turns):05d}.json")]
    return [*argv, "--", prompt], env, covers


def turns(record):
    return [json.loads(f.read_text()) for f in sorted((record / ".host").glob("turn-*.json"))]


def reported(turn):
    usage = turn.get("usage") or {}
    cached = usage.get("cached_input_tokens", 0)
    return dict(
        input=max(0, usage.get("input_tokens", 0) - cached),
        output=usage.get("output_tokens", 0),
        cacheRead=usage.get("cache_read_input_tokens", cached),
        cacheWrite=usage.get("cache_creation_input_tokens", usage.get("cache_write_input_tokens", 0)),
        cost=turn.get("cost") or 0,
        unknownCost=turn.get("cost") is None,
    )
